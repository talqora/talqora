package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// agent_test.go:事件派发器与 Agent 身份校验纯逻辑单测。
// DB 相关(bot 名单/发送者类型)通过可注入 stub 覆盖,不依赖真实 PG。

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

// resetAgentState 恢复派发器全局状态,避免用例互相污染。
func resetAgentState() {
	SetAgentServer("", "")
	SetAgentEventSender(nil)
	agentBotsFinder = dbFindBotsAmong
	agentSenderIsBot = dbSenderIsBot
	agentPushBackoffBase = time.Second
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
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids } // 全部视为 bot

	msg := &Message{
		ID: 42, ConversationID: "group_7", Seq: 3, SenderID: 2,
		Content: "你好 @小助手", Type: "text",
	}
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
	assert.Equal(t, int64(3), ev.Seq)
	assert.Equal(t, "你好 @小助手", ev.Content)
	assert.Equal(t, "text", ev.MsgType)
	assert.NotZero(t, ev.Timestamp)
}

func TestDispatchAgentEvents_ContentTruncated(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	long := strings.Repeat("测", 2500)
	msg := &Message{ID: 43, ConversationID: "group_7", Seq: 4, SenderID: 2, Content: long, Type: "text"}
	DispatchAgentEvents(context.Background(), msg, []int64{9}, []int64{2, 9})

	events := drainQueue()
	require.Len(t, events, 1)
	assert.Equal(t, agentEventMaxContentChars, len([]rune(events[0].Content)))
	assert.True(t, events[0].Truncated, "超长事件应标记 truncated")
	assert.Equal(t, 2500, events[0].OriginalLength, "应携带原文 rune 总长")
}

func TestDispatchAgentEvents_ContentNotTruncated(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	msg := &Message{ID: 431, ConversationID: "group_7", Seq: 41, SenderID: 2, Content: "短消息", Type: "text"}
	DispatchAgentEvents(context.Background(), msg, []int64{9}, []int64{2, 9})

	events := drainQueue()
	require.Len(t, events, 1)
	assert.False(t, events[0].Truncated)
	assert.Equal(t, 3, events[0].OriginalLength)
}

func TestDispatchAgentEvents_BotSenderNoDispatch(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return true } // 发送者是 bot
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	msg := &Message{ID: 44, ConversationID: "group_7", Seq: 5, SenderID: 9, Content: "@小助手", Type: "text"}
	DispatchAgentEvents(context.Background(), msg, []int64{10}, []int64{9, 10})

	require.Empty(t, drainQueue())
}

func TestDispatchAgentEvents_NormalMessageNoEvent(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	msg := &Message{ID: 45, ConversationID: "group_7", Seq: 6, SenderID: 2, Content: "普通消息", Type: "text"}
	DispatchAgentEvents(context.Background(), msg, nil, []int64{2, 9})

	require.Empty(t, drainQueue())
}

func TestDispatchAgentEvents_MentionRealUserOnlyNoEvent(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, _ []int64) []int64 { return nil } // 没有 bot

	msg := &Message{ID: 46, ConversationID: "group_7", Seq: 7, SenderID: 2, Content: "hi", Type: "text"}
	DispatchAgentEvents(context.Background(), msg, []int64{5}, []int64{2, 5})

	require.Empty(t, drainQueue())
}

func TestDispatchAgentEvents_NonGroupNoEvent(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	agentSenderIsBot = func(_ context.Context, _ int64) bool { return false }
	agentBotsFinder = func(_ context.Context, ids []int64) []int64 { return ids }

	msg := &Message{ID: 47, ConversationID: "single_2_9", Seq: 1, SenderID: 2, Content: "@bot", Type: "text"}
	DispatchAgentEvents(context.Background(), msg, []int64{9}, []int64{2, 9})

	require.Empty(t, drainQueue())
}

func TestEnqueueAgentEvent_DropsWhenFull(t *testing.T) {
	resetAgentState()
	for i := 0; i < agentEventQueueSize; i++ {
		agentEventQueue <- &AgentEvent{Type: "group_mention", ServerMsgID: int64(i)}
	}
	enqueueAgentEvent(&AgentEvent{Type: "group_mention", ServerMsgID: 99999})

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

func TestAgentUsername(t *testing.T) {
	u, err := agentUsername(123)
	require.NoError(t, err)
	assert.Equal(t, "agent_user_123", u)

	_, err = agentUsername(0)
	assert.ErrorIs(t, err, ErrInvalidAgentInput)
	_, err = agentUsername(-1)
	assert.ErrorIs(t, err, ErrInvalidAgentInput)
}

func TestNormalizeAgentName(t *testing.T) {
	name, err := normalizeAgentName("  小助手  ")
	require.NoError(t, err)
	assert.Equal(t, "小助手", name)

	_, err = normalizeAgentName("   ")
	assert.ErrorIs(t, err, ErrInvalidAgentInput)

	_, err = normalizeAgentName(strings.Repeat("a", agentNameMaxRunes+1))
	assert.ErrorIs(t, err, ErrInvalidAgentInput)

	name, err = normalizeAgentName(strings.Repeat("数", agentNameMaxRunes))
	require.NoError(t, err)
	assert.Equal(t, agentNameMaxRunes, len([]rune(name)))
}

func TestNormalizeAgentAvatar(t *testing.T) {
	av, err := normalizeAgentAvatar(nil)
	require.NoError(t, err)
	assert.Nil(t, av)

	empty := "   "
	av, err = normalizeAgentAvatar(&empty)
	require.NoError(t, err)
	assert.Nil(t, av)

	ok := " https://example.com/a.png "
	av, err = normalizeAgentAvatar(&ok)
	require.NoError(t, err)
	require.NotNil(t, av)
	assert.Equal(t, "https://example.com/a.png", *av)

	tooLong := strings.Repeat("x", agentAvatarMaxLen+1)
	_, err = normalizeAgentAvatar(&tooLong)
	assert.ErrorIs(t, err, ErrInvalidAgentInput)
}

func TestGroupAgentItemJSONIncludesOwnerUserID(t *testing.T) {
	raw, err := json.Marshal(GroupAgentItem{
		AgentID: 1, BotUserID: 8801, Name: "小助手", OwnerUserID: 700, OwnerName: "owner",
	})
	require.NoError(t, err)
	assert.JSONEq(t,
		`{"agentId":1,"botUserId":8801,"name":"小助手","avatar":null,"ownerUserId":700,"ownerName":"owner"}`,
		string(raw))
}

func TestCanRemoveAgent(t *testing.T) {
	assert.True(t, canRemoveAgent(100, 100, 200), "群主可移除任意 Agent")
	assert.True(t, canRemoveAgent(200, 100, 200), "Agent 所有者可移除自己的 Agent")
	assert.False(t, canRemoveAgent(300, 100, 200), "其他人无权限")
}

// discardLogger 测试用静默 logger(worker 重试路径的 Warn 不打到输出)。
func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}
