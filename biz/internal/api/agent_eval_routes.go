// agent_eval_routes.go:管理后台「Agent 评测」页的代理接口(管理员会话鉴权后转发 agent-server).
//
// 全部路由挂在 /api/admin/agent-evals 下,复用 admin_routes.go 的 AuthenticateToken + requireAdmin;
// 本文件只做参数校验/请求体保护/错误映射,真正的数据集/运行/指标都在 agent-server.
package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/service"
)

const maxAgentEvalBodyBytes = 1 << 20

// 【AG-45】统一代理响应处理:把 agent-server 的状态码与 JSON 原样写回,并把传输/配置错误映射成 502/503.
//
// 【执行流程】调用 service.ProxyAgentEval 转发请求;若返回 ErrAgentEvalUnavailable 回 503,
// 其它传输错误回 502;成功拿到 agent-server 响应后,不论 2xx/4xx/5xx 都把原始 JSON 字节原样透传
// (前端 http 拦截器统一按 {success, message} 处理)。
func proxyAgentEval(
	c *gin.Context, method, path, query string, body []byte,
) {
	status, data, err := service.ProxyAgentEval(c.Request.Context(), method, path, query, body)
	if err != nil {
		if errors.Is(err, service.ErrAgentEvalUnavailable) {
			c.JSON(http.StatusServiceUnavailable, gin.H{
				"success": false,
				"message": "Agent 评测服务未配置(AGENT_SERVER_URL / AGENT_SERVER_TOKEN)",
			})
			return
		}
		c.JSON(http.StatusBadGateway, gin.H{
			"success": false,
			"message": "Agent 评测服务暂不可用",
		})
		return
	}
	c.Data(status, "application/json; charset=utf-8", data)
}

// 【AG-46】GET /api/admin/agent-evals/datasets:转发评测集列表(首次访问 agent-server 内置基准会幂等 seed).
//
// 【执行流程】只做无参 GET 代理,路径 /datasets。
func handleAdminAgentEvalDatasets(c *gin.Context) {
	proxyAgentEval(c, http.MethodGet, "/datasets", "", nil)
}

// 【AG-47】GET /api/admin/agent-evals/datasets/:id/cases:校验数据集 id 为正整数后转发用例列表.
//
// 【执行流程】解析 :id 失败或 <=0 回 400;合法则代理 GET /datasets/<id>/cases。
func handleAdminAgentEvalCases(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "评测集 id 非法"})
		return
	}
	proxyAgentEval(c, http.MethodGet, "/datasets/"+strconv.FormatInt(id, 10)+"/cases", "", nil)
}

// 【AG-48】GET /api/admin/agent-evals/agents:转发可评测 Agent 目标列表(脱敏摘要).
//
// 【执行流程】无参 GET 代理到 /agents。
func handleAdminAgentEvalAgents(c *gin.Context) {
	proxyAgentEval(c, http.MethodGet, "/agents", "", nil)
}

// 【AG-49】GET /api/admin/agent-evals/runs:转发最近评测运行列表;limit 缺省 20 并夹在 1~100.
//
// 【执行流程】读 query limit(非法/缺省用 20),超过 100 截到 100、小于 1 置 1;转发 /runs?limit=N。
func handleAdminAgentEvalListRuns(c *gin.Context) {
	limit := int64(20)
	if raw := c.Query("limit"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil {
			limit = parsed
		}
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 100 {
		limit = 100
	}
	proxyAgentEval(c, http.MethodGet, "/runs", "limit="+strconv.FormatInt(limit, 10), nil)
}

// 【AG-50】POST /api/admin/agent-evals/runs:校验 JSON 请求体后转发创建评测运行(异步入队).
//
// 【执行流程】用 http.MaxBytesReader 限制请求体 1MB 并读出全部字节;空体或非法 JSON 回 400;
// 合法则原样 POST 到 /runs(具体 datasetId/targetType/trials 校验由 agent-server 负责)。
func handleAdminAgentEvalCreateRun(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxAgentEvalBodyBytes)
	body, err := io.ReadAll(c.Request.Body)
	if err != nil || len(body) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体为空或过大"})
		return
	}
	if !json.Valid(body) {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体不是合法 JSON"})
		return
	}
	proxyAgentEval(c, http.MethodPost, "/runs", "", body)
}

// 【AG-51】GET /api/admin/agent-evals/runs/:id:校验运行 id 后转发运行详情(指标 + 逐题证据).
//
// 【执行流程】解析 :id 失败或 <=0 回 400;合法则代理 GET /runs/<id>。
func handleAdminAgentEvalRunDetail(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "评测运行 id 非法"})
		return
	}
	proxyAgentEval(c, http.MethodGet, "/runs/"+strconv.FormatInt(id, 10), "", nil)
}
