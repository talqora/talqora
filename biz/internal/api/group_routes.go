package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/repo"
	"github.com/our-chat/biz/internal/service"
)

var groupSvc = service.NewGroupService(repo.NewGroupRepo())

// mountGroupRoutes 挂载 /group:建群、群资料、改名、加人、群 Agent 邀请/移出/列表。
func mountGroupRoutes(r *gin.Engine) {
	g := r.Group("/group", AuthenticateToken())
	g.POST("/create", handleGroupCreate)
	g.GET("/info", handleGroupInfo)
	g.PUT("/rename", handleGroupRename)
	g.POST("/addMembers", handleGroupAddMembers)
	g.PUT("/nickname", handleGroupNickname)
	g.POST("/agents/invite", handleGroupAgentInvite)
	g.POST("/agents/remove", handleGroupAgentRemove)
	g.GET("/agents", handleGroupAgentsList)
}

func handleGroupCreate(c *gin.Context) {
	var body struct {
		Name      string  `json:"name"`
		UserID    string  `json:"userId"`
		MemberIDs []int64 `json:"memberIds"`
	}
	_ = c.ShouldBindJSON(&body)
	if strconvFormatInt(CurrentUser(c).ID) != body.UserID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权代替他人建群"})
		return
	}
	gid, convID, err := groupSvc.CreateGroup(c.Request.Context(), CurrentUser(c).ID, body.MemberIDs, body.Name)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrGroupEmpty):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请至少选择一位成员"})
		case errors.Is(err, service.ErrGroupTooMany):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "群成员超过上限"})
		case errors.Is(err, service.ErrBotNotAllowed):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "不能直接添加 Agent，请使用 Agent 邀请接口"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "建群失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true, "message": "建群成功",
		"data": gin.H{"groupId": gid, "conversationId": convID},
	})
}

func handleGroupInfo(c *gin.Context) {
	gid, _ := strconv.ParseInt(c.Query("groupId"), 10, 64)
	if gid <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少 groupId"})
		return
	}
	info, members, err := groupSvc.Info(c.Request.Context(), CurrentUser(c).ID, gid)
	if err != nil {
		if errors.Is(err, service.ErrForbidden) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "非群成员无权查看"})
			return
		}
		c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "群不存在"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"id": info.ID, "name": info.Name, "avatar": info.Avatar,
		"ownerId": info.OwnerID, "memberCount": info.MemberCount, "members": members,
	}})
}

func handleGroupRename(c *gin.Context) {
	var body struct {
		GroupID int64  `json:"groupId"`
		UserID  string `json:"userId"`
		Name    string `json:"name"`
	}
	_ = c.ShouldBindJSON(&body)
	if strconvFormatInt(CurrentUser(c).ID) != body.UserID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权修改他人群"})
		return
	}
	if err := groupSvc.Rename(c.Request.Context(), CurrentUser(c).ID, body.GroupID, body.Name); err != nil {
		if errors.Is(err, service.ErrForbidden) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "仅群主可修改群名"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "修改失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

func handleGroupAddMembers(c *gin.Context) {
	var body struct {
		GroupID   int64   `json:"groupId"`
		UserID    string  `json:"userId"`
		MemberIDs []int64 `json:"memberIds"`
	}
	_ = c.ShouldBindJSON(&body)
	if strconvFormatInt(CurrentUser(c).ID) != body.UserID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权操作他人群"})
		return
	}
	if err := groupSvc.AddMembers(c.Request.Context(), CurrentUser(c).ID, body.GroupID, body.MemberIDs); err != nil {
		if errors.Is(err, service.ErrForbidden) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "仅群主可加人"})
			return
		}
		if errors.Is(err, service.ErrBotNotAllowed) {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "不能直接添加 Agent，请使用 Agent 邀请接口"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "添加失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// handleGroupNickname 设置「我在本群的昵称」。
func handleGroupNickname(c *gin.Context) {
	var body struct {
		GroupID  int64  `json:"groupId"`
		UserID   string `json:"userId"`
		Nickname string `json:"nickname"`
	}
	_ = c.ShouldBindJSON(&body)
	if strconvFormatInt(CurrentUser(c).ID) != body.UserID {
		c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权修改他人昵称"})
		return
	}
	if err := groupSvc.SetMyNickname(c.Request.Context(), CurrentUser(c).ID, body.GroupID, body.Nickname); err != nil {
		if errors.Is(err, service.ErrForbidden) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "非群成员"})
			return
		}
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "设置昵称失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// ==================== 群内 Agent 成员(用户自建 Agent 邀请入口) ====================

// groupAgentInviteBody 邀请 Agent 进群入参。
type groupAgentInviteBody struct {
	GroupID int64 `json:"groupId"`
	AgentID int64 `json:"agentId"`
}

// 【AG-23】用户 HTTP 入口:邀请自己创建的 Agent 进群。
//
// 【执行流程】解析 JSON 的 groupId/agentId 后调 service.InviteAgentToGroup(见 AG-24),
// 按错误回 400(参数非法)、403(无权限:非群成员或不是 Agent 所有者)、
// 404(Agent 不存在/身份已注销)或 500,成功返回 botUserId 与 conversationId。
func handleGroupAgentInvite(c *gin.Context) {
	var body groupAgentInviteBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	res, err := service.InviteAgentToGroup(c.Request.Context(), CurrentUser(c).ID, body.GroupID, body.AgentID)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrInvalidAgentInput):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, service.ErrForbidden):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权限邀请该 Agent 进群"})
		case errors.Is(err, service.ErrAgentNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "Agent 不存在"})
		case errors.Is(err, service.ErrBotNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "Agent 身份不存在或已注销"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "邀请 Agent 进群失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"botUserId":      res.BotUserID,
			"conversationId": res.ConversationID,
		},
	})
}

// groupAgentRemoveBody 移出 Agent 入参(agentId 或 botUserId 二选一)。
type groupAgentRemoveBody struct {
	GroupID   int64 `json:"groupId"`
	AgentID   int64 `json:"agentId"`
	BotUserID int64 `json:"botUserId"`
}

// 【AG-25】用户 HTTP 入口:把 Agent 移出群。
//
// 【执行流程】解析 JSON 的 groupId 与 agentId/botUserId(二选一),调 service.RemoveAgentFromGroup(见 AG-26);
// 按错误回 400(参数非法)、403(无权移除)、404(Agent 或群不存在)或 500,成功回 {success:true}。
func handleGroupAgentRemove(c *gin.Context) {
	var body groupAgentRemoveBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "请求体格式错误"})
		return
	}
	err := service.RemoveAgentFromGroup(c.Request.Context(), CurrentUser(c).ID,
		body.GroupID, body.AgentID, body.BotUserID)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrInvalidAgentInput):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, service.ErrForbidden):
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "无权移除该 Agent"})
		case errors.Is(err, service.ErrAgentNotFound), errors.Is(err, service.ErrBotNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "Agent 不存在"})
		case errors.Is(err, repo.ErrNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": "群不存在"})
		default:
			c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "移除 Agent 失败"})
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// 【AG-28】用户 HTTP 入口:列出群内的 Agent 成员。
//
// 【执行流程】从 query 取 groupId(非正回 400),调 service.ListGroupAgents(见 AG-29);
// 非群成员回 403,其它错误回 500,成功把列表放在 data 返回。
func handleGroupAgentsList(c *gin.Context) {
	gid, _ := strconv.ParseInt(c.Query("groupId"), 10, 64)
	if gid <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "缺少 groupId"})
		return
	}
	list, err := service.ListGroupAgents(c.Request.Context(), CurrentUser(c).ID, gid)
	if err != nil {
		if errors.Is(err, service.ErrForbidden) {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "message": "非群成员无权查看"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"success": false, "message": "查询群内 Agent 失败"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": list})
}
