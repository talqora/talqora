// admin_routes.go:管理端路由——管理员登录/邀请码管理/token(用户用量与额度)管理,
// 以及 agent-server 调用的计费内部端点(check/report)。
package api

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/service"
)

// mountAdminRoutes 挂载管理端与计费内部端点。
func mountAdminRoutes(r *gin.Engine, cfg *config.Config) {
	// 管理员登录(独立于普通登录:仅 is_admin 用户可通过)
	r.POST("/api/admin/login", handleAdminLogin)

	// 受保护的管理端点:会话 JWT + is_admin 校验(CSRF 由 AuthenticateToken 统一处理)
	g := r.Group("/api/admin")
	g.Use(AuthenticateToken(), requireAdmin())
	g.GET("/me", handleAdminMe)
	g.GET("/invite-codes", handleAdminListInviteCodes)
	g.POST("/invite-codes", handleAdminCreateInviteCode)
	g.GET("/users", handleAdminListUsers)
	g.PUT("/users/:id/quota", handleAdminSetQuota)
	g.PUT("/users/:id/ai-access", handleAdminSetAIAccess)
	// Agent 评测平台:管理员鉴权后经 X-Agent-Token 代理到 agent-server 内部评测接口
	g.GET("/agent-evals/datasets", handleAdminAgentEvalDatasets)
	g.GET("/agent-evals/datasets/:id/cases", handleAdminAgentEvalCases)
	g.GET("/agent-evals/agents", handleAdminAgentEvalAgents)
	g.GET("/agent-evals/runs", handleAdminAgentEvalListRuns)
	g.POST("/agent-evals/runs", handleAdminAgentEvalCreateRun)
	g.GET("/agent-evals/runs/:id", handleAdminAgentEvalRunDetail)

	// 计费内部端点(agent-server 专用,共享令牌鉴权)
	b := r.Group("/api/internal/billing")
	b.POST("/check", requireBillingToken(cfg), handleBillingCheck)
	b.POST("/report", requireBillingToken(cfg), handleBillingReport)
}

// requireAdmin 管理员鉴权:依赖 AuthenticateToken 已注入的用户资料。
func requireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		u := CurrentUser(c)
		if u == nil || !u.IsAdmin {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"success": false,
				"message": "需要管理员权限",
			})
			return
		}
		c.Next()
	}
}

// requireBillingToken agent-server 计费内部端点鉴权:X-Billing-Token 共享令牌。
func requireBillingToken(cfg *config.Config) gin.HandlerFunc {
	return func(c *gin.Context) {
		if cfg.Billing.InternalToken == "" || c.GetHeader("X-Billing-Token") != cfg.Billing.InternalToken {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"success": false,
				"message": "计费内部令牌校验失败",
			})
			return
		}
		c.Next()
	}
}

// ==================== 管理员登录 ====================

func handleAdminLogin(c *gin.Context) {
	var b loginBody
	_ = c.ShouldBindJSON(&b)
	if b.Username == "" || b.Password == "" {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "用户名和密码不能为空"})
		return
	}
	user, err := service.FindUserByUsername(c.Request.Context(), b.Username)
	if err != nil {
		serverError(c)
		return
	}
	if user == nil || !service.ComparePassword(user.Password, b.Password) {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "用户名或密码错误"})
		return
	}
	if !user.IsAdmin {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "该账号不是管理员"})
		return
	}
	token, err := service.SignSessionToken(authCfg.JWTSecret, user.ID, user.Username, "1h")
	if err != nil {
		serverError(c)
		return
	}
	csrf := GenerateCsrfToken()
	SetAuthCookies(c, token, csrf, SessionMaxAge, authCfg.IsProduction)
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data":    user.WithoutPassword(token),
	})
}

// ==================== 管理端点 ====================

func handleAdminMe(c *gin.Context) {
	u := CurrentUser(c)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": u})
}

// handleAdminListInviteCodes GET /api/admin/invite-codes?status=&limit=&offset=
func handleAdminListInviteCodes(c *gin.Context) {
	status := c.Query("status")
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	offset, _ := strconv.Atoi(c.DefaultQuery("offset", "0"))
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	rows, total, err := service.ListInviteCodes(c.Request.Context(), status, limit, offset)
	if err != nil {
		serverError(c)
		return
	}
	items := make([]gin.H, 0, len(rows))
	for _, r := range rows {
		items = append(items, gin.H{
			"id":        r.ID,
			"code":      r.Code,
			"status":    r.Status,
			"createdBy": r.CreatedBy,
			"usedBy":    r.UsedBy,
			"createdAt": service.JSONTime{Time: r.CreatedAt},
			"usedAt":    optJSONTime(r.UsedAt),
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": items, "total": total}})
}

// handleAdminCreateInviteCode POST /api/admin/invite-codes 一键生成一个邀请码。
func handleAdminCreateInviteCode(c *gin.Context) {
	admin := CurrentUser(c)
	row, err := service.CreateInviteCode(c.Request.Context(), admin.ID)
	if err != nil {
		serverError(c)
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"success": true,
		"message": "邀请码已生成",
		"data": gin.H{
			"id":        row.ID,
			"code":      row.Code,
			"status":    row.Status,
			"createdBy": row.CreatedBy,
			"createdAt": service.JSONTime{Time: row.CreatedAt},
		},
	})
}

// handleAdminListUsers GET /api/admin/users 全部用户 + 今日/累计用量 + 每日限额。
func handleAdminListUsers(c *gin.Context) {
	rows, err := service.ListUsersWithUsage(c.Request.Context())
	if err != nil {
		serverError(c)
		return
	}
	items := make([]gin.H, 0, len(rows))
	for _, r := range rows {
		items = append(items, gin.H{
			"id":                    r.ID,
			"username":              r.Username,
			"email":                 r.Email,
			"isAdmin":               r.IsAdmin,
			"aiEnabled":             r.AIEnabled,
			"dailyCostLimit":        r.DailyCostLimit,
			"todayPromptTokens":     r.TodayPromptTokens,
			"todayCompletionTokens": r.TodayCompletionTokens,
			"todayCost":             r.TodayCost,
			"totalPromptTokens":     r.TotalPromptTokens,
			"totalCompletionTokens": r.TotalCompletionTokens,
			"totalCost":             r.TotalCost,
			"createdAt":             service.JSONTime{Time: r.CreatedAt},
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": items}})
}

// quotaBody 设置每日限额入参(nil = 不限额)。设置限额同时会开通该账号的 AI 使用权限。
type quotaBody struct {
	DailyCostLimit *float64 `json:"dailyCostLimit"`
}

// aiAccessBody 开通/禁用 AI 权限入参。
type aiAccessBody struct {
	AIEnabled *bool `json:"aiEnabled"`
}

// handleAdminSetQuota PUT /api/admin/users/:id/quota
func handleAdminSetQuota(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "用户 id 非法"})
		return
	}
	var b quotaBody
	if err := c.ShouldBindJSON(&b); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	if err := service.SetUserDailyCostLimit(c.Request.Context(), id, b.DailyCostLimit); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "message": "限额已更新"})
}

// handleAdminSetAIAccess PUT /api/admin/users/:id/ai-access
func handleAdminSetAIAccess(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "用户 id 非法"})
		return
	}
	var b aiAccessBody
	if err := c.ShouldBindJSON(&b); err != nil || b.AIEnabled == nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	if err := service.SetUserAIEnabled(c.Request.Context(), id, *b.AIEnabled); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		return
	}
	msg := "AI 权限已禁用"
	if *b.AIEnabled {
		msg = "AI 权限已开通"
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "message": msg})
}

// ==================== 计费内部端点(agent-server 调用) ====================

type billingCheckBody struct {
	UserID int64 `json:"userId"`
}

type billingReportBody struct {
	UserID           int64 `json:"userId"`
	PromptTokens     int64 `json:"promptTokens"`
	CompletionTokens int64 `json:"completionTokens"`
}

func handleBillingCheck(c *gin.Context) {
	var b billingCheckBody
	if err := c.ShouldBindJSON(&b); err != nil || b.UserID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "userId 非法"})
		return
	}
	st, err := service.CheckQuota(c.Request.Context(), b.UserID)
	if err != nil {
		serverError(c)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success":        true,
		"allowed":        st.Allowed,
		"aiEnabled":      st.AIEnabled,
		"usedCost":       st.UsedCost,
		"dailyCostLimit": st.DailyCostLimit,
	})
}

func handleBillingReport(c *gin.Context) {
	var b billingReportBody
	if err := c.ShouldBindJSON(&b); err != nil || b.UserID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "参数非法"})
		return
	}
	if b.PromptTokens < 0 || b.CompletionTokens < 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "tokens 不能为负"})
		return
	}
	st, err := service.ReportTokenUsage(c.Request.Context(), b.UserID, b.PromptTokens, b.CompletionTokens)
	if err != nil {
		serverError(c)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success":        true,
		"allowed":        st.Allowed,
		"aiEnabled":      st.AIEnabled,
		"usedCost":       st.UsedCost,
		"dailyCostLimit": st.DailyCostLimit,
	})
}

// optJSONTime 指针时间 → JSON(null 输出 null)。
func optJSONTime(t *time.Time) any {
	if t == nil {
		return nil
	}
	return service.JSONTime{Time: *t}
}
