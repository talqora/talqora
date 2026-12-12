// agent_routes.go:agent-server 内部端点——拉消息 / 以 bot 身份发消息 / 开关同步。
//
// 全部端点不对外发布(部署侧 nginx 只反代 /api/ 白名单,内部路径按
// 《身份校验/agent-token RS256》约定由部署配置屏蔽),鉴权分两种:
//   - 共享令牌(X-Agent-Token):bot 态发消息、开关同步;
//   - 用户 agent-token(RS256,转发自 agent-server):用户态拉取,验签取 sub 后
//     走既有 AuthorizeConversationMember 成员校验(D7 设计)。
package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/oauth"
	"github.com/our-chat/biz/internal/repo"
	"github.com/our-chat/biz/internal/service"
)

// agentEnv 与 OAuth IdP 共享的验签环境(mountOAuthRoutes 装载后写入)。
var agentEnv *oauth.HandlerEnv

// mountAgentRoutes 挂载 agent-server 内部端点。
func mountAgentRoutes(r *gin.Engine, cfg *config.Config) {
	g := r.Group("/api/internal/agent")
	g.POST("/send-message", requireAgentToken(cfg), handleAgentSendMessage)
	g.POST("/settings", requireAgentToken(cfg), handleAgentSettings)
	// messages 端点双模式鉴权(用户 agent-token / bot 共享令牌),在 handler 内判定。
	g.GET("/messages", handleAgentMessages(cfg))
	// 会话列表(S3 聊天索引批量建索引用):用户态 agent-token 验签。
	g.GET("/conversations", handleAgentConversations)
	// 群资料(bot 模式):群助手应答上下文取群名与成员昵称。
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

// bearerToken 取 Authorization: Bearer 头。
func bearerToken(c *gin.Context) string {
	h := c.GetHeader("Authorization")
	if len(h) > 7 && strings.EqualFold(h[:7], "Bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

// assistantPeer 从 single_<assistantID>_<peer> 解析出对方用户 id;
// 非严格单聊形态返回 0(调用方据此拒绝)。
func assistantPeer(convID string, assistantID int64) int64 {
	parts := strings.Split(convID, "_")
	if len(parts) != 3 || parts[0] != "single" {
		return 0
	}
	a, errA := strconv.ParseInt(parts[1], 10, 64)
	b, errB := strconv.ParseInt(parts[2], 10, 64)
	if errA != nil || errB != nil {
		return 0
	}
	if a == assistantID {
		return b
	}
	if b == assistantID {
		return a
	}
	return 0
}

// ==================== GET /api/internal/agent/messages ====================

// handleAgentMessages 拉取会话消息(agent-server 调用),两种鉴权模式:
//  1. 用户态:转发用户 agent-token(RS256)→ 验签取 sub → 成员校验(面板聊天参考);
//  2. bot 态:X-Agent-Token + botUserId → 校验 bot 属于该群(群化身离线拉本群消息)。
func handleAgentMessages(cfg *config.Config) gin.HandlerFunc {
	return func(c *gin.Context) {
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

		// 模式 1:用户态(转发 agent-token,RS256 验签)。
		if token := bearerToken(c); token != "" {
			if agentEnv == nil {
				c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 验签未就绪"})
				return
			}
			claims, err := oauth.VerifyAccessToken(agentEnv.Store, agentEnv.Issuer, token)
			if err != nil {
				c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 无效"})
				return
			}
			sub, _ := claims["sub"].(string)
			userID, err := strconv.ParseInt(sub, 10, 64)
			if err != nil || userID <= 0 {
				c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 缺少有效 sub"})
				return
			}
			member, err := service.AuthorizeConversationMember(ctx, userID, convID)
			if err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
				return
			}
			if !member {
				c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权访问该会话"})
				return
			}
			writeAgentMessages(c, convID, beforeSeq, limit)
			return
		}

		// 模式 2:bot 态(共享令牌 + 显式 bot 身份)。
		if cfg.Agent.Token != "" && c.GetHeader("X-Agent-Token") == cfg.Agent.Token {
			botID, err := strconv.ParseInt(c.Query("botUserId"), 10, 64)
			if err != nil || botID <= 0 {
				c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少合法 botUserId"})
				return
			}
			bot, err := service.FindBotByID(ctx, botID)
			if err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "bot 查询失败"})
				return
			}
			if bot == nil {
				c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不存在"})
				return
			}
			if bot.BotGroupID != nil {
				// 群助手:只能拉自己所属群的消息(「权限只局限于群聊」的数据层落点)。
				gid, ok := service.ParseGroupConvID(convID)
				if !ok || *bot.BotGroupID != gid {
					c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该会话"})
					return
				}
			} else if bot.ID != service.AgentAssistantID ||
				convID != service.AssistantConvID(assistantPeer(convID, bot.ID)) {
				// 全局 Agent 助手:只能拉「助手 ↔ 某用户」的单聊会话(S6 提醒上下文)
				c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "助手 bot 只能拉自己的单聊会话"})
				return
			}
			writeAgentMessages(c, convID, beforeSeq, limit)
			return
		}

		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "鉴权失败"})
	}
}

// handleAgentConversations 返回用户的会话列表(agent-server 批量建聊天索引用)。
// 鉴权:用户态 agent-token(RS256)验签取 sub,与 messages 模式 1 一致(D7)。
func handleAgentConversations(c *gin.Context) {
	ctx := c.Request.Context()
	token := bearerToken(c)
	if token == "" || agentEnv == nil {
		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 缺失或验签未就绪"})
		return
	}
	claims, err := oauth.VerifyAccessToken(agentEnv.Store, agentEnv.Issuer, token)
	if err != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 无效"})
		return
	}
	sub, _ := claims["sub"].(string)
	userID, err := strconv.ParseInt(sub, 10, 64)
	if err != nil || userID <= 0 {
		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "agent-token 缺少有效 sub"})
		return
	}
	list, err := service.ListAgentConversations(ctx, userID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话列表失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": list})
}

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
// bot 身份由 biz 强校验(bot 必须属于目标会话),复用正常消息落库链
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
	bot, err := service.FindBotByID(ctx, b.BotUserID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "bot 查询失败"})
		return
	}
	if bot == nil {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不存在"})
		return
	}
	if bot.BotGroupID != nil {
		// 群助手:只能发自己所属群
		gid, ok := service.ParseGroupConvID(b.ConversationID)
		if !ok || *bot.BotGroupID != gid {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不属于该会话"})
			return
		}
	} else {
		// 全局 Agent 助手(S6 提醒通道):只能发「助手 ↔ 某用户」的单聊会话
		if bot.ID != service.AgentAssistantID ||
			b.ConversationID != service.AssistantConvID(assistantPeer(b.ConversationID, bot.ID)) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "助手 bot 只能向单聊会话发提醒"})
			return
		}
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

// ==================== POST /api/internal/agent/settings ====================

// agentSettingsBody agent-server 同步的用户开关。
type agentSettingsBody struct {
	UserID           int64 `json:"userId"`
	ProactiveEnabled *bool `json:"proactiveEnabled"`
	ChatIndexEnabled *bool `json:"chatIndexEnabled"`
}

// handleAgentSettings 同步用户开关(agent-server 调用,upsert 到薄表)。
func handleAgentSettings(c *gin.Context) {
	var b agentSettingsBody
	if err := c.ShouldBindJSON(&b); err != nil || b.UserID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "userId 非法"})
		return
	}
	if b.ProactiveEnabled == nil && b.ChatIndexEnabled == nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "至少提供一个开关"})
		return
	}
	if err := service.UpsertAgentSwitches(c.Request.Context(),
		b.UserID, b.ProactiveEnabled, b.ChatIndexEnabled); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "开关同步失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}
