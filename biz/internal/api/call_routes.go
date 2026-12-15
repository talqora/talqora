package api

import (
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/service"
)

// mountCallRoutes 挂载 /call 面(呼叫可达性):活跃会话探测 + 未接来电。
// 供客户端回前台 resync 时恢复「振铃/通话中」界面与「未接来电」提示。
func mountCallRoutes(r *gin.Engine) {
	g := r.Group("/call")
	g.GET("/active", AuthenticateToken(), handleActiveCall)
	g.GET("/missed", AuthenticateToken(), handleMissedCalls)
}

// 【AV-24】客户端回前台时探测当前活跃通话,返回通话摘要供前端恢复界面。
//
// 【执行流程】先取当前登录用户(未登录回 401);读 call:user:<me> 忙线索引,没有通话回 {call:null};
// 有索引则读 call:session:<callId> 会话快照,会话不存在同样回 null;存在时按当前用户是主叫还是被叫
// 计算 myRole 与 peerId,startTime 为空时输出 null,最后返回 callId/callType/status/startTime/myRole/peerId。
// 前端据此恢复:ringing+callee 恢复振铃,connected/reconnecting 恢复通话并发 call:rejoin。
func handleActiveCall(c *gin.Context) {
	user := CurrentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "未登录"})
		return
	}
	ctx := c.Request.Context()
	callID, err := service.GetUserCall(ctx, user.ID)
	if err != nil {
		serverError(c)
		return
	}
	if callID == "" {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"call": nil}})
		return
	}
	s, err := service.GetCallSession(ctx, callID)
	if err != nil {
		serverError(c)
		return
	}
	if s == nil {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"call": nil}})
		return
	}
	myRole := "callee"
	peerID := s.CallerID
	if user.ID == s.CallerID {
		myRole = "caller"
		peerID = s.CalleeID
	}
	var startTime any
	if s.StartTime != nil {
		startTime = *s.StartTime
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"call": gin.H{
		"callId":    s.CallID,
		"callType":  s.CallType,
		"status":    s.Status,
		"startTime": startTime,
		"myRole":    myRole,
		"peerId":    peerID,
	}}})
}

// 【AV-25】客户端回前台时拉取未接来电列表(最多 20 条)。
//
// 【执行流程】先取当前登录用户(未登录回 401);调 ListMissedCalls(见 AV-23)读 call:missed:<uid> 队列,
// 逐条 json.Unmarshal 成 JSON 对象放入数组(解析失败的条目跳过),最后返回 {missed:[...]};出错走 serverError。
func handleMissedCalls(c *gin.Context) {
	user := CurrentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, gin.H{"success": false, "message": "未登录"})
		return
	}
	raw, err := service.ListMissedCalls(c.Request.Context(), user.ID)
	if err != nil {
		serverError(c)
		return
	}
	missed := make([]any, 0, len(raw))
	for _, b := range raw {
		var v any
		if err := json.Unmarshal(b, &v); err == nil {
			missed = append(missed, v)
		}
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"missed": missed}})
}
