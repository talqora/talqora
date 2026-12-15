// agent_routes.go:agent-server 内部端点(共享令牌 X-Agent-Token 鉴权)。
//
// 全部端点不对外发布(部署侧 nginx 只反代 /api/ 白名单,内部路径屏蔽):
//   - Agent 身份生命周期:provision / profile / revoke(agent_accounts ↔ bot 用户);
//   - 事件:POST /events 只接受 group_mention 载荷(旧事件类型已删);
//   - bot 群内读写:/messages、/send-message、/group-info 只保留 bot 模式,
//     校验 bot 存活且是目标群成员(group_members),不再有服务委托/单聊助手分支。
package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/repo"
	"github.com/our-chat/biz/internal/service"
)

// mountAgentRoutes 挂载 agent-server 内部端点。
func mountAgentRoutes(r *gin.Engine, cfg *config.Config) {
	g := r.Group("/api/internal/agent")
	g.POST("/events", requireAgentToken(cfg), handleAgentEvents)

	g.POST("/agents/provision", requireAgentToken(cfg), handleAgentProvision)
	g.POST("/agents/:agentId/profile", requireAgentToken(cfg), handleAgentProfile)
	g.POST("/agents/:agentId/revoke", requireAgentToken(cfg), handleAgentRevoke)

	g.GET("/messages", requireAgentToken(cfg), handleAgentMessages)
	g.POST("/send-message", requireAgentToken(cfg), handleAgentSendMessage)
	g.GET("/group-info", requireAgentToken(cfg), handleAgentGroupInfo)
}

// requireAgentToken agent-server 共享令牌中间件(照 requireBillingToken 范式)。
func requireAgentToken(cfg *config.Config) gin.HandlerFunc {
	return func(c *gin.Context) {
		if cfg.Agent.Token == "" || c.GetHeader("X-Agent-Token") != cfg.Agent.Token {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"success": false, "message": "agent 内部令牌校验失败",
			})
			return
		}
		c.Next()
	}
}

// ==================== POST /api/internal/agent/events ====================

// handleAgentEvents 事件入口:唯一合法类型 group_mention,其它 type 返回 400。
func handleAgentEvents(c *gin.Context) {
	var ev service.AgentEvent
	if err := c.ShouldBindJSON(&ev); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	if ev.Type != "group_mention" {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "仅支持 group_mention 事件"})
		return
	}
	if ev.ServerMsgID <= 0 || ev.ConversationID == "" || len(ev.BotUserIDs) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{
			"success": false, "message": "group_mention 缺少必填字段(serverMsgId/conversationId/botUserIds)",
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// ==================== POST /api/internal/agent/agents/provision ====================

// agentProvisionBody 开通 Agent 的 biz bot 身份入参。
type agentProvisionBody struct {
	AgentID     int64   `json:"agentId"`
	OwnerUserID int64   `json:"ownerUserId"`
	Name        string  `json:"name"`
	Avatar      *string `json:"avatar"`
}

// handleAgentProvision 幂等开通/更新 Agent 的 biz bot 身份(按 agentId upsert)。
func handleAgentProvision(c *gin.Context) {
	var b agentProvisionBody
	if err := c.ShouldBindJSON(&b); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	res, err := service.ProvisionAgent(c.Request.Context(), b.AgentID, b.OwnerUserID, b.Name, b.Avatar)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrInvalidAgentInput):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, service.ErrOwnerNotFound):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "ownerUserId 不存在或不可用"})
		case errors.Is(err, service.ErrAgentConflict):
			c.JSON(http.StatusConflict, gin.H{"success": false, "message": "Agent 账号绑定冲突，请重试"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "开通 Agent 身份失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data":    gin.H{"botUserId": res.BotUserID, "username": res.Username},
	})
}

// ==================== POST /api/internal/agent/agents/:agentId/profile ====================

// handleAgentProfile 更新 Agent 名称/头像并同步群成员昵称。
func handleAgentProfile(c *gin.Context) {
	agentID, err := strconv.ParseInt(c.Param("agentId"), 10, 64)
	if err != nil || agentID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "agentId 非法"})
		return
	}
	var b struct {
		Name   *string `json:"name"`
		Avatar *string `json:"avatar"`
	}
	if err := c.ShouldBindJSON(&b); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	err = service.UpdateAgentProfile(c.Request.Context(), agentID, service.AgentProfilePatch{
		Name: b.Name, Avatar: b.Avatar,
	})
	if err != nil {
		switch {
		case errors.Is(err, service.ErrInvalidAgentInput):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, service.ErrAgentNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "Agent 不存在"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "更新 Agent 资料失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// ==================== POST /api/internal/agent/agents/:agentId/revoke ====================

// handleAgentRevoke 注销 Agent 的 biz bot 身份(校验归属;移出所有群,保留消息)。
func handleAgentRevoke(c *gin.Context) {
	agentID, err := strconv.ParseInt(c.Param("agentId"), 10, 64)
	if err != nil || agentID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "agentId 非法"})
		return
	}
	var b struct {
		OwnerUserID int64 `json:"ownerUserId"`
	}
	if err := c.ShouldBindJSON(&b); err != nil || b.OwnerUserID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "ownerUserId 非法"})
		return
	}
	if err := service.RevokeAgent(c.Request.Context(), agentID, b.OwnerUserID); err != nil {
		switch {
		case errors.Is(err, service.ErrAgentNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "Agent 不存在"})
		case errors.Is(err, service.ErrForbidden):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权注销该 Agent"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "注销 Agent 失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// ==================== GET /api/internal/agent/messages ====================

// handleAgentMessages 拉取群消息(bot 模式):bot 必须存活且是目标群成员。
func handleAgentMessages(c *gin.Context) {
	ctx := c.Request.Context()
	convID := c.Query("conversationId")
	if convID == "" || len(convID) > 100 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少 conversationId"})
		return
	}
	limit := 50
	if v := c.Query("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 || n > maxMessageLimit {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "limit 参数非法(1~200)"})
			return
		}
		limit = n
	}
	beforeSeq := int64(0)
	if v := c.Query("beforeSeq"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "beforeSeq 参数非法"})
			return
		}
		beforeSeq = n
	}
	botID, err := strconv.ParseInt(c.Query("botUserId"), 10, 64)
	if err != nil || botID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少合法 botUserId"})
		return
	}
	gid, ok := service.ParseGroupConvID(convID)
	if !ok {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该会话"})
		return
	}
	if !writeBotGroupError(c, service.RequireBotGroupAccess(ctx, botID, gid)) {
		return
	}
	writeAgentMessages(c, convID, beforeSeq, limit)
}

// writeBotGroupError 统一把 bot 成员校验错误写为响应;返回 false 表示已写错误响应。
func writeBotGroupError(c *gin.Context, err error) bool {
	if err == nil {
		return true
	}
	switch {
	case errors.Is(err, service.ErrBotNotFound):
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不存在"})
	case errors.Is(err, service.ErrForbidden):
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该群"})
	default:
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "bot 校验失败"})
	}
	return false
}

// writeAgentMessages 输出消息列表(升序最近一页,对齐 handleMessagesAsc 语义)。
func writeAgentMessages(c *gin.Context, convID string, beforeSeq int64, limit int) {
	rows, err := chatSvc.Messages(c.Request.Context(), convID, beforeSeq, limit)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
		return
	}
	out, hasMore, bs := pageAsc(rows, limit)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": out, "hasMore": hasMore, "beforeSeq": bs})
}

// ==================== POST /api/internal/agent/send-message ====================

// agentSendBody agent-server 以 bot 身份发消息的入参。
type agentSendBody struct {
	BotUserID      int64           `json:"botUserId"`
	ConversationID string          `json:"conversationId"`
	ClientMsgID    string          `json:"clientMsgId"`
	Content        string          `json:"content"`
	Type           string          `json:"type"`
	Mentions       json.RawMessage `json:"mentions"`
	Extra          json.RawMessage `json:"extra"`
}

// handleAgentSendMessage 以 bot 身份发消息到群(agent-server 调用):
// bot 身份由 biz 强校验(存活 + group_members 成员关系),复用正常消息落库链
// (client_msg_id 幂等 + seq 发号 + 扇出),agent-server 无法冒用任意身份。
func handleAgentSendMessage(c *gin.Context) {
	var b agentSendBody
	if err := c.ShouldBindJSON(&b); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	if b.BotUserID <= 0 || b.ConversationID == "" || len(b.ConversationID) > 100 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "botUserId/conversationId 非法"})
		return
	}
	if b.ClientMsgID == "" || len(b.ClientMsgID) > 64 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "clientMsgId 非法"})
		return
	}
	if service.ContentTooLarge(b.Content) {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "消息内容过长"})
		return
	}

	ctx := c.Request.Context()
	gid, ok := service.ParseGroupConvID(b.ConversationID)
	if !ok {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该群"})
		return
	}
	if !writeBotGroupError(c, service.RequireBotGroupAccess(ctx, b.BotUserID, gid)) {
		return
	}

	res, err := service.PersistAndBroadcastMessage(ctx, service.PersistMessageInput{
		ConversationID: b.ConversationID,
		SenderID:       b.BotUserID,
		ClientMsgID:    b.ClientMsgID,
		Content:        b.Content,
		Type:           b.Type,
		Mentions:       b.Mentions,
		Extra:          b.Extra,
	})
	if err != nil {
		if errors.Is(err, service.ErrNotGroupMember) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不是该群成员"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "消息发送失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"serverMsgId": res.Message.ID,
			"seq":         res.Message.Seq,
			"deduped":     res.Deduped,
		},
	})
}

// ==================== GET /api/internal/agent/group-info ====================

// handleAgentGroupInfo 群资料查询(bot 模式):bot 必须属于该群,返回群名与成员简卡。
func handleAgentGroupInfo(c *gin.Context) {
	ctx := c.Request.Context()
	gid, err := strconv.ParseInt(c.Query("groupId"), 10, 64)
	if err != nil || gid <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "groupId 非法"})
		return
	}
	botID, err := strconv.ParseInt(c.Query("botUserId"), 10, 64)
	if err != nil || botID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "botUserId 非法"})
		return
	}
	info, err := service.AgentGroupInfo(ctx, botID, gid)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrBotNotFound):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不存在"})
		case errors.Is(err, service.ErrForbidden):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该群"})
		case errors.Is(err, repo.ErrNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "群不存在"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取群资料失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": info})
}
