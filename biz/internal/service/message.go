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
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/observability"
	"github.com/our-chat/biz/internal/repo"
)

// message.go:落库 + 发号 + 幂等去重。
//
// 写入路径的演进(每次只改一个变量,均有同轮 A/B):
//  1. Node 时期:消息事务内做会话发号(UPDATE next_seq),行锁 + 提交把同会话写串行化,
//     单会话约 33 msg/s,系统 1500~2000 msg/s 断崖。
//  2. 发号外置到 Redis 后,发现"每消息 3 次 PG 写"(会话/消息/关系行)成为新放大点;
//     用四级进程内缓存把会话与关系行写降为"每会话一次"(PG 写入压力约 1/3,
//     tp_r25 p99 2961→156ms、tp_r30 错误率 79.9%→0)。缓存只记"已存在",不记查询结果。
//  3. 稳态去掉显式事务(方向 B)。关键认知:PG 里没有"不在事务里"的语句——单条语句也会
//     被包进一个隐式事务(autocommit),由服务器在语句结束时提交。对"只有一条 INSERT"的
//     稳态,显式 BEGIN/COMMIT 不多买任何原子性或持久性,只多买"多条语句一起成功/失败";
//     而稳态(关系行缓存全命中)根本没有第二条语句,这份能力用不上。
//     代价是每条消息多 2 次协议往返(BEGIN、COMMIT),且连接从 BEGIN 一直持有到 COMMIT。
//     池按"连接·秒"计容量,持有时间约 3 倍 → 可用容量约 1/3。
//     实测 p95 375→49ms、p99 861→101ms、池等待 47.5→5.2ms。提交次数没变,所以不省 fsync
//     (PG 可让并发提交共享一次 flush,但覆盖范围不可控;确定性摊薄要靠组提交)。
//  4. 限流/幂等/发号合并为一次 Lua(方向 C),并给 seq 唯一索引加"换号重试"(方向 A)。
//
// 尚未做:组提交批量写入(方向 E)。当前每条消息仍是一次独立提交、一次 WAL fsync,
// 单条成本 F+c;批量化后为 F/N+c,是单副本从约 7000 走向 1.2~2 万 msg/s 的关键一步。
// 做批量前必须先满足:唯一索引已上线、正文长度已校验(防毒丸批)、writer 按会话串行。

// Message 消息主体(BigInt→int64 JSON 输出 number,JSONB 原样透传)。
type Message = repo.Message

// PersistMessageInput 落库入参。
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

// PersistMessageResult 落库结果(Deduped=true 表示幂等命中未新写入)。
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
// 「进程内」= 每个 biz 副本各自的内存(sync.Map),不跨副本共享;不放 Redis 是因为每条消息都要查它,
// 放本地命中是 0 次网络往返(放 Redis 仍要 1 次往返,等于没省),且正确性由 DB 的 ON CONFLICT 兜底,
// 缓存未命中/重启清空只会多跑一次 SQL,不影响结果。
var (
	convExistsCache sync.Map // convID -> struct{}
	ucExistsCache   sync.Map // "userId:convID" -> struct{}
)

// ensureConversation 会话兜底创建(首条消息触发;缓存命中跳过写入)。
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

// 【IM-20】把一条消息落库并拿到会话内 seq;幂等命中时返回首次那条,不重复写。
//
// 【执行流程】先校验群消息的发送者是群成员(单聊沿用既有行为),再兜底建会话:查进程内缓存
// convExistsCache(key=conversationId,value=空 struct{},仅表示"conversations 表里这行已确认存在",
// 不是消息缓存也不是查询结果缓存),命中就跳过建行;未命中才执行 INSERT ... ON CONFLICT DO NOTHING,
// 成功后把 key 写进缓存(多副本各有各的缓存,重复插入由 ON CONFLICT 吸收)。
// 然后循环「取号 → INSERT」最多 3 次:重试循环包住取号而不只包 INSERT,因为复用旧号会再撞
// 同一个唯一索引。INSERT 是 ON CONFLICT DO NOTHING:返回 ErrNoRows 说明幂等索引命中,
// 回读首次落库的那条并标 Deduped;撞 seq 唯一索引(23505)说明这个号真被占了,重建计数器后换号。
// 正确性不建立在"收到成功响应"上:没收到响应绝不 ack(ack = 已持久化),客户端用同一 clientMsgId
// 重试,uniq_msg_idem 把"其实已提交"的重试收敛成幂等命中;多占的号造成跳号,而 seq 只要求单调。
// 本函数还会间接用到另外三个进程内缓存:关系行 ucExistsCache(见 IM-21)、seq 初始化标记
// seqInitialized、幂等标记 idemLocal(均在 seq.go),都只是省一次往返,清掉不影响正确性。
func PersistMessage(ctx context.Context, input PersistMessageInput) (*PersistMessageResult, error) {
	ctx, span := observability.Tracer().Start(ctx, "biz.persist_message",
		trace.WithAttributes(
			attribute.String("conversation_id", input.ConversationID),
			attribute.String("client_msg_id", input.ClientMsgID),
		),
	)
	defer span.End()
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

	// 1. 会话兜底创建(消息先到也能建会话;convType 按前缀推断)
	if err := ensureConversation(ctx, input.ConversationID); err != nil {
		return nil, err
	}

	// 2+3. 限流 + 幂等 + 发号合并为一次 Redis 往返(方向C),再落库;
	//      撞 uq_messages_conv_seq 时换号重试(有界,唯一索引是最后一道门)。
	var res *PersistMessageResult
	for attempt := 1; attempt <= maxSeqConflictRetry; attempt++ {
		seq, deduped, err := AllocSeq(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
		if err != nil {
			return nil, err
		}
		if deduped {
			if m := findByIdemKey(ctx, input.ConversationID, input.SenderID, input.ClientMsgID); m != nil {
				return &PersistMessageResult{Message: m, Deduped: true}, nil
			}
			// 缓存残留但库中无行(极少见):穿透,重新取号后继续
			if seq, err = NextSeq(ctx, input.ConversationID); err != nil {
				return nil, err
			}
		}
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

// 【AG-52】单条消息落库 SQL:在同一语句里插入 messages 并同步写一条 message_outbox 事件。
//
// 【执行流程】用 CTE(公用表表达式,一条 SQL 里的临时子查询)先 INSERT messages,m 返回新消息行;
// o 再从 m 取 conversation_id/seq/id 插入 message_outbox(op='created'),靠唯一键跳过重复;
// 最后从 m LEFT JOIN o 返回新消息,幂等冲突时 m 为空返回 ErrNoRows。单条语句 PG 也会包一个
// 隐式事务(autocommit,语句结束自动提交),消息与 outbox 要么一起成功要么一起不写;
// messages 按 conversation_id 分区,INSERT 必须带该分区键才能路由到正确分区。
//
// 【潜在问题/优化方向】outbox 表未迁移或写入异常会让整条消息插入失败并回滚;事件体不带正文,
// 消费端仍需按 conversationId/seq 回查 biz。这里省的是 BEGIN/COMMIT 往返而非 fsync,不要再加回显式事务。
const insertMessageSQL = `
	WITH m AS (
		INSERT INTO messages
			(conversation_id, sender_id, seq, client_msg_id, content, type, status, mentions, extra, file_info)
		VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, $8, $9)
		ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
		RETURNING id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
			mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at
	),
	o AS (
		INSERT INTO message_outbox (conversation_id, seq, server_msg_id, op)
		SELECT conversation_id, seq, id, 'created' FROM m
		ON CONFLICT (conversation_id, server_msg_id, op, version) DO NOTHING
		RETURNING id
	)
	SELECT m.id, m.conversation_id, m.sender_id, m.seq, m.client_msg_id, m.content, m.type, m.status,
		m.mentions, m.is_edited, m.is_deleted, m.extra, m.file_info, m.edit_history, m.timestamp, m.created_at, m.updated_at
	FROM m LEFT JOIN o ON true`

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

// 【IM-21】用给定的 seq 把消息写进去:能省事就省事,该开事务才开事务。
//
// 【执行流程】先算哪些参与者还没有 user_conversations 关系行:逐个查进程内缓存 ucExistsCache
// (key="userId:convID",存在即表示该用户在该会话的关系行已确认写过;新成员/首条消息才缺)。
// 一条都不缺 —— 稳态,走 persistSingleStatement:一条 INSERT 加一个隐式事务(autocommit),
// 1 次往返,省掉 BEGIN/COMMIT 的两次往返和连接持有时间。有人缺行 —— 只在首条消息或新成员入群时
// 出现,走 persistWithTx:同一个事务里先 INSERT 消息再批量插关系行,保住两者原子。
// 低频路径必须保留事务,因为关系行缺失会让该用户 /user/sync 一直 403。
func persistWithSeq(ctx context.Context, input PersistMessageInput, seq int64) (*PersistMessageResult, error) {
	missing := missingParticipants(input)
	if len(missing) == 0 {
		return persistSingleStatement(ctx, input, seq)
	}
	return persistWithTx(ctx, input, seq, missing)
}

// persistSingleStatement 稳态路径:一条语句 + 隐式事务(不是"没有事务")。
// 单条 INSERT 的原子性/持久性与显式事务完全一致;省掉的是 BEGIN/COMMIT 两次往返
// 与连接持有时间(池按"连接·秒"计容量,持有 3 条语句的时间 = 容量只剩 1/3)。
//
// ErrNoRows 不是错误:ON CONFLICT DO NOTHING 在幂等冲突时不返回行,这是"命中幂等"的
// 唯一信号。不要改成"先 SELECT 再 INSERT":那是两次往返,且引入 check-then-act 竞态。
func persistSingleStatement(ctx context.Context, input PersistMessageInput, seq int64) (*PersistMessageResult, error) {
	conn, err := db.AcquireWrite(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	m, err := scanMessage(conn.QueryRow(ctx, insertMessageSQL, insertArgs(input, seq)...))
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

// 【AG-53】在低频事务路径里同事务写入消息、缺失的关系行和 outbox 事件。
//
// 【执行流程】拿写连接开事务(一组 SQL 要么全成功要么全回滚),先用 AG-52 的 SQL 插消息,
// 幂等冲突回滚并返回去重结果;再批量插 user_conversations 关系行,然后插一条
// message_outbox(op='created'),最后 Commit。提交成功后才把新关系写进 ucExistsCache 并标记幂等。
//
// 【潜在问题/优化方向】关系行缺失会让该用户 /user/sync 一直 403,所以这条路径必须保留事务,
// 不要推广回高频稳态路径;当前 outbox 只写 created,后续消息编辑/撤回需要补 updated/deleted
// 的插入位置与 version 递增。
func persistWithTx(ctx context.Context, input PersistMessageInput, seq int64, missing []int64) (*PersistMessageResult, error) {
	conn, err := db.AcquireWrite(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	tx, err := conn.Begin(ctx)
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
	// outbox 与消息/关系行同事务;幂等重复不写
	if _, err := tx.Exec(ctx, `
		INSERT INTO message_outbox (conversation_id, seq, server_msg_id, op)
		VALUES ($1, $2, $3, 'created')
		ON CONFLICT (conversation_id, server_msg_id, op, version) DO NOTHING`,
		input.ConversationID, m.Seq, m.ID); err != nil {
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

// dedupedResult 幂等命中:标记缓存并取首次落库结果。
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
//
// 必须走写库(PG)而不是只读池:这是"刚 INSERT 后回查"的写后读,复制延迟会导致查不到,
// 进而误判为 errUnexpectedIdemMiss。同理,seq 装载、权限校验等写后读都不能切 RO()。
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

// normalizeJSON 把空 RawMessage 归一为默认值。
func normalizeJSON(raw json.RawMessage, def string) []byte {
	if len(raw) == 0 {
		return []byte(def)
	}
	return raw
}

// GetConversationMembers 会话成员读取:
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

// DeriveParticipants 从 single_<u1>_<u2> 解析双方;异常仅发送者。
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

// MarkMentions @提醒旁路:被 @ 成员 mentionSeq 单调推到该消息 seq。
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
