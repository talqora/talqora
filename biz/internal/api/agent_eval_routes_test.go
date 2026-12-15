package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"

	"github.com/our-chat/biz/internal/service"
)

func newAgentEvalProxyTestRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/admin/agent-evals/datasets/:id/cases", handleAdminAgentEvalCases)
	r.GET("/api/admin/agent-evals/runs", handleAdminAgentEvalListRuns)
	r.POST("/api/admin/agent-evals/runs", handleAdminAgentEvalCreateRun)
	r.GET("/api/admin/agent-evals/runs/:id", handleAdminAgentEvalRunDetail)
	return r
}

func TestAgentEvalProxyHandlersPassThroughAndValidate(t *testing.T) {
	var lastPath, lastQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		lastQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"data":{"items":[]}}`))
	}))
	defer srv.Close()
	service.SetAgentServer(srv.URL, "tok")
	defer service.SetAgentServer("", "")

	r := newAgentEvalProxyTestRouter()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/admin/agent-evals/datasets/3/cases", nil))
	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "/api/internal/agent-eval/datasets/3/cases", lastPath)

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/admin/agent-evals/runs?limit=500", nil))
	assert.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "limit=100", lastQuery)

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/admin/agent-evals/runs",
		strings.NewReader(`{"datasetId":1,"targetType":"sandbox"}`)))
	assert.Equal(t, http.StatusOK, w.Code)

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/admin/agent-evals/runs",
		strings.NewReader(`not-json`)))
	assert.Equal(t, http.StatusBadRequest, w.Code)

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/admin/agent-evals/runs/abc", nil))
	assert.Equal(t, http.StatusBadRequest, w.Code)
}
