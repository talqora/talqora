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

// AgentGroupInfo 群资料查询(bot 模式):bot 必须存活且属于目标群,返回群名与成员简卡。
// 供应答上下文(称呼成员昵称/知道群名),不泄露任何 bot 不可见的数据(成员本就是
// 群内公开信息)。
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

// FindBotByID 按 id 查存活 bot(users.type='bot' 且未删除)。不存在返回 (nil, nil)。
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

// RequireBotGroupAccess 校验 bot 存活且 group_members 存在 (groupID, botID)。
// 不满足返回 ErrBotNotFound / ErrForbidden。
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

// canRemoveAgent 移除权限判定:群主可移除任意 Agent,Agent 所有者可移除自己的 Agent。
func canRemoveAgent(callerID, groupOwnerID, agentOwnerID int64) bool {
	return callerID == groupOwnerID || callerID == agentOwnerID
}

// notifyGroupMembersChanged 向群内所有真人成员推送成员列表变化(best-effort)。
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
