package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/repo"
)

// agent_account.go:用户自建 Agent 的 biz 侧生命周期与群成员关系。
//
// 权威划分(设计 05 §3.1):Agent 定义/知识在 agent-server;biz 侧只持有
// IM 身份(users.type='bot')、agent_accounts(agent_id ↔ bot 用户 ↔ 所有者)
// 与群成员关系(group_members)。群内权限唯一依据是 group_members。

const (
	agentUsernamePrefix = "agent_user_"
	agentUsernameMaxLen = 50 // users.username VARCHAR(50)
	agentNameMaxRunes   = 50 // users.nickname / group_members.nickname VARCHAR(50)
	agentAvatarMaxLen   = 255
)

// AgentAccount agent_accounts 行。
type AgentAccount struct {
	AgentID     int64
	UserID      int64
	OwnerUserID int64
}

// AgentProvisionResult provision 返回值。
type AgentProvisionResult struct {
	BotUserID int64  `json:"botUserId"`
	Username  string `json:"username"`
}

// AgentProfilePatch 资料更新入参(nil 表示不修改该字段)。
type AgentProfilePatch struct {
	Name   *string
	Avatar *string
}

// InviteAgentResult 邀请 Agent 进群返回值。
type InviteAgentResult struct {
	BotUserID      int64  `json:"botUserId"`
	ConversationID string `json:"conversationId"`
}

// GroupAgentItem 群内 Agent 成员列表项。
type GroupAgentItem struct {
	AgentID     int64   `json:"agentId"`
	BotUserID   int64   `json:"botUserId"`
	Name        string  `json:"name"`
	Avatar      *string `json:"avatar"`
	OwnerUserID int64   `json:"ownerUserId"`
	OwnerName   string  `json:"ownerName,omitempty"`
}

// isUniqueConstraintViolation 判断 PG 唯一约束冲突(23505)。
func isUniqueConstraintViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// agentUsername 生成 bot 用户名(固定约定,不接受外部传入)。
func agentUsername(agentID int64) (string, error) {
	if agentID <= 0 {
		return "", fmt.Errorf("%w: agentId 非法", ErrInvalidAgentInput)
	}
	u := fmt.Sprintf("%s%d", agentUsernamePrefix, agentID)
	if len(u) > agentUsernameMaxLen {
		return "", fmt.Errorf("%w: username 超过 %d 字符", ErrInvalidAgentInput, agentUsernameMaxLen)
	}
	return u, nil
}

// normalizeAgentName 校验并规整 Agent 名称(非空且不超过列宽)。
func normalizeAgentName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("%w: name 不能为空", ErrInvalidAgentInput)
	}
	if utf8.RuneCountInString(name) > agentNameMaxRunes {
		return "", fmt.Errorf("%w: name 超过 %d 字符", ErrInvalidAgentInput, agentNameMaxRunes)
	}
	return name, nil
}

// normalizeAgentAvatar 校验头像地址;空串规整为 nil(清空)。
func normalizeAgentAvatar(avatar *string) (*string, error) {
	if avatar == nil {
		return nil, nil
	}
	v := strings.TrimSpace(*avatar)
	if v == "" {
		return nil, nil
	}
	if len(v) > agentAvatarMaxLen {
		return nil, fmt.Errorf("%w: avatar 超过 %d 字符", ErrInvalidAgentInput, agentAvatarMaxLen)
	}
	return &v, nil
}

// findAgentAccount 按 agent_id 查映射;不存在返回 (nil, nil)。走主库避免读写延迟。
func findAgentAccount(ctx context.Context, agentID int64) (*AgentAccount, error) {
	var a AgentAccount
	err := db.PG().QueryRow(ctx, `
		SELECT agent_id, user_id, owner_user_id FROM agent_accounts WHERE agent_id = $1`, agentID,
	).Scan(&a.AgentID, &a.UserID, &a.OwnerUserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

// findAgentAccountByUserID 按 bot 用户 id 反查映射;不存在返回 (nil, nil)。
func findAgentAccountByUserID(ctx context.Context, botUserID int64) (*AgentAccount, error) {
	var a AgentAccount
	err := db.PG().QueryRow(ctx, `
		SELECT agent_id, user_id, owner_user_id FROM agent_accounts WHERE user_id = $1`, botUserID,
	).Scan(&a.AgentID, &a.UserID, &a.OwnerUserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

// ProvisionAgent 为 Agent 开通/更新 biz bot 身份(agent-server 内部端点调用)。
// 幂等:按 agent_accounts.agent_id upsert;username 固定 agent_user_<agentId>。
// 校验 owner 是存活真人;bot 密码为随机 bcrypt 占位(登录/搜索已按 type 过滤)。
func ProvisionAgent(ctx context.Context, agentID, ownerUserID int64, name string, avatar *string) (*AgentProvisionResult, error) {
	username, err := agentUsername(agentID)
	if err != nil {
		return nil, err
	}
	name, err = normalizeAgentName(name)
	if err != nil {
		return nil, err
	}
	av, err := normalizeAgentAvatar(avatar)
	if err != nil {
		return nil, err
	}
	if ownerUserID <= 0 {
		return nil, ErrOwnerNotFound
	}
	owner, err := FindActiveUser(ctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	if owner == nil {
		return nil, ErrOwnerNotFound
	}

	tx, err := db.PG().Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 同一 agentId 的 provision 串行化,避免并发首建竞态(advisory xact lock 随事务结束释放)。
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, agentID); err != nil {
		return nil, err
	}

	// 已开通:幂等返回同一 bot 用户,仅同步名称/头像(nil 即清空)与所有者。
	var existingUserID int64
	err = tx.QueryRow(ctx, `SELECT user_id FROM agent_accounts WHERE agent_id = $1`, agentID).Scan(&existingUserID)
	switch {
	case err == nil:
		if _, err := tx.Exec(ctx, `
			UPDATE users SET nickname = $2, avatar = $3,
				type = 'bot', status = 'offline', updated_at = now()
			WHERE id = $1`, existingUserID, name, av); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE agent_accounts SET owner_user_id = $2, updated_at = now()
			WHERE agent_id = $1`, agentID, ownerUserID); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return &AgentProvisionResult{BotUserID: existingUserID, Username: username}, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return nil, err
	}

	pw, err := HashPassword(newUUID())
	if err != nil {
		return nil, err
	}
	var botID int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO users (username, nickname, avatar, password, status, type)
		VALUES ($1, $2, $3, $4, 'offline', 'bot')
		ON CONFLICT (username) DO UPDATE
			SET nickname = EXCLUDED.nickname,
			    avatar = EXCLUDED.avatar,
			    type = 'bot',
			    status = 'offline',
			    updated_at = now()
		RETURNING id`, username, name, av, pw).Scan(&botID); err != nil {
		if isUniqueConstraintViolation(err) {
			return nil, fmt.Errorf("%w: %v", ErrAgentConflict, err)
		}
		return nil, err
	}
	// 保留既有绑定:冲突时只更新 owner_user_id/updated_at,不改写 user_id。
	if _, err := tx.Exec(ctx, `
		INSERT INTO agent_accounts (agent_id, user_id, owner_user_id)
		VALUES ($1, $2, $3)
		ON CONFLICT (agent_id) DO UPDATE
			SET owner_user_id = EXCLUDED.owner_user_id,
			    updated_at = now()`, agentID, botID, ownerUserID); err != nil {
		if isUniqueConstraintViolation(err) {
			return nil, fmt.Errorf("%w: %v", ErrAgentConflict, err)
		}
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		if isUniqueConstraintViolation(err) {
			return nil, fmt.Errorf("%w: %v", ErrAgentConflict, err)
		}
		return nil, err
	}
	return &AgentProvisionResult{BotUserID: botID, Username: username}, nil
}

// UpdateAgentProfile 更新 Agent bot 资料:users.nickname/avatar + 该 bot 所在所有群的
// group_members.nickname,并推送 groupMembersChanged 给相应群成员。
func UpdateAgentProfile(ctx context.Context, agentID int64, patch AgentProfilePatch) error {
	if patch.Name == nil && patch.Avatar == nil {
		return fmt.Errorf("%w: 至少提供 name 或 avatar", ErrInvalidAgentInput)
	}
	var name *string
	if patch.Name != nil {
		n, err := normalizeAgentName(*patch.Name)
		if err != nil {
			return err
		}
		name = &n
	}
	avatarProvided := patch.Avatar != nil
	var avatar *string
	if avatarProvided {
		av, err := normalizeAgentAvatar(patch.Avatar)
		if err != nil {
			return err
		}
		avatar = av // 显式空串 → nil(清空头像)
	}

	acct, err := findAgentAccount(ctx, agentID)
	if err != nil {
		return err
	}
	if acct == nil {
		return ErrAgentNotFound
	}

	tx, err := db.PG().Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if name != nil {
		if _, err := tx.Exec(ctx,
			`UPDATE users SET nickname = $2, updated_at = now() WHERE id = $1`,
			acct.UserID, *name); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE group_members SET nickname = $2 WHERE user_id = $1`,
			acct.UserID, *name); err != nil {
			return err
		}
	}
	if avatarProvided {
		if _, err := tx.Exec(ctx,
			`UPDATE users SET avatar = $2, updated_at = now() WHERE id = $1`,
			acct.UserID, avatar); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}

	// 通知 bot 所在群的成员刷新成员资料(名字/头像皆可能变化)。
	rows, err := db.PG().Query(ctx,
		`SELECT DISTINCT group_id FROM group_members WHERE user_id = $1`, acct.UserID)
	if err != nil {
		LogWarn("查询 Agent 所在群失败,跳过成员变更通知", err)
		return nil
	}
	var groupIDs []int64
	for rows.Next() {
		var gid int64
		if err := rows.Scan(&gid); err != nil {
			rows.Close()
			LogWarn("读取 Agent 所在群失败,跳过成员变更通知", err)
			return nil
		}
		groupIDs = append(groupIDs, gid)
	}
	rows.Close()
	for _, gid := range groupIDs {
		notifyGroupMembersChanged(ctx, gid)
	}
	return nil
}

// RevokeAgent 注销 Agent 的 biz bot 身份:校验归属后 bot 置 deleted、删除所有
// group_members 行并推送 groupMembersChanged;消息历史保留。
func RevokeAgent(ctx context.Context, agentID, ownerUserID int64) error {
	acct, err := findAgentAccount(ctx, agentID)
	if err != nil {
		return err
	}
	if acct == nil {
		return ErrAgentNotFound
	}
	if acct.OwnerUserID != ownerUserID {
		return ErrForbidden
	}

	rows, err := db.PG().Query(ctx,
		`SELECT group_id FROM group_members WHERE user_id = $1`, acct.UserID)
	if err != nil {
		return err
	}
	var groupIDs []int64
	for rows.Next() {
		var gid int64
		if err := rows.Scan(&gid); err != nil {
			rows.Close()
			return err
		}
		groupIDs = append(groupIDs, gid)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	tx, err := db.PG().Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `DELETE FROM group_members WHERE user_id = $1`, acct.UserID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE users SET status = 'deleted', updated_at = now()
		WHERE id = $1 AND type = 'bot'`, acct.UserID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx,
		`UPDATE agent_accounts SET updated_at = now() WHERE agent_id = $1`, agentID); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}

	for _, gid := range groupIDs {
		notifyGroupMembersChanged(ctx, gid)
	}
	return nil
}

// InviteAgentToGroup 邀请 Agent 进群(用户态):
// 校验调用者是群成员、Agent 属于调用者、bot 存活;幂等写入 group_members
// (nickname=Agent 名)并推送 groupMembersChanged。
func InviteAgentToGroup(ctx context.Context, callerID, groupID, agentID int64) (*InviteAgentResult, error) {
	if groupID <= 0 || agentID <= 0 {
		return nil, fmt.Errorf("%w: groupId/agentId 非法", ErrInvalidAgentInput)
	}
	ok, err := groupRepo.IsMember(ctx, groupID, callerID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrForbidden
	}
	acct, err := findAgentAccount(ctx, agentID)
	if err != nil {
		return nil, err
	}
	if acct == nil {
		return nil, ErrAgentNotFound
	}
	if acct.OwnerUserID != callerID {
		return nil, ErrForbidden
	}
	bot, err := FindBotByID(ctx, acct.UserID)
	if err != nil {
		return nil, err
	}
	if bot == nil {
		return nil, ErrBotNotFound
	}

	var nickname string
	if err := db.PG().QueryRow(ctx, `
		SELECT COALESCE(NULLIF(nickname, ''), username) FROM users WHERE id = $1`, acct.UserID,
	).Scan(&nickname); err != nil {
		return nil, err
	}

	if _, err := db.PG().Exec(ctx, `
		INSERT INTO group_members (group_id, user_id, role, nickname)
		VALUES ($1, $2, 'member', $3)
		ON CONFLICT (group_id, user_id) DO UPDATE SET nickname = EXCLUDED.nickname`,
		groupID, acct.UserID, nickname); err != nil {
		return nil, err
	}
	// 与普通成员一致:补会话关系行(幂等),保证群会话列表同构。
	if _, err := db.PG().Exec(ctx, `
		INSERT INTO user_conversations (user_id, conversation_id) VALUES ($1, $2)
		ON CONFLICT (user_id, conversation_id) DO NOTHING`,
		acct.UserID, repo.GroupConvID(groupID)); err != nil {
		return nil, err
	}

	notifyGroupMembersChanged(ctx, groupID)
	return &InviteAgentResult{
		BotUserID: acct.UserID, ConversationID: repo.GroupConvID(groupID),
	}, nil
}

// RemoveAgentFromGroup 将 Agent 移出群(幂等):群主可移除任意 Agent,
// Agent 所有者可移除自己的 Agent;仅删 group_members 行,消息历史保留。
func RemoveAgentFromGroup(ctx context.Context, callerID, groupID, agentID, botUserID int64) error {
	if groupID <= 0 {
		return fmt.Errorf("%w: groupId 非法", ErrInvalidAgentInput)
	}
	if agentID <= 0 && botUserID <= 0 {
		return fmt.Errorf("%w: 需要 agentId 或 botUserId", ErrInvalidAgentInput)
	}

	var acct *AgentAccount
	var err error
	if agentID > 0 {
		acct, err = findAgentAccount(ctx, agentID)
	} else {
		acct, err = findAgentAccountByUserID(ctx, botUserID)
	}
	if err != nil {
		return err
	}
	if acct == nil {
		if agentID > 0 {
			return ErrAgentNotFound
		}
		return ErrBotNotFound
	}
	if agentID > 0 && botUserID > 0 && botUserID != acct.UserID {
		return fmt.Errorf("%w: agentId 与 botUserId 不匹配", ErrInvalidAgentInput)
	}

	g, _, err := groupRepo.Info(ctx, groupID)
	if err != nil {
		return err
	}
	if !canRemoveAgent(callerID, g.OwnerID, acct.OwnerUserID) {
		return ErrForbidden
	}

	tag, err := db.PG().Exec(ctx,
		`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, groupID, acct.UserID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() > 0 {
		notifyGroupMembersChanged(ctx, groupID)
	}
	return nil
}

// ListGroupAgents 列出群内 Agent 成员(仅群成员可查)。
func ListGroupAgents(ctx context.Context, callerID, groupID int64) ([]GroupAgentItem, error) {
	ok, err := groupRepo.IsMember(ctx, groupID, callerID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrForbidden
	}
	rows, err := db.PG().Query(ctx, `
		SELECT a.agent_id, a.user_id,
		       COALESCE(NULLIF(m.nickname, ''), NULLIF(u.nickname, ''), u.username),
		       u.avatar,
		       a.owner_user_id,
		       COALESCE(NULLIF(owner.nickname, ''), owner.username)
		FROM group_members m
		JOIN users u ON u.id = m.user_id AND u.type = 'bot' AND u.status <> 'deleted'
		JOIN agent_accounts a ON a.user_id = u.id
		JOIN users owner ON owner.id = a.owner_user_id
		WHERE m.group_id = $1
		ORDER BY m.joined_at ASC, m.id ASC`, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GroupAgentItem{}
	for rows.Next() {
		var it GroupAgentItem
		if err := rows.Scan(&it.AgentID, &it.BotUserID, &it.Name, &it.Avatar,
			&it.OwnerUserID, &it.OwnerName); err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}
