package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// agent_test.go:事件派发器单测——判定逻辑、队列丢弃、重试语义。
// DB 相关(开关表/bot 名单)通过注入与进程内缓存桩覆盖,不依赖真实 PG。

// drainQueue 清空事件队列,返回队列中现有事件。
func drainQueue() []*AgentEvent {
	var out []*AgentEvent
	for {
		select {
		case ev := <-agentEventQueue:
			out = append(out, ev)
		default:
			return out
		}
	}
}

// seedSwitches 直接写入进程内开关缓存(跳过 TTL 与 DB)。
func seedSwitches(m map[int64]agentSwitches) {
	agentSwitchesMu.Lock()
	agentSwitchesBy = m
	agentSwitchesAt = time.Now()
	agentSwitchesLoaded = true
	agentSwitchesMu.Unlock()
}

// resetAgentState 恢复派发器全局状态,避免用例互相污染。
func resetAgentState() {
	SetAgentServer("", "")
	SetAgentEventSender(nil)
	agentBotsFinder = dbFindBotsAmong
	agentPushBackoffBase = time.Second
	seedSwitches(nil)
	drainQueue()
}

func TestDispatchAgentEvents_Disabled(t *testing.T) {
	resetAgentState()
	var mu sync.Mutex
	var sent []*AgentEvent
	SetAgentEventSender(func(_ context.Context, ev *AgentEvent) error {
		mu.Lock()
		sent = append(sent, ev)
		mu.Unlock()
		return nil
	})

	msg := &Message{ID: 1, ConversationID: "group_1", Seq: 1, SenderID: 2}
	DispatchAgentEvents(context.Background(), msg, []int64{9}, []int64{2, 9})

	// URL 为空:整体关闭,不发事件也不入队。
	require.Empty(t, drainQueue())
	require.Empty(t, sent)
}

func TestDispatchAgentEvents_GroupMention(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	seedSwitches(nil)
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids } // 全部视为 bot

	msg := &Message{ID: 42, ConversationID: "group_7", Seq: 3, SenderID: 2}
	DispatchAgentEvents(context.Background(), msg, []int64{9}, []int64{2, 9})

	events := drainQueue()
	require.Len(t, events, 1)
	ev := events[0]
	assert.Equal(t, "group_mention", ev.Type)
	assert.Equal(t, int64(42), ev.ServerMsgID)
	assert.Equal(t, "group_7", ev.ConversationID)
	assert.Equal(t, int64(7), ev.GroupID)
	assert.Equal(t, []int64{9}, ev.BotUserIDs)
	assert.Equal(t, int64(2), ev.SenderID)
}

func TestDispatchAgentEvents_UserMentioned(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	seedSwitches(map[int64]agentSwitches{5: {Proactive: true}})
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return nil }

	msg := &Message{ID: 43, ConversationID: "group_7", Seq: 4, SenderID: 2}
	// 被 @ 的 5 开启了主动感知,6 未开:事件只带 5。
	DispatchAgentEvents(context.Background(), msg, []int64{5, 6}, []int64{2, 5, 6})

	events := drainQueue()
	require.Len(t, events, 1)
	assert.Equal(t, "user_mentioned", events[0].Type)
	assert.Equal(t, []int64{5}, events[0].MentionedUserIDs)
}

func TestDispatchAgentEvents_MessageCreated(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	seedSwitches(map[int64]agentSwitches{5: {ChatIndex: true}, 6: {}})
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return nil }

	msg := &Message{ID: 44, ConversationID: "single_2_5", Seq: 9, SenderID: 2}
	DispatchAgentEvents(context.Background(), msg, nil, []int64{2, 5, 6})

	events := drainQueue()
	require.Len(t, events, 1)
	assert.Equal(t, "message_created", events[0].Type)
	assert.Equal(t, []int64{5}, events[0].IndexedUserIDs)
}

func TestDispatchAgentEvents_NoMentionNoIndex(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	seedSwitches(nil)
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	msg := &Message{ID: 45, ConversationID: "group_7", Seq: 5, SenderID: 2}
	DispatchAgentEvents(context.Background(), msg, nil, []int64{2, 5})

	require.Empty(t, drainQueue())
}

func TestEnqueueAgentEvent_DropsWhenFull(t *testing.T) {
	resetAgentState()
	for i := 0; i < agentEventQueueSize; i++ {
		agentEventQueue <- &AgentEvent{Type: "message_created", ServerMsgID: int64(i)}
	}
	enqueueAgentEvent(&AgentEvent{Type: "message_created", ServerMsgID: 99999})

	// 队列已满:事件被丢弃(不是阻塞),队列长度不变。
	require.Len(t, drainQueue(), agentEventQueueSize)
}

func TestPushAgentEvent_RetryThenSuccess(t *testing.T) {
	resetAgentState()
	agentPushBackoffBase = time.Millisecond

	var mu sync.Mutex
	calls := 0
	SetAgentEventSender(func(_ context.Context, ev *AgentEvent) error {
		mu.Lock()
		calls++
		mu.Unlock()
		if calls < 3 {
			return errors.New("boom")
		}
		return nil
	})

	pushAgentEvent(context.Background(), &AgentEvent{Type: "group_mention", ServerMsgID: 1}, discardLogger())

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, 3, calls)
}

func TestPushAgentEvent_ExhaustsRetries(t *testing.T) {
	resetAgentState()
	agentPushBackoffBase = time.Millisecond

	var mu sync.Mutex
	calls := 0
	SetAgentEventSender(func(_ context.Context, ev *AgentEvent) error {
		mu.Lock()
		calls++
		mu.Unlock()
		return errors.New("always down")
	})

	pushAgentEvent(context.Background(), &AgentEvent{Type: "group_mention", ServerMsgID: 2}, discardLogger())

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, agentPushMaxAttempts, calls)
}

func TestRegisterGroupBot_NoURL(t *testing.T) {
	resetAgentState()
	// URL 为空:登记直接跳过(best-effort 语义)。
	require.NoError(t, RegisterGroupBot(context.Background(), "upsert", 9, 1, 2, true))
}

// discardLogger 测试用静默 logger(worker 重试路径的 Warn 不打到输出)。
func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}
