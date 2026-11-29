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

// handleActiveCall 活跃通话探测:读 call:user:<me> 忙线索引 → call:session 摘要。
// 返回 { call: null } 或摘要 { callId, callType, status, startTime, myRole, peerId }。
// 客户端按 status/myRole 恢复:ringing+callee → 恢复振铃;connected/reconnecting → 恢复通话并 rejoin。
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

// handleMissedCalls 未接来电列表(最新在前,最多 20 条)。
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
