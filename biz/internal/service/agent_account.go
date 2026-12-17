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

// 【AG-17】判断数据库错误是否为 PostgreSQL 唯一约束冲突。
//
// 【执行流程】用 errors.As 把 err 转成 *pgconn.PgError,能转且错误码为 23505
// 就返回 true,其余情况返回 false。
func isUniqueConstraintViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// 【AG-14】按固定约定生成 bot 用户名:agent_user_<agentId>(不接受外部传入)。
//
// 【执行流程】agentId 小于等于 0 返回 ErrInvalidAgentInput;拼出用户名后
// 检查总长度不超过 users.username 列宽 50,超过也返回 ErrInvalidAgentInput。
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

// 【AG-15】校验并规整 Agent 名称。
//
// 【执行流程】先去掉首尾空白;为空返回 ErrInvalidAgentInput;
// 再按 rune(一个 unicode 字符,中文也算 1 个)数长度,超过 50 返回 ErrInvalidAgentInput。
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

// 【AG-16】校验头像地址,把空串规整为 nil(表示清空头像)。
//
// 【执行流程】入参为 nil 直接返回 nil;去掉首尾空白后为空也返回 nil;
// 长度超过 255 返回 ErrInvalidAgentInput,否则返回指向新字符串的指针。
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

// 【AG-18】按 agent_id 查 Agent 映射(agent_accounts 一行)。
//
// 【执行流程】直接用主库 SQL 查 agent_id/user_id/owner_user_id(主库避开从库延迟);
// 查无行(pgx.ErrNoRows)返回 (nil, nil),其它查询错误原样返回。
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

// 【AG-27】按 bot 用户 id 反查 Agent 映射。
//
// 【执行流程】查 agent_accounts 里 user_id 对应的一行并扫描成 AgentAccount;
// 没有记录返回 (nil, nil),其它错误原样返回。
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

// 【AG-13】为 Agent 幂等开通或更新 biz 侧 bot 身份(agent-server 内部端点调用)。
//
// 【执行流程】先校验 agentId、name、avatar 并确认 ownerUserID 是存活真人;
// 开事务(要么全部成功要么全部回滚)后拿 pg_advisory_xact_lock(按 agentId 串行化,事务结束自动释放);
// 已有映射就只同步 users 昵称/头像/type='bot' 与 owner_user_id 后提交;
// 没有则用随机 bcrypt 密码占位插 users(username 固定 agent_user_<agentId>)并 upsert agent_accounts,返回 bot 用户 id。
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

// 【AG-20】更新 Agent 的名称/头像,并同步它在所有群的成员昵称和成员列表通知。
//
// 【执行流程】name 和 avatar 都没传返回参数错误;校验规整后按 agentId 查映射(找不到回 ErrAgentNotFound);
// 开事务:传了 name 就更新 users.nickname 和该 bot 在所有群的 group_members.nickname,
// 传了 avatar 就更新 users.avatar,然后提交;最后查 bot 所在群逐个推 groupMembersChanged(失败只告警)。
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

// 【AG-22】注销 Agent 的 biz bot 身份:校验归属后移出所有群并把 bot 标记为已删除。
//
// 【执行流程】按 agentId 查映射(不存在回 ErrAgentNotFound),owner_user_id 不等于调用者回 ErrForbidden;
// 先查出 bot 加入的全部群 id;开事务删 group_members、把 users.status 置 'deleted'(仅 type='bot')、
// 更新 agent_accounts 时间戳后提交;最后给这些群逐个推 groupMembersChanged,历史消息保留不删。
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

// 【AG-24】把 Agent 邀请进群(用户态):校验权限与 bot 存活后幂等写入群成员和会话关系。
//
// 【执行流程】先校验 groupId/agentId,查调用者是否群成员(否则 ErrForbidden),按 agentId 查映射
// 并要求是调用者自己的 Agent,再查 bot 是否存活(FindBotByID,见 AG-40);
// 取 Agent 昵称(空则回落到用户名),upsert group_members(nickname=该名称)并幂等补 user_conversations 行,
// 最后推 groupMembersChanged 并返回 botUserId 与 group_<id>。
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

// 【AG-26】按群主或 Agent 所有者权限把 Agent 移出群(幂等,历史消息保留)。
//
// 【执行流程】校验 groupId 以及 agentId/botUserId 至少给一个;按 agentId 查映射,没给 agentId 时
// 按 botUserId 反查(findAgentAccountByUserID,见 AG-27);两个都传时必须匹配;
// 再查群资料(AG-43)判断调用者是否群主或 Agent 所有者(canRemoveAgent,见 AG-42);
// 最后删 group_members 行,删掉了(影响行数>0)才推 groupMembersChanged。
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

// 【AG-29】列出群内所有存活 Agent 成员(仅群成员可查)。
//
// 【执行流程】先用 IsMember 校验调用者是群成员(否则 ErrForbidden);再一条 SQL 从 group_members 出发
// JOIN users(type='bot' 且未删除)、agent_accounts 和所有者 users,按入群时间排序;
// 名称优先取群昵称,其次用户昵称,再退到用户名,结果装配成 GroupAgentItem 列表返回。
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
