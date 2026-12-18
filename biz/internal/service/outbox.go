package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/our-chat/biz/internal/db"
)

// 全量群消息事件 outbox 发布器(入口索引见 api/agent_routes.go 的 AG 链路索引 AG-54..AG-60)。
//
// 消息落库同事务写 message_outbox(created);发布器轮询未发布行并 POST 到
// agent-server `/api/internal/agent/message-events`,成功后标记 published_at。
// 事件体不带大正文,只有定位信息(conversation/seq/msgId/op),正文由消费端通过 biz 内部接口读取。

type OutboxRow struct {
	ID             int64
	EventID        string
	ConversationID string
	Seq            int64
	ServerMsgID    int64
	Op             string
	Version        int
	OccurredAt     time.Time
}

// MessageEventPayload 推送给 agent-server 的事件载荷(JSON 契约)。
type MessageEventPayload struct {
	EventID        string `json:"eventId"`
	ConversationID string `json:"conversationId"`
	GroupID        int64  `json:"groupId,omitempty"`
	Seq            int64  `json:"seq"`
	ServerMsgID    int64  `json:"serverMsgId"`
	Op             string `json:"op"`
	Version        int    `json:"version"`
	OccurredAt     string `json:"occurredAt"`
}

// MessageEventSender 事件发送函数(单测可注入)。
type MessageEventSender func(ctx context.Context, ev *MessageEventPayload) error

var (
	outboxSenderMu sync.RWMutex
	outboxSender   MessageEventSender
)

// 【AG-60】把自定义事件发送器写进进程级变量,供单测替换真实 HTTP 发送。
//
// 【执行流程】拿写锁 outboxSenderMu(互斥锁,保证同一时刻只有一个 goroutine 改它),
// 把函数指针 fn 存进 outboxSender;defer 在函数返回时解锁,传 nil 表示恢复默认 HTTP 发送。
func SetMessageEventSender(fn MessageEventSender) {
	outboxSenderMu.Lock()
	defer outboxSenderMu.Unlock()
	outboxSender = fn
}

// 【AG-54】把一行 outbox 记录拼成推送给 agent-server 的 JSON 事件载荷。
//
// 【执行流程】先用 ParseGroupConvID 从 group_<id> 形式解析群 id(解析失败保持 0,靠 omitempty 省略),
// 再把 eventId/conversationId/seq/serverMsgId/op/version 原样填入,occurredAt 统一转 UTC
// 并按 RFC3339Nano 格式化;载荷不带消息正文,消费端按 conversationId/seq 回查。
func buildMessageEventPayload(row OutboxRow) *MessageEventPayload {
	var groupID int64
	if gid, ok := ParseGroupConvID(row.ConversationID); ok {
		groupID = gid
	}
	return &MessageEventPayload{
		EventID:        row.EventID,
		ConversationID: row.ConversationID,
		GroupID:        groupID,
		Seq:            row.Seq,
		ServerMsgID:    row.ServerMsgID,
		Op:             row.Op,
		Version:        row.Version,
		OccurredAt:     row.OccurredAt.UTC().Format(time.RFC3339Nano),
	}
}

// 【AG-55】用共享令牌把一条 outbox 事件 POST 到 agent-server 的 /message-events。
//
// 【执行流程】先取配置的 agent-server 地址和令牌(地址为空直接返回 nil 表示关闭),
// 把事件序列化成 JSON 并构造带外层 ctx(取消信号和超时对象)的 POST 请求,请求头带
// Content-Type 与 X-Agent-Token;发请求后 defer 关闭响应体,非 2xx 返回错误,2xx 返回 nil。
//
// 【潜在问题/优化方向】这里直接用 http.DefaultClient 且没有给单次请求加独立超时,
// 轮询传入的是长生命周期 ctx;agent-server 卡住会阻塞整个 outbox 循环,建议用 context.WithTimeout
// (如 5 秒)包住单次请求。
func httpSendMessageEvent(ctx context.Context, ev *MessageEventPayload) error {
	url, token := agentConfig()
	if url == "" {
		return nil
	}
	body, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		url+"/api/internal/agent/message-events", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Agent-Token", token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("agent-server 返回 %d", resp.StatusCode)
	}
	return nil
}

// 【AG-56】从 message_outbox 读取尚未发布的行,按 id 升序最多返回 limit 条。
//
// 【执行流程】limit 非正数时默认 100;用 db.PG() 查询 published_at IS NULL 的行,
// 按 id 升序 LIMIT,逐行 Scan 成 OutboxRow 切片;defer rows.Close() 释放游标,最后返回 rows.Err()。
//
// 【潜在问题/优化方向】查询没有 FOR UPDATE SKIP LOCKED 也没有租约,多副本 biz 会同时取到
// 同一批未发布行并重复发送;失败行一直留在最前面占满 LIMIT,单条永久失败会堵住后续事件。
// 建议加 SKIP LOCKED 领取与租约字段,并补重试次数和死信。
func fetchPendingOutbox(ctx context.Context, limit int) ([]OutboxRow, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := db.PG().Query(ctx, `
		SELECT id, event_id::text, conversation_id, seq, server_msg_id, op, version, occurred_at
		FROM message_outbox WHERE published_at IS NULL ORDER BY id ASC LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]OutboxRow, 0, limit)
	for rows.Next() {
		var r OutboxRow
		if err := rows.Scan(&r.ID, &r.EventID, &r.ConversationID, &r.Seq, &r.ServerMsgID,
			&r.Op, &r.Version, &r.OccurredAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// 【AG-57】把一批 outbox 行逐条发送给 agent-server,并把成功行的 published_at 设为当前时间。
//
// 【执行流程】sender 为空时先用读锁取出注入的发送器(没有就用 httpSendMessageEvent);
// 遍历 rows 调 sender 发送,失败只记 warn 并跳过该行(不阻塞后续,事件幂等由 event_id 保证),
// 成功则收集 id;最后用一条 UPDATE 把成功 id 批量标记 published_at。
//
// 【潜在问题/优化方向】读取 outboxSender 时锁的是 agentSenderMu 而不是 outboxSenderMu,
// 并发调 SetMessageEventSender 会产生数据竞争;标记 published_at 的 UPDATE 失败时,
// 已发送行下轮会重复发送(靠消费端幂等兜底),建议统一锁变量并改为按行 CAS 标记。
func dispatchOutboxRows(ctx context.Context, rows []OutboxRow, sender MessageEventSender) (int, error) {
	if sender == nil {
		agentSenderMu.RLock()
		sender = outboxSender
		agentSenderMu.RUnlock()
		if sender == nil {
			sender = httpSendMessageEvent
		}
	}
	published := make([]int64, 0, len(rows))
	for _, row := range rows {
		ev := buildMessageEventPayload(row)
		if err := sender(ctx, ev); err != nil {
			// 单条失败不阻塞后续;保留未发布状态下轮重投(事件幂等由 event_id 保证)
			slog.Warn("outbox 消息事件发送失败", "id", row.ID, "conv", row.ConversationID, "seq", row.Seq, "err", err)
			continue
		}
		published = append(published, row.ID)
	}
	if len(published) > 0 {
		if _, err := db.PG().Exec(ctx,
			"UPDATE message_outbox SET published_at = now() WHERE id = ANY($1::bigint[])", published); err != nil {
			return 0, err
		}
	}
	return len(published), nil
}

// 【AG-58】执行一轮 outbox 投递:配置了 agent-server 才拉取未发布事件并发送。
//
// 【执行流程】先读 agent-server 地址(URL 为空直接返回 0 不处理),调 fetchPendingOutbox
// 取最多 100 条未发布行;没有行返回 0,有行则交给 dispatchOutboxRows 发送并返回成功条数。
//
// 【潜在问题/优化方向】单轮固定 100 条且没有退避/重试上限,永久失败的事件会一直占着队头;
// 建议配合 AG-56 的领取/租约设计,并根据积压量动态调整批量。
func ProcessMessageOutboxOnce(ctx context.Context) (int, error) {
	url, _ := agentConfig()
	if url == "" {
		return 0, nil
	}
	rows, err := fetchPendingOutbox(ctx, 100)
	if err != nil {
		return 0, err
	}
	if len(rows) == 0 {
		return 0, nil
	}
	return dispatchOutboxRows(ctx, rows, nil)
}

// 【AG-59】启动后台 goroutine 定时执行 outbox 投递,直到 ctx 取消。
//
// 【执行流程】先检查 agent-server 地址(为空则不启动),interval 非正数时默认 2 秒;
// 新建 time.Ticker(定时器,按固定间隔往通道发信号)并 defer ticker.Stop(),在 for-select 里
// 等 ctx.Done() 或 ticker.C,每次 tick 调 ProcessMessageOutboxOnce,失败只打 warn 日志;
// ctx 取消时 return 退出 goroutine。
//
// 【潜在问题/优化方向】循环内没有并发保护,某次 ProcessMessageOutboxOnce 卡住超过 interval 时
// 下一次 tick 会被丢弃且不会补跑;配合 AG-55 的单请求超时后影响可控。
func StartMessageOutboxPusher(ctx context.Context, interval time.Duration, logger *slog.Logger) {
	url, _ := agentConfig()
	if url == "" {
		return
	}
	if interval <= 0 {
		interval = 2 * time.Second
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if _, err := ProcessMessageOutboxOnce(ctx); err != nil {
					logger.Warn("outbox 消息事件发布失败(下轮重试)", "err", err)
				}
			}
		}
	}()
}
