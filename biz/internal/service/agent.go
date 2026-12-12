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
	"github.com/our-chat/biz/internal/metrics"
)

// agent.go:Agent 深度融合 S1 底座——biz → agent-server 事件派发器。
//
// 设计要点(与《Agent 深度融合与主动智能体方案》§3.2/§4.1 对齐):
//   - 事件是「叫醒信号」:webhook 至少一次投递,幂等与去重由 agent-server 按
//     (serverMsgId, type) 做,本侧只管推送;
//   - 消息主链路零阻塞:判定(mentioned 场景一次 RO 查询 + 进程内开关缓存)
//     与入队是同步的,HTTP 推送全在后台 worker,队列满直接丢弃(巡检兜底);
//   - message_created 的开关判定走 30s TTL 的进程内缓存,避免每条消息一次 DB 查询
//     (message.go 热路径纪律);开关同步端点会显式失效该缓存。

// agentIndexMaxChars message_created 事件携带的原文上限(S3 聊天索引:只索引语义片段)。
const agentIndexMaxChars = 2000

// truncateRunes 按 rune 截断(多字节安全),超长仅截断不报错。
func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

// AgentEvent 推送给 agent-server 的事件载荷(JSON 契约,agent-server 按此解析)。
type AgentEvent struct {
	Type string `json:"type"` // group_mention / user_mentioned / message_created

	ServerMsgID    int64  `json:"serverMsgId"`    // 幂等键之一(另加 type)
	ConversationID string `json:"conversationId"` // 事件发生的会话
	Seq            int64  `json:"seq"`            // 消息在会话内的序号
	SenderID       int64  `json:"senderId"`       // 触发消息的发送者

	GroupID          int64   `json:"groupId,omitempty"`          // group_mention:所属群
	BotUserIDs       []int64 `json:"botUserIds,omitempty"`       // group_mention:被 @ 的 bot
	MentionedUserIDs []int64 `json:"mentionedUserIds,omitempty"` // user_mentioned:被 @ 且开启主动感知的用户
	IndexedUserIDs   []int64 `json:"indexedUserIds,omitempty"`   // message_created:参与者中开启聊天索引的用户

	// S3 聊天索引:message_created 事件携带消息原文(截断 agentIndexMaxChars),
	// agent-server 增量索引直接消费,免回拉(事件仍在共享令牌内网通道,攻击面不变)。
	Content string `json:"content,omitempty"`
	MsgType string `json:"msgType,omitempty"`

	Timestamp int64 `json:"timestamp"` // unix 秒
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

// ---- 开关缓存(message_created 判定,30s TTL) ----

// agentSwitches 单个用户的 agent 开关快照。
type agentSwitches struct {
	Proactive bool
	ChatIndex bool
}

var (
	agentSwitchesMu     sync.RWMutex
	agentSwitchesAt     time.Time
	agentSwitchesBy     map[int64]agentSwitches
	agentSwitchesLoaded bool // 区分「已加载(可能为空)」与「从未加载」(空表 != 未加载)
)

const agentSwitchesTTL = 30 * time.Second

// loadAgentSwitches 从薄表重载全部开关(user_agent_switches 行数 = 开关用户数,天然小表)。
func loadAgentSwitches(ctx context.Context) (map[int64]agentSwitches, error) {
	rows, err := db.RO().Query(ctx,
		"SELECT user_id, proactive_enabled, chat_index_enabled FROM user_agent_switches")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]agentSwitches{}
	for rows.Next() {
		var uid int64
		var s agentSwitches
		if err := rows.Scan(&uid, &s.Proactive, &s.ChatIndex); err != nil {
			return nil, err
		}
		out[uid] = s
	}
	return out, rows.Err()
}

// switchesSnapshot 返回开关快照(缓存过期则重载;重载失败沿用旧值,不阻塞消息链路)。
func switchesSnapshot(ctx context.Context) map[int64]agentSwitches {
	agentSwitchesMu.RLock()
	if agentSwitchesLoaded && time.Since(agentSwitchesAt) <= agentSwitchesTTL {
		out := agentSwitchesBy
		agentSwitchesMu.RUnlock()
		return out
	}
	agentSwitchesMu.RUnlock()

	m, err := loadAgentSwitches(ctx)
	if err != nil {
		slog.WarnContext(ctx, "agent 开关表加载失败,沿用旧快照", "err", err)
		agentSwitchesMu.RLock()
		defer agentSwitchesMu.RUnlock()
		return agentSwitchesBy
	}
	agentSwitchesMu.Lock()
	agentSwitchesBy = m
	agentSwitchesAt = time.Now()
	agentSwitchesLoaded = true
	agentSwitchesMu.Unlock()
	return m
}

// InvalidateAgentSwitches 开关同步后立即失效缓存(供设置端点调用)。
func InvalidateAgentSwitches() {
	agentSwitchesMu.Lock()
	agentSwitchesAt = time.Time{}
	agentSwitchesMu.Unlock()
}

// ---- 事件判定与入队 ----

// DispatchAgentEvents 消息落库成功且非幂等命中后调用(handleUplink 与
// PersistAndBroadcastMessage 两处调用点,覆盖用户上行与机器发消息两条链路)。
//
// mentioned 必须是 ParseMentionIDs 的产物(已确认是会话成员);participants 为
// 会话成员全集。判定只在有 mention 时触达 DB(bot 名单),message_created 走开关
// 缓存(空缓存 = 全关,零查询);推送全异步,本函数永不返回错误。
func DispatchAgentEvents(ctx context.Context, msg *Message, mentioned, participants []int64) {
	url, _ := agentConfig()
	if url == "" {
		return // 未配置 agent-server:整体关闭
	}
	if msg == nil {
		return
	}

	if len(mentioned) > 0 {
		bots := findBotsAmong(ctx, mentioned)
		if len(bots) > 0 {
			gid, _ := ParseGroupConvID(msg.ConversationID)
			enqueueAgentEvent(&AgentEvent{
				Type: "group_mention", ServerMsgID: msg.ID, ConversationID: msg.ConversationID,
				Seq: msg.Seq, SenderID: msg.SenderID, GroupID: gid, BotUserIDs: bots,
				Timestamp: time.Now().Unix(),
			})
		}
		if switched := proactiveUsersAmong(ctx, mentioned); len(switched) > 0 {
			enqueueAgentEvent(&AgentEvent{
				Type: "user_mentioned", ServerMsgID: msg.ID, ConversationID: msg.ConversationID,
				Seq: msg.Seq, SenderID: msg.SenderID, MentionedUserIDs: switched,
				// 携带原文:主动引擎决策需要知道「@ 我的人说了什么」,
				// 否则只能保守 remind(同 message_created 的截断约定)
				Content:   truncateRunes(msg.Content, agentIndexMaxChars),
				MsgType:   msg.Type,
				Timestamp: time.Now().Unix(),
			})
		}
	}

	if indexed := chatIndexUsersAmong(ctx, participants); len(indexed) > 0 {
		enqueueAgentEvent(&AgentEvent{
			Type: "message_created", ServerMsgID: msg.ID, ConversationID: msg.ConversationID,
			Seq: msg.Seq, SenderID: msg.SenderID, IndexedUserIDs: indexed,
			// 原文截断:索引只需语义片段,长文本/文件消息不整段携带(控制 webhook 体积)
			Content: truncateRunes(msg.Content, agentIndexMaxChars),
			MsgType: msg.Type,
			Timestamp: time.Now().Unix(),
		})
	}
}

// agentBotsFinder 可注入的 bot 名单查询(单测覆盖)。
var agentBotsFinder = dbFindBotsAmong

// findBotsAmong 返回 ids 中 type='bot' 的用户。mention 是低频路径,直查 DB 不缓存。
func findBotsAmong(ctx context.Context, ids []int64) []int64 {
	return agentBotsFinder(ctx, ids)
}

// dbFindBotsAmong 默认实现:直查 users 表。
func dbFindBotsAmong(ctx context.Context, ids []int64) []int64 {
	rows, err := db.RO().Query(ctx,
		"SELECT id FROM users WHERE id = ANY($1::bigint[]) AND type = 'bot'", ids)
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

// proactiveUsersAmong 返回 ids 中开启主动感知的用户(缓存判定)。
func proactiveUsersAmong(ctx context.Context, ids []int64) []int64 {
	sw := switchesSnapshot(ctx)
	var out []int64
	for _, id := range ids {
		if sw[id].Proactive {
			out = append(out, id)
		}
	}
	return out
}

// chatIndexUsersAmong 返回参与者中开启聊天索引的用户(缓存判定)。
func chatIndexUsersAmong(ctx context.Context, ids []int64) []int64 {
	sw := switchesSnapshot(ctx)
	var out []int64
	for _, id := range ids {
		if sw[id].ChatIndex {
			out = append(out, id)
		}
	}
	return out
}

// ---- 异步推送队列 ----

const agentEventQueueSize = 4096

var agentEventQueue = make(chan *AgentEvent, agentEventQueueSize)

// enqueueAgentEvent 非阻塞入队;队列满即丢弃(事件是叫醒信号,可丢,巡检兜底)。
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

// StartAgentEventPusher 启动后台推送 worker。ctx 取消即退出(进程退出前不再推送)。
func StartAgentEventPusher(ctx context.Context, workers int, logger *slog.Logger) {
	if workers <= 0 {
		workers = 2
	}
	for i := 0; i < workers; i++ {
		go agentEventWorker(ctx, logger)
	}
}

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

// pushAgentEvent 指数退避重试推送(1s/2s,超时 5s);失败仅记日志,不影响主链路。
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

// httpSendAgentEvent 默认发送器:POST {agent_server}/api/internal/agent/events。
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

// ---- bot 登记(biz → agent-server,开启/停用群助手时调用) ----

// botRegistration 群助手登记载荷(与 agent-server 的 /api/internal/agent/bots 契约)。
type botRegistration struct {
	Action      string `json:"action"` // upsert / remove
	BotUserID   int64  `json:"botUserId"`
	GroupID     int64  `json:"groupId"`
	OwnerUserID int64  `json:"ownerUserId"`
	Enabled     bool   `json:"enabled"`
}

// RegisterGroupBot 把群助手的启用/停用登记到 agent-server(best-effort:
// 失败仅记日志——事件仍会带 botUserIds 推送,agent-server 可按需回拉核对)。
func RegisterGroupBot(ctx context.Context, action string, botUserID, groupID, ownerUserID int64, enabled bool) error {
	url, token := agentConfig()
	if url == "" {
		return nil
	}
	payload, err := json.Marshal(botRegistration{
		Action: action, BotUserID: botUserID, GroupID: groupID,
		OwnerUserID: ownerUserID, Enabled: enabled,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		url+"/api/internal/agent/bots", bytes.NewReader(payload))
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
