package service

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestProxyAgentEvalForwardsRequestAndResponse(t *testing.T) {
	var gotMethod, gotPath, gotQuery, gotToken, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotToken = r.Header.Get("X-Agent-Token")
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"success":true,"data":{"id":3}}`))
	}))
	defer srv.Close()
	SetAgentServer(srv.URL, "shared-token")
	defer SetAgentServer("", "")

	status, body, err := ProxyAgentEval(
		context.Background(), http.MethodPost, "/runs", "limit=5", []byte(`{"datasetId":1}`),
	)
	require.NoError(t, err)
	assert.Equal(t, http.StatusCreated, status)
	assert.JSONEq(t, `{"success":true,"data":{"id":3}}`, string(body))
	assert.Equal(t, http.MethodPost, gotMethod)
	assert.Equal(t, "/api/internal/agent-eval/runs", gotPath)
	assert.Equal(t, "limit=5", gotQuery)
	assert.Equal(t, "shared-token", gotToken)
	assert.Equal(t, `{"datasetId":1}`, gotBody)
}

func TestProxyAgentEvalUnavailableWhenNotConfigured(t *testing.T) {
	SetAgentServer("", "")
	status, body, err := ProxyAgentEval(context.Background(), http.MethodGet, "/datasets", "", nil)
	assert.ErrorIs(t, err, ErrAgentEvalUnavailable)
	assert.Equal(t, 0, status)
	assert.Nil(t, body)
}
