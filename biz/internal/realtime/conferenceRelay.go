package realtime

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/service"
)

// parseAnyID 把 number / 字符串形态的用户 id 统一解析成正整数。
// (仓库有过 Go string 字段收 JSON number 导致静默失败的教训,会议信令统一宽松解析。)
func parseAnyID(raw json.RawMessage) int64 {
	if len(raw) == 0 {
		return 0
	}
	var n float64
	if err := json.Unmarshal(raw, &n); err == nil {
		return int64(n)
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		v, _ := strconv.ParseInt(s, 10, 64)
		return v
	}
	return 0
}

// conferenceRelay.go: 群聊多人会议的控制面信令。
//
// 职责边界(媒体面 = SFU / LiveKit):
//   - biz 只维护"房间/参与者/邀请/权限",并为每个参与者签发短期 LiveKit 令牌;
//   - SDP/ICE/分层转发/订阅全部由 LiveKit 处理,服务端不接触媒体;
//   - 鉴权:发起/加入必须是对应会话成员;令牌按房间 + 角色最小授权。
//
// 事件集:
//   C→S  conf:start / conf:join / conf:leave / conf:end
//        conf:media-state / conf:invite / conf:query
//   S→C  conf:started / conf:exists / conf:joined(含 livekitUrl+token)/ conf:ring
//        conf:peer-joined / conf:peer-left / conf:peer-state / conf:ended
//        conf:room-state / conf:error

func confError(msg string) UplinkResult {
	return UplinkResult{Status: 200, Body: map[string]any{"type": "conf:error", "message": msg}}
}

func confOK(typ string, data any) UplinkResult {
	return UplinkResult{Status: 200, Body: map[string]any{"type": typ, "data": data}}
}

// confRoomPayload 统一的房间快照:参与者列表 + 元信息。
func confRoomPayload(c *service.Conference, selfID int64) map[string]any {
	parts := make([]map[string]any, 0, len(c.Participants))
	for _, p := range c.Participants {
		parts = append(parts, map[string]any{
			"user":       p.User,
			"joinedAt":   p.JoinedAt,
			"audioMuted": p.AudioMuted,
			"videoOff":   p.VideoOff,
		})
	}
	return map[string]any{
		"roomId":         c.RoomID,
		"conversationId": c.ConversationID,
		"hostId":         c.HostID,
		"mediaType":      c.MediaType,
		"epoch":          c.Epoch,
		"participants":   parts,
		"selfId":         selfID,
	}
}

// confDisplayName 参与者在 LiveKit 侧展示名:昵称优先,其次用户名,最后 id。
func confDisplayName(u service.ConfUser) string {
	if u.Nickname != "" {
		return u.Nickname
	}
	if u.Username != "" {
		return u.Username
	}
	return strconv.FormatInt(u.ID, 10)
}

// confPayloadWithMedia 房间快照 + SFU 接入信息(url/token)。
// 媒体走 LiveKit 后,客户端不再需要服务端转发 SDP/ICE。
func confPayloadWithMedia(c *service.Conference, selfID int64, u service.ConfUser) (map[string]any, error) {
	token, err := service.IssueLiveKitToken(selfID, confDisplayName(u), c.RoomID)
	if err != nil {
		return nil, err
	}
	payload := confRoomPayload(c, selfID)
	payload["livekitUrl"] = service.LiveKitSettings().URL
	payload["token"] = token
	return payload, nil
}

// confParticipant 用网关注入的身份构造参与者,展示信息取客户端上报(仅 UI 用途)。
func confParticipant(uctx UplinkContext, u service.ConfUser) service.ConferenceParticipant {
	u.ID = uctx.UserID // 身份以网关为准,客户端字段只做展示
	return service.ConferenceParticipant{
		User:     u,
		DeviceID: uctx.DeviceID,
		JoinedAt: time.Now().UnixMilli(),
	}
}

// pushToParticipants 把同一帧投给房间内除 exclude 外的所有人。
func pushToParticipants(ctx context.Context, c *service.Conference, exclude int64, typ string, data any) {
	for _, p := range c.Participants {
		if p.User.ID == exclude {
			continue
		}
		_ = service.PublishDownlink(ctx, p.User.ID, typ, data, nil)
	}
}

// onlineConversationMembers 返回群内在线的成员 id(用于"会议进行中"状态广播)。
func onlineConversationMembers(ctx context.Context, conversationID string) []int64 {
	members, err := service.GetConversationMembers(ctx, conversationID, 0)
	if err != nil {
		return nil
	}
	online, _ := service.FilterOnline(ctx, members)
	ids := make([]int64, 0, len(online))
	for uid := range online {
		ids = append(ids, uid)
	}
	return ids
}

// broadcastConfRoomState 把"群内进行中会议"摘要广播给在线群成员。
// 注意:这不是邀请——不弹窗、不打断,只驱动群头角标/左下角会议胶囊。
func broadcastConfRoomState(ctx context.Context, c *service.Conference) {
	if c == nil || c.ConversationID == "" {
		return
	}
	ids := onlineConversationMembers(ctx, c.ConversationID)
	if len(ids) == 0 {
		return
	}
	service.FanoutDownlink(ctx, ids, "conf:room-state", map[string]any{
		"conversationId":   c.ConversationID,
		"active":           c.Status == service.ConfStatusActive,
		"roomId":           c.RoomID,
		"mediaType":        c.MediaType,
		"hostId":           c.HostID,
		"participantCount": len(c.Participants),
	})
}

// broadcastConfEndedState 会议结束/房间回收:通知在线群成员把胶囊/角标置为 inactive。
func broadcastConfEndedState(ctx context.Context, conversationID string) {
	if conversationID == "" {
		return
	}
	ids := onlineConversationMembers(ctx, conversationID)
	if len(ids) == 0 {
		return
	}
	service.FanoutDownlink(ctx, ids, "conf:room-state", map[string]any{
		"conversationId": conversationID,
		"active":         false,
	})
}

// conferenceRecordText 会议消息的兜底正文(客户端会按 extra 本地化,正文用于旧客户端/API 预览)。
func conferenceRecordText(mediaType, event, reason string) string {
	label := "视频会议"
	if mediaType == service.ConfMediaVoice {
		label = "语音会议"
	}
	switch event {
	case "started":
		return "发起了" + label
	case "ended":
		if reason == "empty" {
			return label + "已结束"
		}
		return "结束了" + label
	default:
		return label
	}
}

// persistConferenceRecord 把会议发起/结束写成一条群消息(sender=主持人)。
// 这样会话列表按最后消息时间自然置顶,且群内留下可回看的会议记录。
// 失败只记日志,不阻断会议控制面。
func persistConferenceRecord(ctx context.Context, room *service.Conference, event, reason string) {
	if room == nil || room.ConversationID == "" || room.HostID <= 0 {
		return
	}
	extra := map[string]any{
		"conferenceEvent": event,
		"conferenceId":    room.RoomID,
		"mediaType":       room.MediaType,
		"hostId":          room.HostID,
	}
	if event == "ended" {
		duration := (time.Now().UnixMilli() - room.CreatedAt) / 1000
		if duration < 0 {
			duration = 0
		}
		extra["durationSeconds"] = duration
		if reason != "" {
			extra["reason"] = reason
		}
	}
	raw, _ := json.Marshal(extra)
	_, err := service.PersistAndBroadcastMessage(ctx, service.PersistMessageInput{
		ConversationID: room.ConversationID,
		SenderID:       room.HostID,
		ClientMsgID:    fmt.Sprintf("conf-%s-%s", event, room.RoomID),
		Content:        conferenceRecordText(room.MediaType, event, reason),
		Type:           "conference",
		Extra:          raw,
	})
	if err != nil {
		slog.Warn("会议消息写入失败", "room", room.RoomID, "event", event, "err", err)
	}
}

// HandleConferenceEvent 处理一条会议上行帧。
func HandleConferenceEvent(ctx context.Context, eventType string, uctx UplinkContext, data json.RawMessage) UplinkResult {
	switch eventType {
	case "conf:start":
		{
			metrics.CallEventsTotal.WithLabelValues("conf_start").Inc()
			var in struct {
				ConversationID string           `json:"conversationId"`
				MediaType      string           `json:"mediaType"`
				User           service.ConfUser `json:"user"`
			}
			if err := json.Unmarshal(data, &in); err != nil {
				return confError("会议参数非法")
			}
			if !strings.HasPrefix(in.ConversationID, "group_") {
				return confError("多人会议暂只支持群聊")
			}
			if in.MediaType != service.ConfMediaVoice && in.MediaType != service.ConfMediaVideo {
				in.MediaType = service.ConfMediaVideo
			}
			member, err := service.IsConversationMember(ctx, uctx.UserID, in.ConversationID)
			if err != nil {
				return confError("会议创建失败")
			}
			if !member {
				return confError("你不在该群聊中")
			}
			// 忙线拦截:1v1 通话中 / 已在其它会议中,不允许再发起。
			if callID, _ := service.GetUserCall(ctx, uctx.UserID); callID != "" {
				return confError("通话中,无法发起会议")
			}
			if service.UserInActiveConference(ctx, uctx.UserID) {
				return confError("你已在会议中")
			}

			host := confParticipant(uctx, in.User)
			room := service.NewConference(in.ConversationID, host.User, host.DeviceID, in.MediaType)
			existing, created, err := service.CreateConference(ctx, room)
			if err != nil {
				return confError("会议创建失败")
			}
			if !created {
				// 该群已有进行中的会议:让发起方直接加入,避免"两个并行会议"。
				return confOK("conf:exists", map[string]any{
					"roomId":         existing.RoomID,
					"conversationId": existing.ConversationID,
				})
			}

			payload, err := confPayloadWithMedia(room, uctx.UserID, host.User)
			if err != nil {
				return confError("媒体令牌签发失败")
			}
			// 会议发起 = 一条群消息:会话活跃时间/列表预览/历史记录都由正常消息链路负责。
			persistConferenceRecord(ctx, room, "started", "")
			// 不主动邀请/振铃:只广播"会议进行中"状态,其他人通过群聊左下角胶囊自行加入。
			broadcastConfRoomState(ctx, room)
			return confOK("conf:started", payload)
		}

	case "conf:join":
		{
			metrics.CallEventsTotal.WithLabelValues("conf_join").Inc()
			var in struct {
				RoomID string           `json:"roomId"`
				User   service.ConfUser `json:"user"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.RoomID == "" {
				return confError("会议参数非法")
			}
			room, err := service.GetConference(ctx, in.RoomID)
			if err != nil {
				return confError("会议加入失败")
			}
			if room == nil || room.Status != service.ConfStatusActive {
				return confError("会议已结束")
			}
			member, err := service.IsConversationMember(ctx, uctx.UserID, room.ConversationID)
			if err != nil {
				return confError("会议加入失败")
			}
			if !member {
				return confError("你不在该群聊中")
			}
			// 已在其它会议:拒绝(同一会议重复 join 是幂等的,用于重连/换设备)。
			if curRoom, _ := service.GetUserConference(ctx, uctx.UserID); curRoom != "" && curRoom != in.RoomID {
				if cur, _ := service.GetConference(ctx, curRoom); cur != nil && cur.Status == service.ConfStatusActive {
					return confError("你已在其他会议中")
				}
			}

			p := confParticipant(uctx, in.User)
			updated, reason, err := service.JoinConference(ctx, in.RoomID, p)
			if err != nil {
				return confError("会议加入失败")
			}
			switch reason {
			case "not_found", "ended":
				return confError("会议已结束")
			case "full":
				return confError("会议人数已满(视频最多 16 人 / 语音最多 30 人)")
			}
			payload, err := confPayloadWithMedia(updated, uctx.UserID, p.User)
			if err != nil {
				return confError("媒体令牌签发失败")
			}
			pushToParticipants(ctx, updated, uctx.UserID, "conf:peer-joined", map[string]any{
				"roomId":       updated.RoomID,
				"participant":  map[string]any{"user": p.User, "joinedAt": p.JoinedAt, "audioMuted": false, "videoOff": false},
				"participants": confRoomPayload(updated, uctx.UserID)["participants"],
				"epoch":        updated.Epoch,
			})
			// 刷新群内胶囊人数(未入会成员也能实时看到)
			broadcastConfRoomState(ctx, updated)
			return confOK("conf:joined", payload)
		}

	case "conf:leave":
		{
			metrics.CallEventsTotal.WithLabelValues("conf_leave").Inc()
			var in struct {
				RoomID string `json:"roomId"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.RoomID == "" {
				return UplinkResult{Status: 204}
			}
			// 先取房间快照:最后一人离开时房间键会被删除,拿不到 conversationId。
			room, _ := service.GetConference(ctx, in.RoomID)
			updated, empty, err := service.LeaveConference(ctx, in.RoomID, uctx.UserID, uctx.DeviceID)
			if err != nil || updated == nil {
				if empty && room != nil {
					persistConferenceRecord(ctx, room, "ended", "empty")
					broadcastConfEndedState(ctx, room.ConversationID)
				}
				return UplinkResult{Status: 204}
			}
			pushToParticipants(ctx, updated, uctx.UserID, "conf:peer-left", map[string]any{
				"roomId":       updated.RoomID,
				"userId":       uctx.UserID,
				"participants": confRoomPayload(updated, uctx.UserID)["participants"],
				"epoch":        updated.Epoch,
			})
			broadcastConfRoomState(ctx, updated)
			return UplinkResult{Status: 204}
		}

	case "conf:end":
		{
			metrics.CallEventsTotal.WithLabelValues("conf_end").Inc()
			var in struct {
				RoomID string `json:"roomId"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.RoomID == "" {
				return confError("会议参数非法")
			}
			room, err := service.GetConference(ctx, in.RoomID)
			if err != nil || room == nil {
				return UplinkResult{Status: 204}
			}
			if room.HostID != uctx.UserID {
				return confError("只有主持人可以结束会议")
			}
			ended, err := service.EndConference(ctx, in.RoomID)
			if err != nil {
				return confError("结束会议失败")
			}
			if ended != nil {
				persistConferenceRecord(ctx, ended, "ended", "host-ended")
				pushToParticipants(ctx, ended, 0, "conf:ended", map[string]any{
					"roomId": ended.RoomID,
					"reason": "host-ended",
				})
				// 未入会成员:清掉群头角标/左下角胶囊
				broadcastConfEndedState(ctx, ended.ConversationID)
			}
			return UplinkResult{Status: 204}
		}

	case "conf:media-state":
		{
			var in struct {
				RoomID     string `json:"roomId"`
				AudioMuted bool   `json:"audioMuted"`
				VideoOff   bool   `json:"videoOff"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.RoomID == "" {
				return UplinkResult{Status: 204}
			}
			room, err := service.UpdateConfMediaState(ctx, in.RoomID, uctx.UserID, in.AudioMuted, in.VideoOff)
			if err != nil || room == nil {
				return UplinkResult{Status: 204}
			}
			pushToParticipants(ctx, room, uctx.UserID, "conf:peer-state", map[string]any{
				"roomId":     in.RoomID,
				"userId":     uctx.UserID,
				"audioMuted": in.AudioMuted,
				"videoOff":   in.VideoOff,
			})
			return UplinkResult{Status: 204}
		}

	case "conf:invite":
		{
			var in struct {
				RoomID  string            `json:"roomId"`
				UserIDs []json.RawMessage `json:"userIds"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.RoomID == "" {
				return confError("邀请参数非法")
			}
			room, err := service.GetConference(ctx, in.RoomID)
			if err != nil || room == nil || room.Status != service.ConfStatusActive {
				return confError("会议已结束")
			}
			if service.FindConfParticipant(room, uctx.UserID) == nil {
				return confError("你不在该会议中")
			}
			// 产品约定:不发邀请、不弹窗。这里只刷新一次"会议进行中"状态。
			broadcastConfRoomState(ctx, room)
			return UplinkResult{Status: 204}
		}

	case "conf:query":
		{
			var in struct {
				ConversationID string `json:"conversationId"`
			}
			if err := json.Unmarshal(data, &in); err != nil || in.ConversationID == "" {
				return confError("参数非法")
			}
			member, err := service.IsConversationMember(ctx, uctx.UserID, in.ConversationID)
			if err != nil || !member {
				return confOK("conf:room-state", map[string]any{"conversationId": in.ConversationID, "active": false})
			}
			room, err := service.GetActiveConference(ctx, in.ConversationID)
			if err != nil || room == nil {
				return confOK("conf:room-state", map[string]any{"conversationId": in.ConversationID, "active": false})
			}
			return confOK("conf:room-state", map[string]any{
				"conversationId":   in.ConversationID,
				"active":           true,
				"roomId":           room.RoomID,
				"mediaType":        room.MediaType,
				"hostId":           room.HostID,
				"participantCount": len(room.Participants),
			})
		}

	default:
		return confError("不支持的会议事件: " + eventType)
	}
}

// HandleConferenceDisconnect 设备断连时把该设备从会议中摘除,并通知其余参与者。
// 与 1v1 的 grace 重连不同,会议是"多人在场"场景:一人掉线不应阻塞其他人,
// 因此直接移除(客户端重连后可重新 join)。
func HandleConferenceDisconnect(ctx context.Context, userID int64, deviceID string) {
	roomID, err := service.GetUserConference(ctx, userID)
	if err != nil || roomID == "" {
		return
	}
	room, _ := service.GetConference(ctx, roomID)
	updated, empty, err := service.LeaveConference(ctx, roomID, userID, deviceID)
	if err != nil || updated == nil {
		if empty && room != nil {
			persistConferenceRecord(ctx, room, "ended", "empty")
			broadcastConfEndedState(ctx, room.ConversationID)
		}
		return
	}
	pushToParticipants(ctx, updated, userID, "conf:peer-left", map[string]any{
		"roomId":       updated.RoomID,
		"userId":       userID,
		"participants": confRoomPayload(updated, userID)["participants"],
		"epoch":        updated.Epoch,
	})
	broadcastConfRoomState(ctx, updated)
}
