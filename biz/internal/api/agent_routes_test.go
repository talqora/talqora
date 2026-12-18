package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"

	"github.com/our-chat/biz/internal/config"
)

func newAgentTestRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	mountAgentRoutes(r, &config.Config{
		Agent: config.AgentServerConfig{URL: "http://agent.local", Token: "test-token"},
	})
	return r
}

func TestAgentEventsEndpoint(t *testing.T) {
	r := newAgentTestRouter()

	cases := []struct {
		name     string
		token    string
		body     string
		wantCode int
	}{
		{"缺令牌", "", `{"type":"group_mention"}`, http.StatusUnauthorized},
		{"错令牌", "bad", `{"type":"group_mention"}`, http.StatusUnauthorized},
		{"非法 JSON", "test-token", `{`, http.StatusBadRequest},
		{"旧事件 user_mentioned", "test-token", `{"type":"user_mentioned"}`, http.StatusBadRequest},
		{"旧事件 message_created", "test-token", `{"type":"message_created"}`, http.StatusBadRequest},
		{"缺失 type", "test-token", `{}`, http.StatusBadRequest},
		{"缺 serverMsgId", "test-token",
			`{"type":"group_mention","conversationId":"group_1","botUserIds":[9]}`, http.StatusBadRequest},
		{"缺 conversationId", "test-token",
			`{"type":"group_mention","serverMsgId":1,"botUserIds":[9]}`, http.StatusBadRequest},
		{"空 botUserIds", "test-token",
			`{"type":"group_mention","serverMsgId":1,"conversationId":"group_1","botUserIds":[]}`, http.StatusBadRequest},
		{"group_mention 合法", "test-token",
			`{"type":"group_mention","serverMsgId":1,"conversationId":"group_1","seq":1,"senderId":2,"groupId":1,"botUserIds":[9],"content":"hi","msgType":"text","timestamp":1}`,
			http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/internal/agent/events", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.token != "" {
				req.Header.Set("X-Agent-Token", tc.token)
			}
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			assert.Equal(t, tc.wantCode, w.Code)
			if tc.wantCode == http.StatusOK {
				assert.Contains(t, w.Body.String(), `"success":true`)
			}
		})
	}
}

func TestAgentMessagesRequiresBotUserID(t *testing.T) {
	r := newAgentTestRouter()
	req := httptest.NewRequest(http.MethodGet, "/api/internal/agent/messages?conversationId=group_1", nil)
	req.Header.Set("X-Agent-Token", "test-token")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	assert.Equal(t, http.StatusBadRequest, w.Code)
	assert.Contains(t, w.Body.String(), "botUserId")
}

func TestAgentMessagesAfterSeqValidation(t *testing.T) {
	r := newAgentTestRouter()
	req := httptest.NewRequest(http.MethodGet,
		"/api/internal/agent/messages?conversationId=group_1&botUserId=9&afterSeq=-1", nil)
	req.Header.Set("X-Agent-Token", "test-token")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	assert.Equal(t, http.StatusBadRequest, w.Code)
	assert.Contains(t, w.Body.String(), "afterSeq")

	req2 := httptest.NewRequest(http.MethodGet,
		"/api/internal/agent/messages?conversationId=group_1&botUserId=9&beforeSeq=10&afterSeq=3", nil)
	req2.Header.Set("X-Agent-Token", "test-token")
	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, req2)
	assert.Equal(t, http.StatusBadRequest, w2.Code)
	assert.Contains(t, w2.Body.String(), "不能同时使用")
}

func TestAgentBotGroupsValidation(t *testing.T) {
	r := newAgentTestRouter()
	req := httptest.NewRequest(http.MethodGet, "/api/internal/agent/groups", nil)
	req.Header.Set("X-Agent-Token", "test-token")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	assert.Equal(t, http.StatusBadRequest, w.Code)
	assert.Contains(t, w.Body.String(), "botUserId")
}

func TestAgentSendMessageValidation(t *testing.T) {
	r := newAgentTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/api/internal/agent/send-message",
		strings.NewReader(`{"botUserId":1,"conversationId":"single_1_2","clientMsgId":"c1","content":"hi"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Agent-Token", "test-token")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	// bot 只能发群会话:单聊直接 403,不再有 10302 单聊分支。
	assert.Equal(t, http.StatusForbidden, w.Code)
}
