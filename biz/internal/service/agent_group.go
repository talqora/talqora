package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/repo"
)

// agent_group.go:群助手(bot 用户)生命周期——开启/停用/状态查询,以及
// agent-server 内部端点所需的 bot 校验与开关同步。
//
// 身份设计(方案 §3.4):每群一个 bot 用户(type='bot',bot_group_id=gid),
// 以 group_members 成员行入群;停用 = 删成员行 + 标记 deleted(消息历史保留);
// 重新开启复用同一 bot 行(用户名 agent_bot_<gid> 唯一),bot id 跨开关周期稳定。

// BotUser bot 用户最小视图。
type BotUser struct {
	ID         int64
	BotGroupID *int64
}

// 群助手相关错误。
var (
	ErrBotNotFound = errors.New("bot not found")
)

// botUsername 群助手用户名约定:agent_bot_<gid>(与 0014 迁移注释一致)。
func botUsername(groupID int64) string {
	return fmt.Sprintf("agent_bot_%d", groupID)
}

// AgentGroupMember 群成员简卡(群助手应答上下文用,不含 bot 自己)。
type AgentGroupMember struct {
	UserID   int64  `json:"userId"`
	Username string `json:"username"`
	Nickname string `json:"nickname"` // 群昵称(空则回落到 username)
}

// AgentGroupInfoData 群助手可见的群资料:名称 + 成员(应答上下文进 prompt)。
type AgentGroupInfoData struct {
	GroupID int64              `json:"groupId"`
	Name    string             `json:"name"`
	Members []AgentGroupMember `json:"members"`
}

// AgentGroupInfo 群资料查询(bot 模式):bot 必须属于目标群,返回群名与成员简卡。
// 供应答上下文(称呼成员昵称/知道群名),不泄露任何 bot 不可见的数据(成员本就是
// 群内公开信息)。
func AgentGroupInfo(ctx context.Context, botID, groupID int64) (*AgentGroupInfoData, error) {
	bot, err := FindBotByID(ctx, botID)
	if err != nil {
		return nil, err
	}
	if bot == nil || bot.BotGroupID == nil || *bot.BotGroupID != groupID {
		return nil, ErrForbidden
	}
	g, members, err := groupRepo.Info(ctx, groupID)
	if err != nil {
		return nil, err
	}
	out := &AgentGroupInfoData{GroupID: g.ID, Name: g.Name, Members: make([]AgentGroupMember, 0, len(members))}
	for _, m := range members {
		if m.UserID == botID {
			continue // bot 自己不进上下文(应答者不需要自己的名卡)
		}
		nick := m.Username
		if m.Nickname != nil && *m.Nickname != "" {
			nick = *m.Nickname
		}
		out.Members = append(out.Members, AgentGroupMember{
			UserID: m.UserID, Username: m.Username, Nickname: nick,
		})
	}
	return out, nil
}

// FindBotByID 按 id 查存活 bot。不存在返回 (nil, nil)。
func FindBotByID(ctx context.Context, id int64) (*BotUser, error) {
	var b BotUser
	err := db.RO().QueryRow(ctx, `
		SELECT id, bot_group_id FROM users
		WHERE id = $1 AND type = 'bot' AND status <> 'deleted'`, id,
	).Scan(&b.ID, &b.BotGroupID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// EnableGroupAgent 群主开启群助手:
//  1. upsert bot 用户(首次建号,复用则复活);2. 加 group_members 成员行;
//  3. best-effort 登记到 agent-server。返回 bot 用户 id。
func EnableGroupAgent(ctx context.Context, callerID, groupID int64) (int64, error) {
	g, _, err := groupRepo.Info(ctx, groupID)
	if err != nil {
		return 0, err
	}
	if g.OwnerID != callerID {
		return 0, ErrForbidden
	}

	// bot 密码不可登录:用随机 bcrypt 占位(注册/登录路径已按 type 过滤)。
	pw, err := HashPassword(newUUID())
	if err != nil {
		return 0, err
	}
	var botID int64
	// ON CONFLICT(username) 原子 upsert:首次插入建号;复用则重置归属群并复活。
	err = db.PG().QueryRow(ctx, `
		INSERT INTO users (username, nickname, password, status, type, bot_group_id)
		VALUES ($1, '群助手', $2, 'offline', 'bot', $3)
		ON CONFLICT (username) DO UPDATE
			SET bot_group_id = EXCLUDED.bot_group_id,
			    nickname = EXCLUDED.nickname,
			    status = 'offline',
			    updated_at = now()
		RETURNING id`,
		botUsername(groupID), pw, groupID,
	).Scan(&botID)
	if err != nil {
		return 0, err
	}

	// bot 以 member 角色入群(PersistMessage 的群成员校验依赖此行);
	// 群成员列表/消息渲染展示的是 group_members.nickname(非 users.nickname),
	// 这里写入「群助手」避免前端落到 agent_bot_<gid> 的用户名。
	if _, err := db.PG().Exec(ctx, `
		INSERT INTO group_members (group_id, user_id, nickname) VALUES ($1, $2, '群助手')
		ON CONFLICT (group_id, user_id) DO UPDATE SET nickname = EXCLUDED.nickname`,
		groupID, botID); err != nil {
		return 0, err
	}

	// 通知在线成员群成员列表变化(前端展示「群助手」加入)。
	EmitToUser(ctx, callerID, "groupMembersChanged", map[string]any{
		"groupId": groupID, "conversationId": repo.GroupConvID(groupID), "name": g.Name,
	})

	if err := RegisterGroupBot(ctx, "upsert", botID, groupID, callerID, true); err != nil {
		LogWarn("群助手登记到 agent-server 失败(best-effort)", err)
	}
	return botID, nil
}

// DisableGroupAgent 群主停用群助手:删成员行 + 标记 deleted + 通知 agent-server。
// 幂等:该群无 bot 时直接成功。
func DisableGroupAgent(ctx context.Context, callerID, groupID int64) error {
	g, _, err := groupRepo.Info(ctx, groupID)
	if err != nil {
		return err
	}
	if g.OwnerID != callerID {
		return ErrForbidden
	}

	var botID int64
	err = db.PG().QueryRow(ctx, `
		SELECT id FROM users WHERE type = 'bot' AND bot_group_id = $1`, groupID).Scan(&botID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // 已停用/从未开启:幂等成功
	}
	if err != nil {
		return err
	}

	if _, err := db.PG().Exec(ctx,
		"DELETE FROM group_members WHERE group_id = $1 AND user_id = $2", groupID, botID); err != nil {
		return err
	}
	if _, err := db.PG().Exec(ctx, `
		UPDATE users SET bot_group_id = NULL, status = 'deleted', updated_at = now()
		WHERE id = $1`, botID); err != nil {
		return err
	}
	// 消息历史保留在 messages 表,不删除。

	// 通知群主刷新群资料(成员列表即时移除「群助手」;其它成员群资料面板自行刷新)。
	EmitToUser(ctx, callerID, "groupMembersChanged", map[string]any{
		"groupId": groupID, "conversationId": repo.GroupConvID(groupID), "name": g.Name,
	})

	if err := RegisterGroupBot(ctx, "upsert", botID, groupID, callerID, false); err != nil {
		LogWarn("群助手停用登记到 agent-server 失败(best-effort)", err)
	}
	return nil
}

// GroupAgentStatus 群助手状态(任意群成员可查):bot 存活且仍是群成员 = enabled。
func GroupAgentStatus(ctx context.Context, callerID, groupID int64) (bool, int64, error) {
	ok, err := groupRepo.IsMember(ctx, groupID, callerID)
	if err != nil {
		return false, 0, err
	}
	if !ok {
		return false, 0, ErrForbidden
	}
	var botID int64
	var inGroup bool
	err = db.RO().QueryRow(ctx, `
		SELECT u.id, (m.id IS NOT NULL)
		FROM users u
		LEFT JOIN group_members m ON m.group_id = $1 AND m.user_id = u.id
		WHERE u.type = 'bot' AND u.bot_group_id = $1 AND u.status <> 'deleted'
		LIMIT 1`, groupID,
	).Scan(&botID, &inGroup)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, 0, nil
	}
	if err != nil {
		return false, 0, err
	}
	return inGroup, botID, nil
}

// UpsertAgentSwitches 同步用户开关(agent-server 内部端点调用):
// nil = 未提供(保持现值),false = 显式关闭,true = 开启。
func UpsertAgentSwitches(ctx context.Context, userID int64, proactive, chatIndex *bool) error {
	if proactive == nil && chatIndex == nil {
		return nil
	}
	_, err := db.PG().Exec(ctx, `
		INSERT INTO user_agent_switches (user_id, proactive_enabled, chat_index_enabled)
		VALUES ($1, COALESCE($2, false), COALESCE($3, false))
		ON CONFLICT (user_id) DO UPDATE SET
			proactive_enabled = COALESCE($2, user_agent_switches.proactive_enabled),
			chat_index_enabled = COALESCE($3, user_agent_switches.chat_index_enabled),
			updated_at = now()`,
		userID, proactive, chatIndex)
	if err == nil {
		// 立即失效进程内开关缓存,开启后无需等 TTL(默认 30s)即开始收事件。
		InvalidateAgentSwitches()
		slog.Debug("agent 开关已同步", "userId", userID,
			"proactive", proactive, "chatIndex", chatIndex)
	}
	return err
}
