package repo

import (
	"context"
	"strconv"

	"github.com/our-chat/biz/internal/db"
)

// ChatRepo 会话/消息读取与轻量写入。
type ChatRepo interface {
	UserConversations(ctx context.Context, userID string) ([]UserConversation, error)
	ConversationsByIDs(ctx context.Context, ids []string) ([]Conversation, error)
	Messages(ctx context.Context, convID string, beforeSeq int64, limit int) ([]Message, error)
	MessagesAfter(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error)
	MessagesSince(ctx context.Context, convID string, sinceSeq int64, limit int) ([]Message, error)
	LastMessages(ctx context.Context, convIDs []string) ([]Message, error)
	TouchConversation(ctx context.Context, convID string) error
	AddUserConversation(ctx context.Context, userID, convID string) error
}

type chatRepo struct{}

func NewChatRepo() ChatRepo { return chatRepo{} }

func (chatRepo) UserConversations(ctx context.Context, userID string) ([]UserConversation, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT id, user_id, conversation_id, last_read_message_id, last_synced_seq, last_read_seq,
			mention_seq, unread_count, is_muted, is_pinned, is_archived, joined_at, last_activity
		FROM user_conversations WHERE user_id = $1 ORDER BY last_activity DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []UserConversation{}
	for rows.Next() {
		var uc UserConversation
		if err := rows.Scan(&uc.ID, &uc.UserID, &uc.ConversationID, &uc.LastReadMsgID, &uc.LastSyncedSeq,
			&uc.LastReadSeq, &uc.MentionSeq, &uc.UnreadCount, &uc.IsMuted, &uc.IsPinned,
			&uc.IsArchived, &uc.JoinedAt.Time, &uc.LastActivity.Time); err != nil {
			return nil, err
		}
		list = append(list, uc)
	}
	return list, rows.Err()
}

func (chatRepo) ConversationsByIDs(ctx context.Context, ids []string) ([]Conversation, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT id, conv_type, title, avatar, next_seq, created_at, updated_at
		FROM conversations WHERE id = ANY($1::text[]) ORDER BY updated_at DESC`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Conversation{}
	for rows.Next() {
		var cv Conversation
		if err := rows.Scan(&cv.ID, &cv.ConvType, &cv.Title, &cv.Avatar, &cv.NextSeq,
			&cv.CreatedAt.Time, &cv.UpdatedAt.Time); err != nil {
			return nil, err
		}
		list = append(list, cv)
	}
	return list, rows.Err()
}

// Messages 分页读取会话消息:按 seq 从大到小取一页(最新的在前)。
//
// 一、这是什么分页方式
// 这是「键集分页」(keyset pagination),不是 offset 分页。翻页不靠"跳过前 N 条",
// 而是靠"上一页最旧那条的 seq"当游标。好处是无论翻到第几页,数据库都从索引的
// 同一个位置开始读,深页不会越翻越慢。
//
// 二、两个参数的含义
//   - beforeSeq = 0:取最新的一页(从当前最大的 seq 开始往旧读);
//   - beforeSeq > 0:只取 seq < beforeSeq 的消息,即"比这一条更旧"的下一页。
//     用严格小于,所以边界那条消息不会在两页里重复出现。
//
// 三、为什么 SQL 里查的是 limit+1 条(最容易看不懂的一点)
// 多查的那 1 条不返回给前端,只用来回答"后面还有没有下一页":
//   - 查到 limit+1 条 → hasMore=true,调用方截断成 limit 条返回;
//   - 只查到 ≤ limit 条 → hasMore=false,已经到底。
//
// 这样一次查询就同时拿到"这一页的数据"和"还有没有更多",不需要再跑一次 COUNT(*)。
// 调用方(handleMessagesDescPage / pageAsc)负责截断和计算 hasMore。
//
// 例:limit=50,会话当前最大 seq=1001
//
//	第 1 页 beforeSeq=0    → 查 51 条(1001..951),返回 50 条(1001..952),hasMore=true
//	第 2 页 beforeSeq=952  → 查 51 条(951..901), 返回 50 条(951..902), hasMore=true
//	最后一页 beforeSeq=902 → 只剩 30 条(901..872),  返回 30 条,          hasMore=false
//
// 四、为什么快
// 走 idx_messages_conv_seq(conversation_id, seq DESC):WHERE 定位到会话后,
// ORDER BY seq DESC 直接沿索引倒序读,LIMIT 一到就停,所以单页约 5ms,
// 且成本与会话总消息数无关。
//
// 不要改回 ORDER BY timestamp:那需要额外排序;旧的无 limit 全量升序实现实测
// p50 1874ms、仅 7 rps,单请求占 1.874 连接·秒(分页版的 375 倍),会把写路径饿死。
//
// 分区前提:messages 按 HASH(conversation_id) 分了 64 个分区,这里的
// "WHERE conversation_id = $1" 同时是分区键,PG 据此把查询裁剪到单个分区。
// 不要改成只按 seq 范围过滤(那会扫全部 64 个分区),也不要把会话 ID 做成可选条件。
func (chatRepo) Messages(ctx context.Context, convID string, beforeSeq int64, limit int) ([]Message, error) {
	where := "WHERE conversation_id = $1"
	args := []any{convID}
	if beforeSeq > 0 {
		where += " AND seq < $2"
		args = append(args, beforeSeq)
	}
	where += " ORDER BY seq DESC LIMIT $" + strconv.Itoa(len(args)+1)
	args = append(args, limit+1)
	return queryMessages(ctx, msgColumns, where, args...)
}

// 【AG-63】按 seq 正向增量分页读取会话消息:seq > afterSeq 升序,多取 1 条用于判断 hasMore。
//
// 【执行流程】调用 queryMessages 执行 WHERE conversation_id=$1 AND seq>$2 ORDER BY seq ASC
// LIMIT $3(limit 传入时加 1,多查的那条只给调用方判 hasMore);返回包含已删除/非文本消息,
// 由调用方过滤以保持 seq 覆盖完整。与 Messages(见 chat.go 原有说明)一样保留 conversation_id
// 等值条件以命中分区裁剪,供 agent-server 从摘要水位+1 连续追平而不是只拉最近一页。
//
// 【潜在问题/优化方向】limit 只由调用方控制,直接调本方法传极大值会一次拉取整段历史;
// HTTP 入口已限制 1~200,仓库层未兜底,后续若有新调用方需自行约束上限。
func (chatRepo) MessagesAfter(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error) {
	return queryMessages(ctx, msgColumns,
		"WHERE conversation_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3",
		convID, afterSeq, limit+1)
}

// MessagesSince 增量同步:seq 大于游标、未删除、升序、限流。
//
// 契约只依赖 seq 单调,不依赖连续:Redis 发号在崩溃/键丢失/幂等命中时会产生空洞,
// 这里必须容忍。不要在此加 gap 检测(既无消费方,也会把"跳号无害"的结论偷偷推翻)。
//
// 分区前提:conversation_id 是分区键,WHERE 里必须保留等值条件;
// ORDER BY seq ASC 沿 (conversation_id, seq) 索引读,不会产生跨分区排序。
func (chatRepo) MessagesSince(ctx context.Context, convID string, sinceSeq int64, limit int) ([]Message, error) {
	return queryMessages(ctx, msgColumns,
		"WHERE conversation_id = $1 AND seq > $2 AND is_deleted = false ORDER BY seq ASC LIMIT $3",
		convID, sinceSeq, limit)
}

// LastMessages 每个会话最后一条(会话列表摘要)。
//
// 已知性能点:实测 p50 约 52ms,是 /sync 的 10 倍。成本不是"扫全表",而是:
//  1. DISTINCT ON 对每个会话各做一次索引查找(与会话数线性相关);
//  2. ANY($1) 的多分区 Append/归并,裁剪能力弱于单值常量。
//
// 分区说明:数组里的会话可能散落在多个分区,这是设计上的跨分区查询——
// 规划器无法像单值常量那样精确裁剪,只能对多个分区做 Append/合并;成本随会话数增长,
// 不是缺索引。优化方向见下方"待优化"。
//
// 待优化(按成本排序):unnest + LATERAL 逐会话点查(零表结构改动)→ 会话最后一条
// 反范式表 conversation_last / Redis 缓存(需处理删除、编辑消息时的一致性)。
func (chatRepo) LastMessages(ctx context.Context, convIDs []string) ([]Message, error) {
	return queryMessages(ctx, "SELECT DISTINCT ON (conversation_id) "+msgCols+" ",
		"WHERE conversation_id = ANY($1::text[]) ORDER BY conversation_id, timestamp DESC", convIDs)
}

const msgColumns = `SELECT id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
			mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at `

const msgCols = `id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
			mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at`

func queryMessages(ctx context.Context, selectSQL, where string, args ...any) ([]Message, error) {
	rows, err := db.RO().Query(ctx, selectSQL+"FROM messages "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Message{}
	for rows.Next() {
		var m Message
		if err := rows.Scan(&m.ID, &m.ConversationID, &m.SenderID, &m.Seq, &m.ClientMsgID, &m.Content,
			&m.Type, &m.Status, &m.Mentions, &m.IsEdited, &m.IsDeleted, &m.Extra, &m.FileInfo,
			&m.EditHistory, &m.Timestamp.Time, &m.CreatedAt.Time, &m.UpdatedAt.Time); err != nil {
			return nil, err
		}
		list = append(list, m)
	}
	return list, rows.Err()
}

func (chatRepo) TouchConversation(ctx context.Context, convID string) error {
	return Exec(ctx, `
		INSERT INTO conversations (id, conv_type, updated_at) VALUES ($1, 'single', now())
		ON CONFLICT (id) DO UPDATE SET updated_at = now()`, convID)
}

func (chatRepo) AddUserConversation(ctx context.Context, userID, convID string) error {
	return Exec(ctx, `
		INSERT INTO user_conversations (user_id, conversation_id) VALUES ($1, $2)
		ON CONFLICT (user_id, conversation_id) DO NOTHING`, userID, convID)
}
