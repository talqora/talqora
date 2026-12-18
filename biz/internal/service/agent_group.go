package service

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/repo"
)

// agent_group.go:Agent bot 用户的身份与群关系校验。
//
// 新模型(设计 05 §1.3 D2/D5):Agent 在 biz 侧是 users(type='bot') 账号 +
// agent_accounts 映射,可同时加入多个群;群内读写权限只认 group_members
// 成员关系,不再有每群绑定。

// BotUser bot 用户最小视图。
type BotUser struct {
	ID int64
}

// Agent 相关错误。
var (
	ErrBotNotFound       = errors.New("bot not found")
	ErrAgentNotFound     = errors.New("agent not found")
	ErrAgentConflict     = errors.New("agent account conflict")
	ErrOwnerNotFound     = errors.New("owner not found")
	ErrInvalidAgentInput = errors.New("invalid agent input")
	ErrBotNotAllowed     = errors.New("bot user cannot be added directly")
)

// AgentGroupMember 群成员简卡(群内应答上下文用,不含 bot 自己)。
type AgentGroupMember struct {
	UserID   int64  `json:"userId"`
	Username string `json:"username"`
	Nickname string `json:"nickname"` // 群昵称(空则回落到 username)
	Type     string `json:"type"`     // user / bot
	AgentID  *int64 `json:"agentId,omitempty"`
}

// AgentGroupInfoData 群内应答可见的群资料:名称 + 成员(应答上下文进 prompt)。
type AgentGroupInfoData struct {
	GroupID int64              `json:"groupId"`
	Name    string             `json:"name"`
	Members []AgentGroupMember `json:"members"`
}

// 【AG-38】组装群内应答上下文用的群资料:群 id、群名、除 bot 自己外的成员简卡。
//
// 【执行流程】先调 RequireBotGroupAccess(见 AG-39)确认 bot 存活且是群成员;
// 再查 groupRepo.Info(见 AG-43)拿群信息与成员;遍历成员跳过 bot 自己,昵称为空回落用户名、
// 类型为空默认 user;成员信息本就是群内公开数据,不返回任何 bot 不可见的内容。
func AgentGroupInfo(ctx context.Context, botID, groupID int64) (*AgentGroupInfoData, error) {
	if err := RequireBotGroupAccess(ctx, botID, groupID); err != nil {
		return nil, err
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
		typ := m.Type
		if typ == "" {
			typ = "user"
		}
		out.Members = append(out.Members, AgentGroupMember{
			UserID: m.UserID, Username: m.Username, Nickname: nick,
			Type: typ, AgentID: m.AgentID,
		})
	}
	return out, nil
}

// 【AG-61】校验 bot 存活后列出它所在的全部群 id(摘要定时补扫用于发现需要追平的群)。
//
// 【执行流程】先调 FindBotByID(见 AG-40)确认该用户是未删除的 type='bot',查不到返回 ErrBotNotFound;
// 再调 groupRepo.ListUserGroupIDs(见 AG-62)查 group_members JOIN user_groups 的群 id 升序列表并返回。
//
// 【潜在问题/优化方向】先查 bot 再查群是两次独立查询,期间 bot 可能被注销导致返回旧结果;
// 定时补扫场景可接受,若做权限接口建议合并成一次查询。
func AgentBotGroups(ctx context.Context, botID int64) ([]int64, error) {
	bot, err := FindBotByID(ctx, botID)
	if err != nil {
		return nil, err
	}
	if bot == nil {
		return nil, ErrBotNotFound
	}
	return groupRepo.ListUserGroupIDs(ctx, botID)
}

// 【AG-40】按用户 id 查询存活 bot(未注销的 type='bot' 用户)。
//
// 【执行流程】从只读副本查 users 表,条件 id 匹配、type='bot' 且 status 不等于 'deleted';
// 查无行返回 (nil, nil),查询失败返回错误,成功返回 BotUser{ID}。
func FindBotByID(ctx context.Context, id int64) (*BotUser, error) {
	var b BotUser
	err := db.RO().QueryRow(ctx, `
		SELECT id FROM users
		WHERE id = $1 AND type = 'bot' AND status <> 'deleted'`, id,
	).Scan(&b.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// 【AG-39】校验 bot 存活且存在于目标群的成员表。
//
// 【执行流程】先调 FindBotByID(见 AG-40),查不到返回 ErrBotNotFound;
// 再用 groupRepo.IsMember 查 (groupID, botID) 是否在 group_members 里,不是返回 ErrForbidden;
// 两步都通过返回 nil。
func RequireBotGroupAccess(ctx context.Context, botID, groupID int64) error {
	bot, err := FindBotByID(ctx, botID)
	if err != nil {
		return err
	}
	if bot == nil {
		return ErrBotNotFound
	}
	ok, err := groupRepo.IsMember(ctx, groupID, botID)
	if err != nil {
		return err
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}

// 【AG-42】判断调用者是否有权移除指定 Agent。
//
// 【执行流程】调用者是群主(等于 groupOwnerID)或是该 Agent 的所有者(等于 agentOwnerID)
// 就返回 true,否则返回 false。
func canRemoveAgent(callerID, groupOwnerID, agentOwnerID int64) bool {
	return callerID == groupOwnerID || callerID == agentOwnerID
}

// 【AG-41】向群内所有真人成员推送成员列表变化事件(尽力而为)。
//
// 【执行流程】查 groupRepo.Info 取成员列表(失败直接返回不报错);逐个跳过 type='bot'
// (bot 没有在线连接),给其余真人调 EmitToUser 推送 groupMembersChanged,
// 载荷带 groupId、conversationId(group_<id>)和群名。
func notifyGroupMembersChanged(ctx context.Context, groupID int64) {
	g, members, err := groupRepo.Info(ctx, groupID)
	if err != nil {
		return
	}
	for _, m := range members {
		if m.Type == "bot" {
			continue // bot 无在线连接
		}
		EmitToUser(ctx, m.UserID, "groupMembersChanged", map[string]any{
			"groupId": groupID, "conversationId": repo.GroupConvID(groupID), "name": g.Name,
		})
	}
}
