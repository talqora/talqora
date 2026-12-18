// 【AG 链路索引】序号即业务执行顺序:从 AG-01 顺着读,就是"消息落库后判定 @bot 派发事件 → 内部端点开通/更新/注销 Agent 身份 → 用户邀请/移出群 Agent → bot 身份读写群消息与群资料 → 消息 outbox 可靠事件投递与 bot 群列表"的完整路径。
//
//	AG-01 service/agent.go:DispatchAgentEvents        消息落库后判定群 @bot 并构造带截断标记的 group_mention 事件入队
//	AG-02 service/agent.go:dbSenderIsBot              判断发送者是否 bot,查询失败保守当作 bot 不派发
//	AG-03 service/agent.go:dbFindBotsAmong            从被 @ 的 id 里筛出存活(type='bot')的 bot 用户
//	AG-04 service/agent.go:enqueueAgentEvent          非阻塞入队,队列满(4096)直接丢弃事件
//	AG-05 service/agent.go:StartAgentEventPusher      按 workers 数量启动后台推送 goroutine
//	AG-06 service/agent.go:agentEventWorker           从队列取事件推送,ctx 取消即退出
//	AG-07 service/agent.go:pushAgentEvent             5 秒超时、最多 3 次指数退避重试推送事件
//	AG-08 service/agent.go:httpSendAgentEvent         用共享令牌 POST 事件到 agent-server /events
//	AG-09 api/agent_routes.go:mountAgentRoutes        挂载 /api/internal/agent 下全部 8 个内部端点(含 /groups)
//	AG-10 api/agent_routes.go:requireAgentToken       中间件校验 X-Agent-Token 共享令牌
//	AG-11 api/agent_routes.go:handleAgentEvents       校验 group_mention 必填字段后返回成功
//	AG-12 api/agent_routes.go:handleAgentProvision    解析开通入参并映射 ProvisionAgent 错误码
//	AG-13 service/agent_account.go:ProvisionAgent     事务内幂等创建/更新 bot 用户与 agent_accounts
//	AG-14 service/agent_account.go:agentUsername      生成固定格式用户名 agent_user_<agentId>
//	AG-15 service/agent_account.go:normalizeAgentName 校验并规整 Agent 名称
//	AG-16 service/agent_account.go:normalizeAgentAvatar 校验头像地址,空串规整为 nil(清空)
//	AG-17 service/agent_account.go:isUniqueConstraintViolation 判断 PG 唯一约束冲突(23505)
//	AG-18 service/agent_account.go:findAgentAccount   按 agent_id 查 agent_accounts 映射
//	AG-19 api/agent_routes.go:handleAgentProfile      解析名称/头像入参并调用 UpdateAgentProfile
//	AG-20 service/agent_account.go:UpdateAgentProfile 事务改 users 与群昵称,推成员变更通知
//	AG-21 api/agent_routes.go:handleAgentRevoke       解析 agentId/ownerUserId 并调用 RevokeAgent
//	AG-22 service/agent_account.go:RevokeAgent        校验归属后删群成员、bot 置 deleted 并推送通知
//	AG-23 api/group_routes.go:handleGroupAgentInvite  用户 HTTP 入口邀请自己的 Agent 进群
//	AG-24 service/agent_account.go:InviteAgentToGroup 校验成员/所有者/bot 存活后幂等写群成员与会话关系
//	AG-25 api/group_routes.go:handleGroupAgentRemove  用户 HTTP 入口把 Agent 移出群
//	AG-26 service/agent_account.go:RemoveAgentFromGroup 校验群主或所有者权限后删 group_members 行
//	AG-27 service/agent_account.go:findAgentAccountByUserID 按 bot 用户 id 反查 agent_accounts 映射
//	AG-28 api/group_routes.go:handleGroupAgentsList   用户 HTTP 入口列出群内 Agent 成员
//	AG-29 service/agent_account.go:ListGroupAgents    校验群成员后 JOIN 查群内 bot Agent 列表
//	AG-30 service/group.go:CreateGroup                建群前拒绝直接拉入 bot 成员
//	AG-31 service/group.go:AddMembers                 加人前拒绝直接拉入 bot 成员
//	AG-32 service/group.go:rejectBotMembers           查 users 表发现 type='bot' 即返回 ErrBotNotAllowed
//	AG-33 api/agent_routes.go:handleAgentMessages     解析参数、校验 bot 群成员后返回一页群消息(支持 beforeSeq/afterSeq)
//	AG-34 api/agent_routes.go:writeBotGroupError      把 bot 校验错误映射为 HTTP 错误响应
//	AG-35 api/agent_routes.go:writeAgentMessages      按 beforeSeq 拉最近一页或按 afterSeq 正向增量分页输出
//	AG-36 api/agent_routes.go:handleAgentSendMessage  校验参数与 bot 成员后以 bot 身份落库并扇出
//	AG-37 api/agent_routes.go:handleAgentGroupInfo    解析 groupId/botUserId 并返回群名与成员简卡
//	AG-38 service/agent_group.go:AgentGroupInfo       校验 bot 群访问后组装不含 bot 自身的群资料
//	AG-39 service/agent_group.go:RequireBotGroupAccess 校验 bot 存活且在 group_members 中
//	AG-40 service/agent_group.go:FindBotByID          按 id 查未删除的 type='bot' 用户
//	AG-41 service/agent_group.go:notifyGroupMembersChanged 向群内所有真人推 groupMembersChanged
//	AG-42 service/agent_group.go:canRemoveAgent       判断调用者是否群主或 Agent 所有者
//	AG-43 repo/group.go:groupRepo.Info                查群信息与成员,LEFT JOIN agent_accounts 带出 type/agentId
//	AG-44 service/agent_eval.go:ProxyAgentEval        带 X-Agent-Token 代理评测内部请求到 agent-server
//	AG-45 api/agent_eval_routes.go:proxyAgentEval     评测代理响应透传与 502/503 错误映射
//	AG-46 api/agent_eval_routes.go:handleAdminAgentEvalDatasets   GET /api/admin/agent-evals/datasets
//	AG-47 api/agent_eval_routes.go:handleAdminAgentEvalCases      GET /api/admin/agent-evals/datasets/:id/cases
//	AG-48 api/agent_eval_routes.go:handleAdminAgentEvalAgents     GET /api/admin/agent-evals/agents
//	AG-49 api/agent_eval_routes.go:handleAdminAgentEvalListRuns   GET /api/admin/agent-evals/runs
//	AG-50 api/agent_eval_routes.go:handleAdminAgentEvalCreateRun  POST /api/admin/agent-evals/runs
//	AG-51 api/agent_eval_routes.go:handleAdminAgentEvalRunDetail  GET /api/admin/agent-evals/runs/:id
//	AG-52 service/message.go:insertMessageSQL         单条消息 INSERT 同语句写 message_outbox
//	AG-53 service/message.go:persistWithTx            多语句事务内同步写消息、关系行与 outbox
//	AG-54 service/outbox.go:buildMessageEventPayload  把 outbox 行组装成事件载荷
//	AG-55 service/outbox.go:httpSendMessageEvent      用共享令牌 POST 事件到 agent-server /message-events
//	AG-56 service/outbox.go:fetchPendingOutbox        读取未发布 outbox 行(按 id 升序、单次有界)
//	AG-57 service/outbox.go:dispatchOutboxRows        逐条发送并把成功行批量标记 published_at
//	AG-58 service/outbox.go:ProcessMessageOutboxOnce  执行一轮 outbox 投递
//	AG-59 service/outbox.go:StartMessageOutboxPusher  启动定时轮询 outbox 投递的后台 goroutine
//	AG-60 service/outbox.go:SetMessageEventSender     注入自定义事件发送器(单测用)
//	AG-61 service/agent_group.go:AgentBotGroups       校验 bot 存活后列出其所在全部群 id
//	AG-62 repo/group.go:groupRepo.ListUserGroupIDs    查询用户仍在的群 id 升序列表
//	AG-63 repo/chat.go:chatRepo.MessagesAfter         按 seq 正向分页读取会话消息
//	AG-64 service/chat.go:ChatService.MessagesAfter   服务层透传正向分页读取
//	AG-65 api/agent_routes.go:handleAgentBotGroups    内部端点返回 bot 加入的全部群
//
// agent_routes.go:agent-server 内部端点(共享令牌 X-Agent-Token 鉴权)。
//
// 全部端点不对外发布(部署侧 nginx 只反代 /api/ 白名单,内部路径屏蔽):
//   - Agent 身份生命周期:provision / profile / revoke(agent_accounts ↔ bot 用户);
//   - 事件:POST /events 只接受 group_mention 载荷(旧事件类型已删);
//   - bot 群内读写:/messages、/send-message、/group-info、/groups 只保留 bot 模式,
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

// 【AG-09】把 agent-server 内部端点挂到 /api/internal/agent 分组下。
//
// 【执行流程】建路由组后逐个注册 8 个端点(事件、provision、profile、revoke、
// 拉消息、发消息、群资料、bot 群列表),每个端点前面都套 requireAgentToken(见 AG-10)做共享令牌鉴权;
// 所有端点只供 agent-server 内网调用,不对公网开放。
func mountAgentRoutes(r *gin.Engine, cfg *config.Config) {
	g := r.Group("/api/internal/agent")
	g.POST("/events", requireAgentToken(cfg), handleAgentEvents)

	g.POST("/agents/provision", requireAgentToken(cfg), handleAgentProvision)
	g.POST("/agents/:agentId/profile", requireAgentToken(cfg), handleAgentProfile)
	g.POST("/agents/:agentId/revoke", requireAgentToken(cfg), handleAgentRevoke)

	g.GET("/messages", requireAgentToken(cfg), handleAgentMessages)
	g.POST("/send-message", requireAgentToken(cfg), handleAgentSendMessage)
	g.GET("/group-info", requireAgentToken(cfg), handleAgentGroupInfo)
	g.GET("/groups", requireAgentToken(cfg), handleAgentBotGroups)
}

// 【AG-10】校验 agent-server 共享令牌的 gin 中间件。
//
// 【执行流程】读取请求头 X-Agent-Token,与配置 cfg.Agent.Token 比对(配置为空也算失败);
// 不一致就用 AbortWithStatusJSON 中断后续处理并回 401,一致则 c.Next() 放行到业务 handler。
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

// 【AG-11】接收 agent-server 回调的事件并校验 group_mention 必填字段。
//
// 【执行流程】先解析 JSON 事件体,失败回 400;再要求 type 必须等于 "group_mention"
// 且 serverMsgId>0、conversationId 非空、botUserIds 非空,缺字段回 400;
// 都合法就只回 {success:true},本端点不改数据。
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

// 【AG-12】HTTP 层解析开通 Agent 入参,调用 ProvisionAgent 并映射错误码。
//
// 【执行流程】解析请求体(agentId/ownerUserId/name/avatar);调 service.ProvisionAgent
// (幂等,重复调用结果不变,见 AG-13);按返回错误分别回 400(参数非法)、
// 403(owner 不存在)、409(绑定冲突)或 500,成功回 botUserId 与 username。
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

// 【AG-19】HTTP 层解析更新 Agent 资料入参并调用 UpdateAgentProfile。
//
// 【执行流程】解析路径参数 agentId(非正整数回 400),再解析 JSON 里的 name/avatar
// (两个都可为 null,表示不改);调 service.UpdateAgentProfile,按错误回 400/404/500,成功回 {success:true}。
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

// 【AG-21】HTTP 层解析注销入参并调用 RevokeAgent。
//
// 【执行流程】解析路径 agentId 和请求体 ownerUserId(任一非正回 400);
// 调 service.RevokeAgent,按错误回 404(Agent 不存在)、403(非所有者)或 500,成功回 {success:true}。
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

// 【AG-33】bot 模式拉取群消息:校验 bot 属于该群后返回一页消息。
//
// 【执行流程】校验 query 里 conversationId(非空且≤100 字符)、limit(默认 50,范围 1~200)、
// beforeSeq(非负)、afterSeq(可选,非负;与 beforeSeq 互斥)和 botUserId(正整数);
// 用 ParseGroupConvID 解析出群 id(不是群会话回 403),再调 RequireBotGroupAccess(见 AG-39)
// 确认 bot 存活且是群成员(不通过由 writeBotGroupError 写响应),最后调 writeAgentMessages
// 输出消息页: 无 afterSeq 时按 beforeSeq 拉最近一页(兼容旧契约);带 afterSeq 时按 seq 正向
// 增量分页(seq > afterSeq 升序,带 hasMore/nextAfterSeq),供摘要从水位+1 连续追平。
//
// 【潜在问题/优化方向】afterSeq 与 beforeSeq 只做了互斥校验,消息量极大时依赖调用方传 limit 控制页大小;
// 若调用方持续用 afterSeq=0 全量拉取会重复扫很早的消息,建议在调用侧持久化水位避免重复拉取。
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
	afterSeq := int64(-1)
	if v := c.Query("afterSeq"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "afterSeq 参数非法"})
			return
		}
		afterSeq = n
	}
	if afterSeq >= 0 && beforeSeq > 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "beforeSeq 与 afterSeq 不能同时使用"})
		return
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
	writeAgentMessages(c, convID, beforeSeq, afterSeq, limit)
}

// 【AG-34】把 bot 成员校验错误写成统一的 HTTP 错误响应。
//
// 【执行流程】err 为 nil 返回 true 表示校验通过;是 ErrBotNotFound 回 403 "bot 不存在",
// 是 ErrForbidden 回 403 "bot 不属于该群",其它回 500;只要出错都返回 false,
// 调用方靠返回值决定不再继续写成功响应。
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

// 【AG-35】查询消息列表并按升序输出一页 JSON。
//
// 【执行流程】afterSeq >= 0 时走 chatSvc.MessagesAfter 正向增量分页:多取的 1 条判 hasMore、
// 截到 limit 条(已升序)、nextAfterSeq 为本页最后一条 seq;否则保持旧逻辑,用
// chatSvc.Messages(ctx, conversationId, beforeSeq, limit) 查最近一页,失败回 500;成功后用
// pageAsc(会话内分页辅助函数)截到 limit 条、判断 hasMore(还有更早消息)、反转成升序并取最老
// 一条 seq 作为 beforeSeq,连同 data 一起回 200。
func writeAgentMessages(c *gin.Context, convID string, beforeSeq, afterSeq int64, limit int) {
	if afterSeq >= 0 {
		rows, err := chatSvc.MessagesAfter(c.Request.Context(), convID, afterSeq, limit)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
			return
		}
		hasMore := len(rows) > limit
		if hasMore {
			rows = rows[:limit]
		}
		nextAfter := afterSeq
		if len(rows) > 0 {
			nextAfter = rows[len(rows)-1].Seq
		}
		c.JSON(http.StatusOK, gin.H{
			"success": true, "data": rows, "hasMore": hasMore, "nextAfterSeq": nextAfter,
		})
		return
	}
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

// 【AG-36】以 bot 身份往群里发一条消息:校验 bot 身份后复用正常消息落库链。
//
// 【执行流程】先校验 botUserId、conversationId、clientMsgId 和内容长度;解析出群 id
// 并调 RequireBotGroupAccess 确认 bot 存活且是群成员;再调 PersistAndBroadcastMessage
// (client_msg_id 幂等防重发 + 分配会话内 seq + 扇出下行,详见 IM 链路);
// 返回 serverMsgId、seq 和 deduped(是否命中幂等去重);非群成员返回 403。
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

// 【AG-37】bot 模式查询群资料:校验 bot 属于该群后返回群名与成员简卡。
//
// 【执行流程】解析 query 的 groupId 与 botUserId(非正整数回 400);调 service.AgentGroupInfo
// (见 AG-38);按错误回 403(bot 不存在或不属于该群)、404(群不存在)或 500,成功回 data。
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

// ==================== GET /api/internal/agent/groups ====================

// 【AG-65】内部端点:列出 bot 加入的全部群 id(摘要定时补扫用)。
//
// 【执行流程】解析 query 里的 botUserId(非正整数回 400);调 service.AgentBotGroups
// (见 AG-61)校验 bot 存活并查询群成员关系,ErrBotNotFound 回 403、其他错误回 500;
// 成功把群 id 列表组装成 data: [{groupId}] 升序回 200。
func handleAgentBotGroups(c *gin.Context) {
	botID, err := strconv.ParseInt(c.Query("botUserId"), 10, 64)
	if err != nil || botID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少合法 botUserId"})
		return
	}
	groupIDs, err := service.AgentBotGroups(c.Request.Context(), botID)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrBotNotFound):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "bot 不存在"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取 bot 群列表失败"})
		}
		return
	}
	out := make([]gin.H, 0, len(groupIDs))
	for _, gid := range groupIDs {
		out = append(out, gin.H{"groupId": gid})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": out})
}
