package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
)

// agent.go:biz → agent-server 事件派发器。
//
// 设计要点(设计 05 §5.4):
//   - 唯一事件 group_mention:消息为群会话、发送者不是 bot、且结构化 mentions
//     命中 type='bot' 用户时才派发;普通消息/仅 @ 真人/仅正文写名字均不产生事件;
//   - 发送者 type='bot' 直接不派发(防 Agent 互触发死循环);
//   - 事件是「叫醒信号」:webhook 至少一次投递,幂等由 agent-server 按
//     (serverMsgId, type) 做;入队同步非阻塞,HTTP 推送在后台 worker 重试,
//     队列满直接丢弃。

// agentEventMaxContentChars 事件携带原文上限(多字节安全截断)。
const agentEventMaxContentChars = 2000

// agentEventHeadChars/agentEventTailChars 超长消息保留头尾的字符数:
// 原实现只保留前 2000 runes 会把末尾问题/关键指令丢掉;这里改为头 1200 + 固定省略标记 + 尾 800。
const (
	agentEventHeadChars = 1200
	agentEventTailChars = 800
	agentEventEllipsis  = "\n…（中间截断）…\n"
)

// truncateRunes 按 rune 截断(多字节安全),超长仅截断不报错。
func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

// truncateRunesHeadTail 超长时保留头部 1200 + 省略标记 + 尾部 800 rune(多字节安全)。
// 事件载荷只是叫醒信号与检索 query 兜底;responder 仍优先从 biz DB 按 serverMsgId 取完整正文。
func truncateRunesHeadTail(s string, max int) string {
	if max <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	marker := []rune(agentEventEllipsis)
	available := max - len(marker)
	if available <= 0 {
		return string(r[:max])
	}
	headLen := agentEventHeadChars
	if headLen > available {
		headLen = available
	}
	tailLen := agentEventTailChars
	if headLen+tailLen > available {
		tailLen = available - headLen
	}
	if headLen < 0 {
		headLen = 0
	}
	if tailLen < 0 {
		tailLen = 0
	}
	return string(r[:headLen]) + agentEventEllipsis + string(r[len(r)-tailLen:])
}

// AgentEvent 推送给 agent-server 的事件载荷(JSON 契约,agent-server 按此解析)。
type AgentEvent struct {
	Type string `json:"type"` // 仅 group_mention

	ServerMsgID    int64  `json:"serverMsgId"`    // 幂等键之一(另加 type)
	ConversationID string `json:"conversationId"` // 事件发生的群会话
	Seq            int64  `json:"seq"`            // 消息在会话内的序号
	SenderID       int64  `json:"senderId"`       // 触发消息的发送者(真人)

	GroupID    int64   `json:"groupId,omitempty"`    // 所属群
	BotUserIDs []int64 `json:"botUserIds,omitempty"` // 被 @ 的 bot 用户

	Content        string `json:"content,omitempty"`        // 触发消息原文(截断 2000)
	MsgType        string `json:"msgType,omitempty"`        // 触发消息类型
	Truncated      bool   `json:"truncated,omitempty"`      // 事件壳正文是否发生中间截断
	OriginalLength int    `json:"originalLength,omitempty"` // 原文 rune 总长(便于降级透明提示)
	Timestamp      int64  `json:"timestamp"`                // unix 秒
}

// ---- 进程级配置与发送器注入(可单测) ----

var (
	agentServerURL   string
	agentServerToken string
	agentSenderMu    sync.RWMutex
	agentEventSender AgentEventSender
)

// AgentEventSender 事件发送函数签名(注入用;nil 时用 httpSendAgentEvent)。
type AgentEventSender func(ctx context.Context, ev *AgentEvent) error

// SetAgentServer 装配 agent-server 地址与共享令牌(启动时调用,URL 为空则整体关闭)。
func SetAgentServer(url, token string) {
	agentSenderMu.Lock()
	defer agentSenderMu.Unlock()
	agentServerURL = url
	agentServerToken = token
}

// SetAgentEventSender 注入自定义发送器(单测用)。
func SetAgentEventSender(fn AgentEventSender) {
	agentSenderMu.Lock()
	defer agentSenderMu.Unlock()
	agentEventSender = fn
}

func agentConfig() (url, token string) {
	agentSenderMu.RLock()
	defer agentSenderMu.RUnlock()
	return agentServerURL, agentServerToken
}

// ---- 事件判定与入队 ----

// 【AG-01】消息落库成功且非幂等(重复消息不重复处理)命中后,判定是否要通知 agent-server 并生成 group_mention 事件入队。
//
// 【执行流程】在 handleUplink(用户上行)和 PersistAndBroadcastMessage(机器发消息)两处调用点进入;
// 没配置 agent-server 地址、没有 mentioned(ParseMentionIDs 过滤后的被 @ 会话成员 id)或不是群会话直接返回;
// 发送者是 bot 也直接返回(防 Agent 互触发死循环);再用 findBotsAmong(见 AG-03)筛出被 @ 的 bot,
// 筛到才调 enqueueAgentEvent(见 AG-04)入队。入队前用 truncateRunesHeadTail 保留头尾并记录 truncated/originalLength,
// 供消费端判断是否降级提示;推送全异步,本函数永不返回错误,participants 已不参与判定。
func DispatchAgentEvents(ctx context.Context, msg *Message, mentioned, participants []int64) {
	url, _ := agentConfig()
	if url == "" {
		return // 未配置 agent-server:整体关闭
	}
	if msg == nil || len(mentioned) == 0 {
		return
	}
	// 只在群会话触发
	gid, ok := ParseGroupConvID(msg.ConversationID)
	if !ok {
		return
	}
	// bot 发出的消息不派发(防 Agent 互触发死循环)
	if agentSenderIsBot(ctx, msg.SenderID) {
		return
	}
	bots := findBotsAmong(ctx, mentioned)
	if len(bots) == 0 {
		return // 仅 @ 真人:不产生任何 Agent 行为
	}
	originalLen := len([]rune(msg.Content))
	enqueueAgentEvent(&AgentEvent{
		Type:           "group_mention",
		ServerMsgID:    msg.ID,
		ConversationID: msg.ConversationID,
		Seq:            msg.Seq,
		SenderID:       msg.SenderID,
		GroupID:        gid,
		BotUserIDs:     bots,
		Content:        truncateRunesHeadTail(msg.Content, agentEventMaxContentChars),
		MsgType:        msg.Type,
		Truncated:      originalLen > agentEventMaxContentChars,
		OriginalLength: originalLen,
		Timestamp:      time.Now().Unix(),
	})
}

// 可注入的 DB 查询(单测覆盖)。
var (
	agentBotsFinder  = dbFindBotsAmong
	agentSenderIsBot = dbSenderIsBot
)

// findBotsAmong 返回 ids 中 type='bot' 的用户。mention 是低频路径,直查 DB 不缓存。
func findBotsAmong(ctx context.Context, ids []int64) []int64 {
	return agentBotsFinder(ctx, ids)
}

// 【AG-03】从被 @ 的用户 id 列表里筛出仍然存活的 bot 用户。
//
// 【执行流程】直接查只读副本 users 表,条件是 id 在传入数组里、type='bot' 且 status 不等于 'deleted'
// (已注销 bot 不再触发 Agent 应答);查询失败只记告警日志并返回空列表,因为 @ 是低频路径就不做缓存。
func dbFindBotsAmong(ctx context.Context, ids []int64) []int64 {
	rows, err := db.RO().Query(ctx,
		"SELECT id FROM users WHERE id = ANY($1::bigint[]) AND type = 'bot' AND status <> 'deleted'", ids)
	if err != nil {
		slog.WarnContext(ctx, "查询 bot 名单失败,跳过 group_mention 派发", "err", err)
		return nil
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil
		}
		out = append(out, id)
	}
	return out
}

// 【AG-02】判断消息发送者是不是 bot 用户。
//
// 【执行流程】从只读副本查 users 表判断 type 是否等于 'bot';查不到该用户按真人(false)处理;
// 查询本身报错时保守返回 true(当作 bot 不派发),避免 bot 之间形成触发环路。
func dbSenderIsBot(ctx context.Context, userID int64) bool {
	var isBot bool
	err := db.RO().QueryRow(ctx,
		"SELECT type = 'bot' FROM users WHERE id = $1", userID).Scan(&isBot)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	if err != nil {
		slog.WarnContext(ctx, "查询发送者类型失败,跳过 group_mention 派发", "err", err)
		return true
	}
	return isBot
}

// ---- 异步推送队列 ----

const agentEventQueueSize = 4096

var agentEventQueue = make(chan *AgentEvent, agentEventQueueSize)

// 【AG-04】把事件非阻塞地放进内存事件队列。
//
// 【执行流程】用 select(Go 的多路选择语句)同时等"队列可写"和 default(立即执行)两个分支:
// 写进去就返回;走到 default 说明容量 4096 的 channel(缓冲队列,可在 goroutine 间传值)已满,
// 直接丢弃事件,累加丢弃计数并打告警日志 —— 事件只是叫醒信号,丢一两条不影响数据。
func enqueueAgentEvent(ev *AgentEvent) {
	select {
	case agentEventQueue <- ev:
	default:
		metrics.AgentEventsDroppedTotal.Inc()
		slog.Warn("agent 事件队列已满,丢弃事件", "type", ev.Type, "serverMsgId", ev.ServerMsgID)
	}
}

const (
	agentPushMaxAttempts = 3
	agentPushTimeout     = 5 * time.Second
)

// agentPushBackoffBase 重试退避基数(1s);单测缩短避免慢用例。
var agentPushBackoffBase = time.Second

// 【AG-05】启动后台 worker 从事件队列里消费事件。
//
// 【执行流程】workers 小于等于 0 时默认取 2;循环启动 workers 个 goroutine
// (Go 的轻量并发任务,用 go 关键字启动),每个都跑 agentEventWorker(见 AG-06);
// 传入的 ctx(带取消信号的上下文对象)一取消,worker 就退出。
func StartAgentEventPusher(ctx context.Context, workers int, logger *slog.Logger) {
	if workers <= 0 {
		workers = 2
	}
	for i := 0; i < workers; i++ {
		go agentEventWorker(ctx, logger)
	}
}

// 【AG-06】循环从事件队列取事件并调用推送函数。
//
// 【执行流程】用 select 等两个分支:ctx.Done() 触发(进程退出)就 return 结束 worker;
// 否则从 agentEventQueue 读一条事件交给 pushAgentEvent(见 AG-07)推送,推完继续下一轮。
func agentEventWorker(ctx context.Context, logger *slog.Logger) {
	for {
		select {
		case <-ctx.Done():
			return
		case ev := <-agentEventQueue:
			pushAgentEvent(ctx, ev, logger)
		}
	}
}

// 【AG-07】带超时和指数退避地把一条事件推给 agent-server。
//
// 【执行流程】先取注入的发送器(单测用),没注入就用 httpSendAgentEvent(见 AG-08);
// 最多尝试 3 次,每次用 context.WithTimeout 开一个 5 秒超时的子 ctx 调发送器;
// 失败后等 1s、2s(1<<(attempt-1) 秒)再重试,ctx 被取消则立刻结束;
// 3 次全失败只累加失败计数,不影响消息主链路。
func pushAgentEvent(ctx context.Context, ev *AgentEvent, logger *slog.Logger) {
	agentSenderMu.RLock()
	sender := agentEventSender
	agentSenderMu.RUnlock()
	if sender == nil {
		sender = httpSendAgentEvent
	}
	for attempt := 1; attempt <= agentPushMaxAttempts; attempt++ {
		dctx, cancel := context.WithTimeout(ctx, agentPushTimeout)
		err := sender(dctx, ev)
		cancel()
		if err == nil {
			metrics.AgentEventsDeliveredTotal.Inc()
			return
		}
		logger.Warn("agent 事件推送失败",
			"type", ev.Type, "serverMsgId", ev.ServerMsgID, "attempt", attempt, "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(1<<(attempt-1)) * agentPushBackoffBase):
		}
	}
	metrics.AgentEventsFailedTotal.Inc()
}

// 【AG-08】用 HTTP POST 把事件发给 agent-server 的 /api/internal/agent/events。
//
// 【执行流程】先把事件结构序列化成 JSON,构造带超时 ctx 的 POST 请求,
// 带上 Content-Type 和共享令牌请求头 X-Agent-Token,用默认 HTTP 客户端发送;
// 响应状态码不在 200~299 就返回错误(交给 AG-07 重试),正常则关闭响应体返回 nil。
func httpSendAgentEvent(ctx context.Context, ev *AgentEvent) error {
	url, token := agentConfig()
	body, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		url+"/api/internal/agent/events", bytes.NewReader(body))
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
