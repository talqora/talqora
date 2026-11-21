package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/repo"
)

// message.go:落库 + 发号 + 幂等去重(语义对齐 server/src/services/message.ts)。

// Message 消息主体(Prisma Message 对齐;BigInt→int64 JSON 输出 number,JSONB 原样透传)。
type Message = repo.Message

// PersistMessageInput 落库入参(message.ts:5-16)。
type PersistMessageInput struct {
	ConversationID string
	SenderID       int64
	ClientMsgID    string
	Content        string
	Type           string
	Mentions       json.RawMessage // nil → '[]'
	Extra          json.RawMessage // nil → '{}'
	FileInfo       json.RawMessage // nil → '{}'
	ParticipantIDs []int64
}

// PersistMessageResult 落库结果(message.ts:18-22;Deduped=true 表示幂等命中未新写入)。
type PersistMessageResult struct {
	Message *Message
	Deduped bool
}

var digitRe = regexp.MustCompile(`^\d+$`)

// ucKey 关系行缓存键。
func ucKey(uid int64, convID string) string {
	return strconv.FormatInt(uid, 10) + ":" + convID
}

// convExistsCache / ucExistsCache:进程内「已确认存在」缓存(会话与关系行均无删除路径,
// 创建一次后恒存在;多副本下 INSERT ... ON CONFLICT DO NOTHING 幂等,缓存仅省写库往返)。
var (
	convExistsCache sync.Map // convID -> struct{}
	ucExistsCache   sync.Map // "userId:convID" -> struct{}
)

// ensureConversation 会话兜底创建(首条消息触发;缓存命中跳过写入,message.ts:35-39 语义不变)。
func ensureConversation(ctx context.Context, convID string) error {
	if _, ok := convExistsCache.Load(convID); ok {
		return nil
	}
	convType := "single"
	if strings.HasPrefix(convID, "group_") {
		convType = "group"
	}
	if _, err := db.PG().Exec(ctx,
		"INSERT INTO conversations (id, conv_type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
		convID, convType); err != nil {
		return err
	}
	convExistsCache.Store(convID, struct{}{})
	return nil
}

// PersistMessage 落库 + 发号 + 幂等去重。
// 语义对齐 message.ts:28-92:
//  1. 会话不存在则建(ON CONFLICT DO NOTHING,原子去重);
//  2. seq = Redis INCR(见 seq.go;Redis 故障降级 DB 行锁);
//  3. INSERT message 撞 uniq_msg_idem → 取首次结果返回(deduped=true,不重复扇出);
//  4. 确保参与者 user_conversations 行存在(ON CONFLICT DO NOTHING)。
func PersistMessage(ctx context.Context, input PersistMessageInput) (*PersistMessageResult, error) {
	// 0. 群消息:发送者必须是群成员(单聊沿用既有行为,避免影响历史数据)
	if gid, ok := ParseGroupConvID(input.ConversationID); ok {
		member, err := groupRepo.IsMember(ctx, gid, input.SenderID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, ErrNotGroupMember
		}
	}

	// 1. 会话兜底创建(消息先到也能建会话;convType 按前缀推断,message.ts:35-39)
	if err := ensureConversation(ctx, input.ConversationID); err != nil {
		return nil, err
	}

	// 2. 幂等缓存前置:命中 → 查库返回首次结果(不 INCR,避免跳号)
	if hit, err := CheckIdempotency(ctx, input.ConversationID, input.SenderID, input.ClientMsgID); err == nil && hit {
		if m := findByIdemKey(ctx, input.ConversationID, input.SenderID, input.ClientMsgID); m != nil {
			return &PersistMessageResult{Message: m, Deduped: true}, nil
		}
		// 缓存残留但库中无行(极少见:缓存 TTL 内被清理):穿透继续走正常路径
	}

	// 3. 发号 + 落库。撞 uq_messages_conv_seq 时换号重试(有界)。
	// 唯一索引是「seq 不再重号」的最后一道门(迁移 0008);若没有重试,撞索引会被
	// 下面的幂等分支误判成 errUnexpectedIdemMiss,客户端重发仍会撞同一个号 → 死循环。
	var res *PersistMessageResult
	for attempt := 1; attempt <= maxSeqConflictRetry; attempt++ {
		seq, err := NextSeq(ctx, input.ConversationID)
		if err != nil {
			return nil, err
		}
		res, err = persistWithSeq(ctx, input, seq)
		if err == nil {
			return res, nil
		}
		if !errors.Is(err, errSeqConflict) {
			return nil, err
		}
		metrics.IncSeqConflict()
		// 23505 是「这个号真的被占了」的权威证据(不是并发时序猜测),据此重建计数器:
		// 删除本进程标记 + Redis 键,下一次取号按 max(seq)+余量重新装载。
		RecoverSeqKey(ctx, input.ConversationID)
		slog.Warn("seq 撞唯一索引,已重建计数器并重试", "conv", input.ConversationID, "seq", seq, "attempt", attempt)
	}
	return nil, errSeqConflict
}

// maxSeqConflictRetry 换号重试上限。唯一索引兜底路径,正常情况下永不命中。
const maxSeqConflictRetry = 3

// errSeqConflict 插入撞 uq_messages_conv_seq(该 seq 已被占用),调用方应换号重试。
var errSeqConflict = errors.New("seq 与已存在消息冲突")

// isSeqUniqueViolation 判断是否为 seq 唯一索引冲突(23505)。
// 幂等索引 uniq_msg_idem 由 INSERT ... ON CONFLICT 吸收,不会以错误形式返回;
// 因此除它以外的 23505 都是 seq 索引冲突。分区表上子索引名由 PG 自动生成(带分区后缀),
// 故此处按「不含 idem」判定,而不是精确匹配 uq_messages_conv_seq。
func isSeqUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
		return false
	}
	return !strings.Contains(pgErr.ConstraintName, "idem")
}

// insertMessageSQL 单条消息落库语句。
//
// 稳态只执行这一条:不在事务块里的语句由 PG 自动包一层隐式事务(autocommit),
// 因此不需要 BEGIN/COMMIT —— 那两条是纯协议开销,却把连接池持有时间放大 3 倍
// (方向 B,报告 §5.2:3 次往返 → 1 次,单副本上限 2800 → ~7000 msg/s)。
// 注意:这里省的是往返与持有时间,**不是 fsync**;减少 fsync 要靠组提交。
const insertMessageSQL = `
	INSERT INTO messages
		(conversation_id, sender_id, seq, client_msg_id, content, type, status, mentions, extra, file_info)
	VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, $8, $9)
	ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
	RETURNING id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
		mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at`

// insertArgs INSERT 的参数(JSON 列统一兜底默认值;type 缺省 text)。
func insertArgs(input PersistMessageInput, seq int64) []any {
	msgType := input.Type
	if msgType == "" {
		msgType = "text"
	}
	return []any{
		input.ConversationID, input.SenderID, seq, input.ClientMsgID, input.Content, msgType,
		normalizeJSON(input.Mentions, "[]"), normalizeJSON(input.Extra, "{}"), normalizeJSON(input.FileInfo, "{}"),
	}
}

// scanMessage 按 insertMessageSQL 的列序解码一行。
func scanMessage(row pgx.Row) (*Message, error) {
	var m Message
	err := row.Scan(&m.ID, &m.ConversationID, &m.SenderID, &m.Seq, &m.ClientMsgID, &m.Content, &m.Type,
		&m.Status, &m.Mentions, &m.IsEdited, &m.IsDeleted, &m.Extra, &m.FileInfo, &m.EditHistory,
		&m.Timestamp.Time, &m.CreatedAt.Time, &m.UpdatedAt.Time)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

// missingParticipants 关系行缓存未命中的参与者(稳态为空;首条消息/新成员才非空)。
func missingParticipants(input PersistMessageInput) []int64 {
	var missing []int64
	for _, uid := range input.ParticipantIDs {
		if _, ok := ucExistsCache.Load(ucKey(uid, input.ConversationID)); !ok {
			missing = append(missing, uid)
		}
	}
	return missing
}

// persistWithSeq 用给定 seq 落库。
//   - 稳态(关系行缓存全命中):单条 INSERT,1 次往返,不开事务;
//   - 首条消息 / 新成员入群(每会话 1~2 次):显式事务,保住「消息 + 关系行」原子。
//
// 不用事务保护高频路径的代价是「关系行与消息不再原子」,而关系行缺失会让该用户
// /user/sync 403,所以低频路径保留事务,而不是简单删掉 BEGIN/COMMIT。
func persistWithSeq(ctx context.Context, input PersistMessageInput, seq int64) (*PersistMessageResult, error) {
	missing := missingParticipants(input)
	if len(missing) == 0 {
		return persistSingleStatement(ctx, input, seq)
	}
	return persistWithTx(ctx, input, seq, missing)
}

// persistSingleStatement 稳态路径:一条语句,隐式事务。
func persistSingleStatement(ctx context.Context, input PersistMessageInput, seq int64) (*PersistMessageResult, error) {
	m, err := scanMessage(db.PG().QueryRow(ctx, insertMessageSQL, insertArgs(input, seq)...))
	if errors.Is(err, pgx.ErrNoRows) {
		return dedupedResult(ctx, input)
	}
	if isSeqUniqueViolation(err) {
		return nil, errSeqConflict
	}
	if err != nil {
		return nil, err
	}
	MarkIdempotent(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
	return &PersistMessageResult{Message: m, Deduped: false}, nil
}

// persistWithTx 低频路径:消息与关系行同一事务(首条消息/新成员)。
func persistWithTx(ctx context.Context, input PersistMessageInput, seq int64, missing []int64) (*PersistMessageResult, error) {
	tx, err := db.PG().Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	m, err := scanMessage(tx.QueryRow(ctx, insertMessageSQL, insertArgs(input, seq)...))
	if errors.Is(err, pgx.ErrNoRows) {
		tx.Rollback(ctx) //nolint:errcheck
		return dedupedResult(ctx, input)
	}
	if isSeqUniqueViolation(err) {
		tx.Rollback(ctx) //nolint:errcheck
		return nil, errSeqConflict
	}
	if err != nil {
		tx.Rollback(ctx) //nolint:errcheck
		return nil, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO user_conversations (user_id, conversation_id)
		SELECT unnest($1::bigint[]), $2
		ON CONFLICT (user_id, conversation_id) DO NOTHING`,
		missing, input.ConversationID); err != nil {
		tx.Rollback(ctx) //nolint:errcheck
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	// 提交成功后才回填缓存(失败不回填,下次重试仍走事务路径)
	for _, uid := range missing {
		ucExistsCache.Store(ucKey(uid, input.ConversationID), struct{}{})
	}
	MarkIdempotent(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
	return &PersistMessageResult{Message: m, Deduped: false}, nil
}

// dedupedResult 幂等命中:标记缓存并取首次落库结果(message.ts:80-89)。
func dedupedResult(ctx context.Context, input PersistMessageInput) (*PersistMessageResult, error) {
	MarkIdempotent(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
	existed := findByIdemKey(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
	if existed != nil {
		return &PersistMessageResult{Message: existed, Deduped: true}, nil
	}
	return nil, errUnexpectedIdemMiss
}

var errUnexpectedIdemMiss = errors.New("幂等命中但首次消息缺失")

// findByIdemKey 按幂等三元组查首次落库消息。
func findByIdemKey(ctx context.Context, convID string, senderID int64, clientMsgID string) *Message {
	var m Message
	err := db.PG().QueryRow(ctx, `
		SELECT id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
			mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at
		FROM messages WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3`,
		convID, senderID, clientMsgID,
	).Scan(&m.ID, &m.ConversationID, &m.SenderID, &m.Seq, &m.ClientMsgID, &m.Content, &m.Type,
		&m.Status, &m.Mentions, &m.IsEdited, &m.IsDeleted, &m.Extra, &m.FileInfo, &m.EditHistory,
		&m.Timestamp.Time, &m.CreatedAt.Time, &m.UpdatedAt.Time)
	if err != nil {
		return nil
	}
	return &m
}

// normalizeJSON 把空 RawMessage 归一为默认值(与 zod default 语义一致)。
func normalizeJSON(raw json.RawMessage, def string) []byte {
	if len(raw) == 0 {
		return []byte(def)
	}
	return raw
}

// GetConversationMembers 会话成员读取(message.ts:107-125):
// group_<id> → GroupMember 权威花名册;single_<u1>_<u2> → 解析双方;异常 → 仅发送者。
func GetConversationMembers(ctx context.Context, convID string, senderID int64) ([]int64, error) {
	parts := strings.Split(convID, "_")
	if parts[0] == "group" && len(parts) > 1 && digitRe.MatchString(parts[1]) {
		groupID, _ := strconv.ParseInt(parts[1], 10, 64)
		rows, err := db.RO().Query(ctx,
			"SELECT user_id FROM group_members WHERE group_id = $1", groupID)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var ids []int64
		for rows.Next() {
			var uid int64
			if err := rows.Scan(&uid); err != nil {
				return nil, err
			}
			ids = append(ids, uid)
		}
		if rows.Err() != nil {
			return nil, rows.Err()
		}
		if len(ids) > 0 {
			return ids, nil
		}
		return []int64{senderID}, nil
	}
	return DeriveParticipants(convID, senderID), nil
}

// DeriveParticipants 从 single_<u1>_<u2> 解析双方(message.ts:96-105);异常仅发送者。
func DeriveParticipants(convID string, senderID int64) []int64 {
	parts := strings.Split(convID, "_")
	if parts[0] == "single" && len(parts) >= 3 {
		var ids []int64
		for _, p := range parts[1:3] {
			if digitRe.MatchString(p) {
				id, _ := strconv.ParseInt(p, 10, 64)
				ids = append(ids, id)
			}
		}
		if len(ids) == 2 {
			return ids
		}
	}
	return []int64{senderID}
}

// MarkMentions @提醒旁路(message.ts:127-140):被 @ 成员 mentionSeq 单调推到该消息 seq。
func MarkMentions(ctx context.Context, convID string, seq int64, mentionedIDs []int64) error {
	if len(mentionedIDs) == 0 {
		return nil
	}
	_, err := db.PG().Exec(ctx, `
		UPDATE user_conversations SET mention_seq = $3
		WHERE conversation_id = $1 AND user_id = ANY($2::bigint[]) AND mention_seq < $3`,
		convID, mentionedIDs, seq)
	return err
}
