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

// 【AV-55】把房间快照转成下发给前端的统一结构:参与者列表 + 元信息。
//
// 【执行流程】遍历房间 Participants,逐项提取 user(含 id/username/nickname/avatar)、joinedAt、
// audioMuted、videoOff 组成切片;再组装 roomId、conversationId、hostId、mediaType、epoch(房间版本号)、
// participants 与 selfId(查看者自己的 id,前端用于高亮)。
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

// 【AV-58】计算参与者在 LiveKit 侧的展示名:昵称优先,其次用户名,最后退回数字 id。
//
// 【执行流程】依次判空 Nickname → Username,都为空时把 ID 转成十进制字符串返回。
func confDisplayName(u service.ConfUser) string {
	if u.Nickname != "" {
		return u.Nickname
	}
	if u.Username != "" {
		return u.Username
	}
	return strconv.FormatInt(u.ID, 10)
}

// 【AV-30】在房间快照上附加 LiveKit 接入地址(url)与当前用户的短期令牌(token)。
//
// 【执行流程】先调 IssueLiveKitToken(见 AV-32)用 selfID、展示名(confDisplayName)、房间 roomId 签令牌,
// 失败直接返回 err;再 confRoomPayload 生成房间快照,补上 livekitUrl(LiveKitSettings().URL)和 token 返回。
// 媒体走 LiveKit 后客户端不再需要服务端转发 SDP/ICE。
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

// 【AV-57】用网关注入的身份构造会议参与者条目,客户端上报的 user 仅做展示信息。
//
// 【执行流程】强制把 u.ID 覆盖为 uctx.UserID(身份以网关为准,不信客户端上报),JoinedAt 取当前毫秒时间,
// DeviceID 取网关注入设备 id,返回 ConferenceParticipant(AudioMuted/VideoOff 默认 false)。
func confParticipant(uctx UplinkContext, u service.ConfUser) service.ConferenceParticipant {
	u.ID = uctx.UserID // 身份以网关为准,客户端字段只做展示
	return service.ConferenceParticipant{
		User:     u,
		DeviceID: uctx.DeviceID,
		JoinedAt: time.Now().UnixMilli(),
	}
}

// 【AV-56】把同一帧投给房间内除 exclude 以外的所有参与者。
//
// 【执行流程】遍历房间 Participants,跳过 User.ID==exclude 的项,其余逐个调 PublishDownlink 下发该帧,
// 投递错误忽略(控制面尽力通知)。
func pushToParticipants(ctx context.Context, c *service.Conference, exclude int64, typ string, data any) {
	for _, p := range c.Participants {
		if p.User.ID == exclude {
			continue
		}
		_ = service.PublishDownlink(ctx, p.User.ID, typ, data, nil)
	}
}

// 【AV-35】取群聊全体成员并筛出当前在线的用户 id 列表。
//
// 【执行流程】先 GetConversationMembers 取全会话成员,出错返回 nil;再调 FilterOnline 筛出在线成员集合,
// 把集合 key(用户 id)转成切片返回。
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

// 【AV-34】把"群内进行中会议"摘要扇出给群内在线成员。
//
// 【执行流程】房间或会话 id 为空直接返回;onlineConversationMembers(见 AV-35)取在线群成员 id,为空返回;
// 调 FanoutDownlink 扇出(把同一帧投给一批用户:能直发的直接发,其余一次管道发布兜底)conf:room-state,
// 数据含 conversationId/active/roomId/mediaType/hostId/participantCount。注意这不是邀请:不弹窗不打断,
// 只驱动群头角标/左下角会议胶囊。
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

// 【AV-36】会议结束或房间回收后,向在线群成员广播 active=false 让客户端把胶囊/角标置为 inactive。
//
// 【执行流程】会话 id 为空返回;onlineConversationMembers 取在线群成员,为空返回;
// 调 FanoutDownlink 扇出 conf:room-state,载荷只有 conversationId 与 active=false。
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

// conferenceRecordText 会议消息的兜底正文(客户端按 extra 本地化,正文用于 API/会话列表预览)。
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

// 【AV-33】把会议发起/结束事件写成一条会议类型(type=conference)群消息,发送者为主持人。
//
// 【执行流程】房间/会话/主持人缺失直接返回;extra 写入 conferenceEvent、conferenceId、mediaType、hostId,
// ended 事件再补 durationSeconds(当前毫秒时间-CreatedAt 换算成秒,负值归零)与 reason;正文由 conferenceRecordText 生成;
// 调 PersistAndBroadcastMessage 落库并广播,clientMsgId=conf-<event>-<roomId> 保证幂等(重复执行不会重复落消息)。
// 失败只打日志,不阻断会议控制面;群消息让会话列表按最后消息时间自然置顶,且留下可回看的会议记录。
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

// 【AV-26】按 eventType 把一条会议上行帧分发到 conf:* 对应处理分支。
//
// 【执行流程】switch eventType 进入 conf:start/join/leave/end/media-state/invite/query 分支
// (各分支上方有各自 AV 编号,按编号往下读),其他事件回 conf:error;身份取自网关 uctx,帧内 user 字段只当展示用。
func HandleConferenceEvent(ctx context.Context, eventType string, uctx UplinkContext, data json.RawMessage) UplinkResult {
	switch eventType {
	case "conf:start":
		{
			// 【AV-27】发起群会议:校验群聊与成员/忙线,创建唯一活跃会议,签发媒体令牌并写会议消息、广播状态。
			//
			// 【执行流程】解析参数并要求会话 id 以 group_ 开头、媒体类型缺省 video;校验发起者是群成员,
			// 且不在 1v1 通话或其它会议中(忙线互斥)。然后 NewConference(见 AV-28)构造房间、CreateConference(见 AV-29)
			// 用 SetNX 抢占会话索引:失败说明已有活跃会议,回 conf:exists(带已有 roomId)让客户端转入加入;
			// 创建成功后 confPayloadWithMedia(见 AV-30)签发 LiveKit 令牌与 url,persistConferenceRecord 写群消息,
			// broadcastConfRoomState 广播"会议进行中",最后回 conf:started + 房间快照与媒体接入信息。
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
			// 【AV-37】加入群会议:校验活跃/群成员/是否在别处开会,原子加入后通知其他人并刷新会议状态。
			//
			// 【执行流程】解 roomId 读房间,不存在或非 active 回"会议已结束";校验是群成员后检查用户是否在别的
			// 活跃会议中(同一会议重复 join 是幂等的,用于重连/换设备);confParticipant 构造参与者(见 AV-57),
			// JoinConference(见 AV-39)原子加入:失败按 reason 回"会议已结束"/"人数已满";成功后 confPayloadWithMedia
			// 签发令牌,向除自己外参与者推 conf:peer-joined(带最新参与者列表与 epoch),广播 conf:room-state 刷胶囊人数,
			// 最后回 conf:joined(含 livekitUrl+token)。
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
			// 【AV-40】离开群会议:按 userID+deviceID 移除参与者,通知他人并刷新状态,最后一人离开则回收房间。
			//
			// 【执行流程】解 roomId(非法或为空直接回 204);先 GetConference 取房间快照(最后一人离开时房间键会被删,
			// 之后再读就拿不到 conversationId 了);调 LeaveConference(见 AV-42):返回 nil 且 empty=true 说明空房已回收,
			// 用快照写一条 ended(empty) 会议消息并广播 active=false;正常移除则向剩余参与者推 conf:peer-left
			// (带最新参与者列表与 epoch)再广播 room-state,最后统一回 204。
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
			// 【AV-43】结束群会议:校验主持人身份后回收房间,写会议结束消息并通知所有参与者与群成员。
			//
			// 【执行流程】解 roomId 读房间,不存在直接回 204;校验 room.HostID==当前用户,否则回"只有主持人可以结束会议";
			// 调 EndConference(见 AV-44)删全部 Redis 键并拿到 Status=ended、Epoch+1 的快照;存在则 persistConferenceRecord
			// 写结束消息、pushToParticipants 给全部参与者推 conf:ended(reason=host-ended),再 broadcastConfEndedState
			// 给未入会成员清角标;最后回 204。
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
			// 【AV-45】同步参与者的静音/关摄像头状态并转发给房间内其他人。
			//
			// 【执行流程】解 roomId/audioMuted/videoOff,参数非法或为空回 204;调 UpdateConfMediaState(见 AV-46)
			// 写回快照,失败或找不到人回 204;成功则 pushToParticipants 向除自己外所有人推 conf:peer-state;回 204。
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
			// 【AV-47】处理会议内邀请事件:按产品约定不弹窗、不发邀请,只校验成员后刷新一次房间状态。
			//
			// 【执行流程】解 roomId(非法回 conf:error),读房间确认 active 否则回"会议已结束";
			// FindConfParticipant 校验当前用户在会议中(不在回"你不在该会议中");最后 broadcastConfRoomState 广播一次
			// 会议进行中状态,回 204。帧里的 userIds 字段并不使用。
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
			// 【AV-48】查询某会话当前是否有活跃会议,返回 conf:room-state 摘要供客户端渲染胶囊/角标。
			//
			// 【执行流程】解 conversationId(非法回 conf:error);校验当前用户是会话成员且查得到 GetActiveConference 活跃房间,
			// 任一条件不满足都回 active=false;存在则回 active=true 及 roomId/mediaType/hostId/participantCount。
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

// 【AV-49】设备断连时把该设备从会议摘除并通知其余参与者(多人场景不设 grace 宽限)。
//
// 【执行流程】先 GetUserConference 读用户所在 roomId,没有返回;取房间快照后 LeaveConference 按 userID+deviceID 移除:
// 若返回 nil 且 empty=true 说明最后一人掉线房间已回收,用快照写 ended(empty) 会议消息并广播结束态后返回;
// 正常移除则给其余参与者推 conf:peer-left(带参与者列表与 epoch),再广播 conf:room-state。
// 与 1v1 的 grace 重连不同,会议是多人在场场景:一人掉线不应阻塞其他人,客户端重连后重新 join 即可。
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
