package service

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildMessageEventPayload(t *testing.T) {
	at := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	ev := buildMessageEventPayload(OutboxRow{
		ID: 1, EventID: "evt-1", ConversationID: "group_185", Seq: 7,
		ServerMsgID: 9001, Op: "created", Version: 1, OccurredAt: at,
	})
	assert.Equal(t, "evt-1", ev.EventID)
	assert.Equal(t, "group_185", ev.ConversationID)
	assert.Equal(t, int64(185), ev.GroupID)
	assert.Equal(t, int64(7), ev.Seq)
	assert.Equal(t, int64(9001), ev.ServerMsgID)
	assert.Equal(t, "created", ev.Op)
	assert.Equal(t, 1, ev.Version)
	raw, err := json.Marshal(ev)
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(raw, &m))
	assert.Equal(t, "evt-1", m["eventId"])
	assert.Equal(t, "group_185", m["conversationId"])
	assert.Equal(t, float64(185), m["groupId"])
	assert.Contains(t, m["occurredAt"], "2026-12-17")
	assert.NotContains(t, m, "content")
}

func TestOutboxDispatchSenderFailureKeepsRowUnpublished(t *testing.T) {
	resetAgentState()
	SetAgentServer("http://agent.local", "tok")
	var received []string
	sender := func(_ context.Context, ev *MessageEventPayload) error {
		received = append(received, ev.EventID)
		return assert.AnError
	}
	// 发送失败时不会执行 UPDATE(无需 DB);发送器仍能看到事件载荷
	_, err := dispatchOutboxRows(context.Background(), []OutboxRow{
		{ID: 1, EventID: "evt-fail", ConversationID: "group_1", Seq: 1, ServerMsgID: 10, Op: "created", Version: 1},
	}, sender)
	require.NoError(t, err)
	assert.Equal(t, []string{"evt-fail"}, received)
}
