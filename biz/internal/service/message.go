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

// PersistMessage 落库 + 发号 + 幂等去重。
// 流程:
//  1. 会话不存在则建(ON CONFLICT DO NOTHING,原子去重;进程内缓存命中则跳过);
//  2. 限流 + 幂等 + 发号合并为一次 Redis Lua(见 AllocSeq;Redis 故障降级 DB 行锁);
//  3. INSERT message 撞 uniq_msg_idem → 取首次结果返回(deduped=true,不重复扇出);
//  4. 确保参与者 user_conversations 行存在(稳态缓存命中不写;首条消息/新成员才写);
//  5. 撞 uq_messages_conv_seq(23505)→ 删计数器重建 + 换新号重试(有界 3 次)。
//
// 重试循环包住 AllocSeq 而不是只包 INSERT:每次重试必须重新取号,复用旧号会再次撞同一个
// 唯一索引。23505 是"这个号真的被占了"的权威证据,比任何进程内时序判断都可靠。
//
// 失败模型(DB 没有返回响应时必须知道):
// 客户端发出语句后只有两种结局——收到响应(成功/ErrorResponse),或没收到。没收到时,
// 客户端**无法判断这条语句是否已经提交**,这是"不确定提交"(in-doubt):
//   - 连接被对端关闭(RST/EOF):pgx 立即报错并作废连接;PG 后端检测到断连通常会回滚
//     未提交事务;但如果 COMMIT 已在服务端完成,提交仍然有效,只是客户端没看到回执;
//   - 网络黑洞/对端不响应:客户端会一直阻塞到 ctx 超时或 TCP keepalive 发现;
//     没有超时会永久占住一条池连接。ctx 取消只是尽力而为(pgx 发 CancelRequest,
//     语句若未干净结束会关闭连接),不保证回滚——COMMIT 进入落盘阶段可能无法取消;
//   - 服务端崩溃:未落盘的提交丢失,已落盘的提交在恢复后仍在。
//
// 因此本函数的正确性不建立在"收到成功响应"上,而建立在三层:
//  1. 没收到响应就绝不 ack(ack = 已持久化);
//  2. 客户端用同一 clientMsgId 重试;
//  3. uniq_msg_idem + ON CONFLICT DO NOTHING 把"其实已提交"的重试收敛为幂等命中。
//
// 如果 INSERT 已提交但响应丢失,重试会多占一个 seq 后撞幂等索引 → 返回首次结果,
// 不会产生第二条消息;跳号无害(seq 只要求单调,不要求连续)。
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

// insertMessageSQL 单条消息落库语句。
//
// 稳态只执行这一条。关键认知:PG 里没有"不开事务"的语句——单条语句也会被包进一个
// 隐式事务(autocommit),由服务器在语句结束时提交。它和显式事务在原子性/隔离性/持久性上
// 没有区别,区别只有三点:
//   - 显式事务能跨多条语句(稳态没有第二条语句,这份能力用不上);
//   - 显式事务要多发 BEGIN、COMMIT 两条协议消息,且连接从 BEGIN 一直持有到 COMMIT;
//   - 两者在 synchronous_commit=on 下都要求"提交返回前 WAL 已落盘";去事务并没有减少提交
//     次数,所以不省 fsync。PG 自身的 group commit 可让并发提交共享一次 fsync,但覆盖批次
//     不可控;要确定性地把 N 条合成一次 flush,得靠应用层组提交(方向 E)。
//
// 变更历史(方向 B):旧实现固定 Begin → INSERT → Commit,而稳态关系行恒为空,
// 事务保护的是一个几乎不发生的分支。同轮 A/B 实测:
//
//	p95 375→49ms、p99 861→101ms、平均取连接等待 47.5→5.2ms(9×);
//	model="raw"(BEGIN/COMMIT 抽不到表名)从约 2 条/消息降到约 0.01 条/消息。
//
// 注意:这里省的是往返与持有时间,**不是 fsync**;减少 fsync 要靠组提交(方向 E)。
// 不要为了"更安全"把 BEGIN/COMMIT 加回来——那会把已经解除的池占用重新装回去。
//
// 分区前提:messages 按 HASH(conversation_id) 分区,INSERT 必须带 conversation_id
// (路由键),PG 才能做 tuple routing;缺了会直接报错,不是"插到默认分区"。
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

// persistWithTx 低频路径:消息与关系行同一事务(首条消息/新成员)。
//
// 为什么只有这条路径保留事务:关系行缺失会让该用户 /user/sync 永久 403,
// 而稳态(缓存全命中)根本不需要写关系行。用事务保护一个"几乎不发生"的分支、
// 却让每条消息付两次往返,正是方向 B 修掉的根因——不要为了"统一"把事务推广回高频路径。
//
// 顺序:先 INSERT 消息、再 INSERT 关系行。若反过来,失败模式是"消息在、关系行缺"(永久 403);
// 当前顺序的失败模式是"整个事务回滚",两者都由同一事务保证原子,不必调整。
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
