package service

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/our-chat/biz/internal/db"
)

// read.go:已读/同步位点(语义对齐 server/src/services/read.ts)。

// IsConversationMember 成员校验(防越权,read.ts:4-13)。
func IsConversationMember(ctx context.Context, userID int64, convID string) (bool, error) {
	var one int64
	err := db.RO().QueryRow(ctx, `
		SELECT id FROM user_conversations WHERE user_id = $1 AND conversation_id = $2`,
		userID, convID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// MemberConversationIDs 返回 userID 实际属于、且出现在 convIDs 里的会话 ID 集合。
// 用于列表类读接口的授权过滤:一次 user_conversations 交集查询,避免逐会话打点。
func MemberConversationIDs(ctx context.Context, userID int64, convIDs []string) ([]string, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT conversation_id FROM user_conversations
		WHERE user_id = $1 AND conversation_id = ANY($2::text[])`, userID, convIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// singleChatMembership 单聊成员判定(零 DB 查询)。
//   - single=false:不是"严格形如 single_a_b"的单聊(群聊或畸形 ID),调用方必须走成员表兜底;
//   - single=true:member 为最终判定(a、b 两方之一即成员)。
//
// 为什么必须严格判形如 single_a_b:DeriveParticipants 对群聊/畸形 ID 会回落成 [senderID],
// 若只看"当前用户是否在结果里"会把群聊与畸形 ID 误判为有权(问题 08 §5.1 的边界)。
//
// 注意 len(parts)!=3 的先后顺序是安全前提:DeriveParticipants 对 single_1_2_extra 这类
// 多段 ID 会取 parts[1:3] 返回长度 2,若不先拦掉"段数 != 3",多段 ID 会被误判为合法单聊。
// 因此必须先判形态、再调 DeriveParticipants,顺序不能简化。
func singleChatMembership(convID string, userID int64) (single, member bool) {
	if !strings.HasPrefix(convID, "single_") || len(strings.Split(convID, "_")) != 3 {
		return false, false
	}
	parts := DeriveParticipants(convID, userID)
	if len(parts) != 2 {
		return false, false
	}
	for _, p := range parts {
		if p == userID {
			return true, true
		}
	}
	return true, false
}

// AuthorizeConversationMember 读接口成员授权:单聊零 DB,群聊/未知形态走 user_conversations。
func AuthorizeConversationMember(ctx context.Context, userID int64, convID string) (bool, error) {
	if single, member := singleChatMembership(convID, userID); single {
		return member, nil
	}
	return IsConversationMember(ctx, userID, convID)
}

// AdvanceLastRead 已读单调推进:仅当上报位点更大时前移(WHERE lastReadSeq < upto,read.ts:17-27)。
func AdvanceLastRead(ctx context.Context, userID int64, convID string, uptoSeq int64) (bool, error) {
	tag, err := db.PG().Exec(ctx, `
		UPDATE user_conversations SET last_read_seq = $3
		WHERE user_id = $1 AND conversation_id = $2 AND last_read_seq < $3`,
		userID, convID, uptoSeq)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// MentionRow @提醒查询行(read.ts:31-40)。
type MentionRow struct {
	ConversationID string `json:"conversationId"`
	MentionSeq     int64  `json:"mentionSeq"`
	LastReadSeq    int64  `json:"lastReadSeq"`
}

// ListMentions 列出「有未读 @」的会话(mentionSeq > lastReadSeq,read.ts:31-40)。
func ListMentions(ctx context.Context, userID int64) ([]MentionRow, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT conversation_id, mention_seq, last_read_seq
		FROM user_conversations
		WHERE user_id = $1 AND mention_seq > last_read_seq
		ORDER BY mention_seq DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []MentionRow
	for rows.Next() {
		var r MentionRow
		if err := rows.Scan(&r.ConversationID, &r.MentionSeq, &r.LastReadSeq); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// CountReadMembers 群已读聚合(read.ts:44-53):已读到 seq 的成员数与总成员数。
func CountReadMembers(ctx context.Context, convID string, seq int64) (readCount, total int, err error) {
	err = db.RO().QueryRow(ctx, `
		SELECT
			(SELECT COUNT(*) FROM user_conversations WHERE conversation_id = $1 AND last_read_seq >= $2),
			(SELECT COUNT(*) FROM user_conversations WHERE conversation_id = $1)`,
		convID, seq).Scan(&readCount, &total)
	return readCount, total, err
}

// RecordDeviceSync per-device 同步位点(read.ts:57-71):ON CONFLICT GREATEST 单调推进。
func RecordDeviceSync(ctx context.Context, userID int64, deviceID, convID string, syncedSeq int64) error {
	_, err := db.PG().Exec(ctx, `
		INSERT INTO device_sync_state (user_id, device_id, conversation_id, last_synced_seq, last_heartbeat)
		VALUES ($1, $2, $3, $4, now())
		ON CONFLICT (user_id, device_id, conversation_id)
		DO UPDATE SET
			last_synced_seq = GREATEST(device_sync_state.last_synced_seq, EXCLUDED.last_synced_seq),
			last_heartbeat = now()`,
		userID, deviceID, convID, syncedSeq)
	return err
}
