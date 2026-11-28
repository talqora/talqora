package api

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/repo"
	"github.com/our-chat/biz/internal/service"
)

// chatSvc 会话/消息用例(见 internal/service/chat.go)。
var chatSvc = service.NewChatService(repo.NewChatRepo())

// mountChatRoutes 挂载 /user 面的会话与消息路由(chat.ts 全部端点)。
func mountChatRoutes(r *gin.Engine) {
	g := r.Group("/user")
	g.GET("/userConversations", AuthenticateToken(), handleUserConversations)
	g.GET("/conversations", AuthenticateToken(), handleConversations)
	g.GET("/messages", AuthenticateToken(), handleMessages)
	g.POST("/updateConversationTime", AuthenticateToken(), handleUpdateConversationTime)
	g.GET("/lastMessages", AuthenticateToken(), handleLastMessages)
}

// 行结构定义在 repo(数据层),这里用别名引用,保持既有字段与 JSON 契约不变。
type (
	UserConversation = service.UserConversation
	Conversation     = service.Conversation
)

// handleUserConversations 会话列表(chat.ts:8-23,按 lastActivity 降序)。
func handleUserConversations(c *gin.Context) {
	userID := c.Query("userId")
	if strconvFormatInt(CurrentUser(c).ID) != userID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权访问其他用户的会话列表"})
		return
	}
	list, err := chatSvc.UserConversations(c.Request.Context(), userID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取用户会话列表失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": list})
}

// handleConversations 按 ID 集合取会话(chat.ts:26-46,空集合返回 {})。
func handleConversations(c *gin.Context) {
	ids := parseStringArray(c.Query("userConversationIds"))
	if len(ids) == 0 {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{}})
		return
	}
	// 越权防护(问题 08):只返回当前用户实际属于的会话(部分成功语义)。
	allowed, err := service.MemberConversationIDs(c.Request.Context(), CurrentUser(c).ID, ids)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话列表失败"})
		return
	}
	if len(allowed) == 0 {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{}})
		return
	}
	rows, err := chatSvc.ConversationsByIDs(c.Request.Context(), allowed)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话列表失败"})
		return
	}
	list := map[string]Conversation{}
	for _, cv := range rows {
		list[cv.ID] = cv
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": list})
}

// handleMessages 会话消息(chat.ts:49-64)。
//
// 三种调用形态(报告 问题 03):
//  1. 传 limit → 历史回看游标分页:seq DESC 一页(≤limit,1~200)+ hasMore,
//     翻页游标 beforeSeq = 上一页最后一条的 seq(语义与改造前完全一致);
//  2. 不传 limit → 最近一页(defaultMessageLimit=50),**升序**返回 + hasMore + beforeSeq。
//     旧实现此路径是全量 ORDER BY timestamp ASC:实测 3.5 万行 / p50 1874 ms,
//     单请求独占连接池 ~2s,16 个并发即可把 32 条连接占满并饿死写路径(7 rps 对 3964 rps,558×);
//  3. all=1 → 兼容旧「打开会话要全部历史」的客户端,但仍受 allMessageHardCap 硬上限约束。
//
// 第 2、3 种返回升序,是因为老前端按数组顺序从上到下渲染;第 1 种保持 DESC 不动,
// 避免改变已有消费者的契约。
func handleMessages(c *gin.Context) {
	conversationID := c.Query("conversationId")
	if conversationID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少 conversationId 参数"})
		return
	}

	// 越权防护(问题 08):单聊零 DB 推导、群聊/未知走成员表,非成员一律 403。
	member, err := service.AuthorizeConversationMember(c.Request.Context(), CurrentUser(c).ID, conversationID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
		return
	}
	if !member {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权访问该会话"})
		return
	}

	if limitStr := c.Query("limit"); limitStr != "" {
		limit, err := strconv.Atoi(limitStr)
		if err != nil || limit <= 0 || limit > maxMessageLimit {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "limit 参数非法(1~200)"})
			return
		}
		handleMessagesDescPage(c, conversationID, limit)
		return
	}

	limit := defaultMessageLimit
	if c.Query("all") == "1" {
		limit = allMessageHardCap // 兼容旧客户端,但不允许单请求无限扫描
	}
	handleMessagesAsc(c, conversationID, limit)
}

const (
	// defaultMessageLimit 缺省页大小:不传 limit 时不再全量返回。
	defaultMessageLimit = 50
	// maxMessageLimit 显式 limit 的上限(保持既有契约 1~200)。
	maxMessageLimit = 200
	// allMessageHardCap all=1 的硬上限(安全网:任何路径都不允许无界扫描)。
	allMessageHardCap = 2000
)

// handleMessagesDescPage 历史回看分页:seq DESC + hasMore(改造前既有语义)。
func handleMessagesDescPage(c *gin.Context, conversationID string, limit int) {
	before := int64(0)
	if bs := c.Query("beforeSeq"); bs != "" {
		v, perr := strconv.ParseInt(bs, 10, 64)
		if perr != nil || v <= 0 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "beforeSeq 参数非法"})
			return
		}
		before = v
	}

	// 多取 1 条判 hasMore 的逻辑在 repo 内(统一键集分页约定)
	out, qerr := chatSvc.Messages(c.Request.Context(), conversationID, before, limit)
	if qerr != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
		return
	}
	hasMore := len(out) > limit
	if hasMore {
		out = out[:limit]
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": out, "hasMore": hasMore})
}

// handleMessagesAsc 最近一页:取 seq DESC 的 limit 条后反转为升序,
// 并返回 hasMore 与「加载更早」游标 beforeSeq(= 本页最旧一条的 seq)。
func handleMessagesAsc(c *gin.Context, conversationID string, limit int) {
	rows, err := chatSvc.Messages(c.Request.Context(), conversationID, 0, limit)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话消息失败"})
		return
	}
	out, hasMore, beforeSeq := pageAsc(rows, limit)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": out, "hasMore": hasMore, "beforeSeq": beforeSeq})
}

// pageAsc 把 seq DESC 的一页(最多 limit+1 条)裁剪成 limit 条并反转为升序。
// hasMore 由「多取 1 条」判定;beforeSeq = 本页最旧一条的 seq,供客户端向前翻页。
func pageAsc(rows []service.Message, limit int) (out []service.Message, hasMore bool, beforeSeq int64) {
	hasMore = len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	// DESC → ASC 原地反转(老前端按数组顺序渲染,不能变成倒序)
	for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
		rows[i], rows[j] = rows[j], rows[i]
	}
	if len(rows) > 0 {
		beforeSeq = rows[0].Seq
	}
	return rows, hasMore, beforeSeq
}

// handleUpdateConversationTime 会话/关系行双幂等 upsert(chat.ts:67-93)。
func handleUpdateConversationTime(c *gin.Context) {
	var body struct {
		ConversationID string `json:"conversationId"`
		UserID         any    `json:"userId"`
	}
	_ = c.ShouldBindJSON(&body)
	// 前端以 JSON number 发 userId(string 绑定会让 unmarshal 报错被吞、字段留空 → 误判 403),
	// 与 user_routes/sync_routes 一致用 toStr 宽松归一(number/string 双兼容)。
	userID := toStr(body.UserID)
	if strconvFormatInt(CurrentUser(c).ID) != userID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权更新其他用户的会话"})
		return
	}
	// 会话与「我的」视图各自幂等 upsert(chat.ts:76-87 语义)
	if err := chatSvc.Touch(c.Request.Context(), userID, body.ConversationID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "更新会话时间失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// handleLastMessages 每个会话最后一条消息(DISTINCT ON,chat.ts:99-115)。
// 注意:此端点输出 snake_case 列名($queryRaw 原始行形态,web 前端依赖)。
func handleLastMessages(c *gin.Context) {
	ids := parseStringArray(c.Query("userConversationIds"))
	if len(ids) == 0 {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{}})
		return
	}
	// 越权防护(问题 08):只查询当前用户实际属于的会话。
	allowed, err := service.MemberConversationIDs(c.Request.Context(), CurrentUser(c).ID, ids)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话列表失败"})
		return
	}
	if len(allowed) == 0 {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{}})
		return
	}
	msgs, err := chatSvc.LastMessages(c.Request.Context(), allowed)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "获取会话列表失败"})
		return
	}
	out := map[string]gin.H{}
	for _, row := range msgs {
		convID := row.ConversationID
		out[convID] = gin.H{
			"conversation_id": convID,
			"id":              row.ID,
			"sender_id":       row.SenderID,
			"seq":             row.Seq,
			"client_msg_id":   row.ClientMsgID,
			"content":         row.Content,
			"type":            row.Type,
			"status":          row.Status,
			"mentions":        row.Mentions,
			"is_edited":       row.IsEdited,
			"is_deleted":      row.IsDeleted,
			"extra":           row.Extra,
			"file_info":       row.FileInfo,
			"edit_history":    row.EditHistory,
			"timestamp":       row.Timestamp,
			"created_at":      row.CreatedAt,
			"updated_at":      row.UpdatedAt,
		}
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": out})
}

// parseStringArray 解析 query 里的 JSON 字符串数组(userConversationIds)。
func parseStringArray(raw string) []string {
	var arr []string
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return nil
	}
	return arr
}
