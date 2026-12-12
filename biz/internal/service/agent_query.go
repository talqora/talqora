package service

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/our-chat/biz/internal/db"
)

// agent_query.go:agent-server 内部端点的读查询(会话列表)——S3 聊天索引批量
// 建索引需要「用户有哪些会话」。与 bot 生命周期(agent_group.go)分开。

// AgentConversation agent-server 可见的会话摘要(单聊带对方资料,便于 chat_history
// 工具按人名定位)。
type AgentConversation struct {
	ConversationID string  `json:"conversationId"`
	ConvType       string  `json:"convType"` // single / group
	Title          *string `json:"title"`
	LastActivity   string  `json:"lastActivity"`
	PeerID         int64   `json:"peerId,omitempty"`   // 单聊对方 id(群聊为 0)
	PeerName       string  `json:"peerName,omitempty"` // 单聊对方昵称/用户名(群聊为空)
}

// ListAgentConversations 返回用户的会话列表(按活跃倒序,上限 500)。
// 单聊 peer 名批量回查 users,一次往返;群聊 title 直接取 conversations.title。
func ListAgentConversations(ctx context.Context, userID int64) ([]AgentConversation, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT uc.conversation_id, c.conv_type, c.title, uc.last_activity
		FROM user_conversations uc
		JOIN conversations c ON c.id = uc.conversation_id
		WHERE uc.user_id = $1
		ORDER BY uc.last_activity DESC
		LIMIT 500`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []AgentConversation
	var peers []int64
	for rows.Next() {
		var a AgentConversation
		var lastActivity time.Time
		if err := rows.Scan(&a.ConversationID, &a.ConvType, &a.Title, &lastActivity); err != nil {
			return nil, err
		}
		a.LastActivity = lastActivity.Format(time.RFC3339)
		if peerID, ok := singlePeer(a.ConversationID, userID); ok {
			a.PeerID = peerID
			peers = append(peers, peerID)
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(peers) > 0 {
		names := peerNames(ctx, peers)
		for i := range out {
			if out[i].PeerID > 0 {
				out[i].PeerName = names[out[i].PeerID]
			}
		}
	}
	return out, nil
}

// singlePeer 从 single_<a>_<b> 解析出「对方」id;非严格单聊返回 ok=false。
func singlePeer(convID string, userID int64) (int64, bool) {
	if !strings.HasPrefix(convID, "single_") {
		return 0, false
	}
	parts := strings.Split(convID, "_")
	if len(parts) != 3 {
		return 0, false
	}
	a, errA := strconv.ParseInt(parts[1], 10, 64)
	b, errB := strconv.ParseInt(parts[2], 10, 64)
	if errA != nil || errB != nil {
		return 0, false
	}
	if a == userID {
		return b, true
	}
	if b == userID {
		return a, true
	}
	return 0, false
}

// peerNames 批量取用户展示名(昵称优先)。
func peerNames(ctx context.Context, ids []int64) map[int64]string {
	rows, err := db.RO().Query(ctx,
		"SELECT id, username, COALESCE(nickname, '') FROM users WHERE id = ANY($1::bigint[])", ids)
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var username, nickname string
		if err := rows.Scan(&id, &username, &nickname); err != nil {
			return nil
		}
		if nickname != "" {
			out[id] = nickname
		} else {
			out[id] = username
		}
	}
	return out
}
