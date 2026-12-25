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

// callRelay.go:通话信令 + 断连 grace。
// 下行经 gw:downlink,按 targetDeviceId/exceptDeviceId 做设备级过滤。
//
// ===== AV 链路索引(按业务流程执行顺序) =====
// 入口:realtime/handleUplink.go:HandleUplink(IM-16)按帧 type 前缀把 call:* 转 AV-01、conf:* 转 AV-26。
// AV-01 realtime/callRelay.go:HandleCallEvent 按 eventType 把通话信令分发给 call:* 各分支
// AV-02 realtime/callRelay.go:HandleCallEvent call:start 校验发起与会议互斥,原子创建会话、下行 call:start、启动超时收场
// AV-03 service/call.go:tryCreateLua Lua 脚本原子完成"查被叫忙线→写会话与双方索引"
// AV-04 service/call.go:TryCreateSession 序列化会话并执行 tryCreateLua,返回是否抢锁成功
// AV-05 realtime/callRelay.go:HandleCallEvent call:start 超时定时 到点重读仍 ringing 则清会话、发 call:end、记未接来电
// AV-06 realtime/callRelay.go:missedPayload 拼未接来电载荷(callId/caller/callType/ts)
// AV-07 service/missedcall.go:RecordMissedCall 管道写 call:missed 列表并裁剪保留 20 条
// AV-08 realtime/callRelay.go:HandleCallEvent call:accept 标记接听,通知主叫并通知本端其他设备已处理
// AV-09 service/call.go:MarkAccepted ringing 置 connected,绑定接听设备与开始时间
// AV-10 realtime/callRelay.go:HandleCallEvent call:reject 清会话并把拒接通知主叫、其他设备
// AV-11 realtime/callRelay.go:HandleCallEvent call:end 清会话、ringing 挂断记未接,并给双方转发 call:end
// AV-12 realtime/callRelay.go:HandleCallEvent call:rejoin 重连方按角色恢复会话,向对端属主设备转发
// AV-13 service/call.go:MarkRejoined 更新重连方属主设备、恢复原状态、epoch+1 并续期索引 TTL
// AV-14 realtime/callRelay.go:HandleCallEvent call:ice 排除本设备后向双方转发 ICE 候选(不进邮箱)
// AV-15 realtime/callRelay.go:HandleDisconnect 设备断连先摘会议,再对 1v1 置 reconnecting 并通知对端
// AV-16 service/call.go:MarkReconnecting 校验掉线设备是否属主,记录 resumeStatus 并置 reconnecting、epoch+1
// AV-17 realtime/callRelay.go:HandleDisconnect grace 定时 宽限窗到点重读,状态与 epoch 未变则清会话并通知双方
// AV-18 service/call.go:ClearSession 删除会话键与双方忙线索引,返回被清理的会话
// AV-19 service/call.go:GetCallSession 读 call:session 键并反序列化会话
// AV-20 service/call.go:GetUserCall 读 call:user 键获取用户当前通话 id
// AV-21 service/missedcall.go:SetRingTimeout 用配置装配 ringing 超时时长
// AV-22 service/missedcall.go:RingTimeout 返回当前 ringing 超时时长
// AV-23 service/missedcall.go:ListMissedCalls 拉取未接来电列表(最多 20 条)
// AV-24 api/call_routes.go:handleActiveCall 回前台探测活跃通话并返回摘要
// AV-25 api/call_routes.go:handleMissedCalls 回前台拉取未接来电列表
// AV-26 realtime/conferenceRelay.go:HandleConferenceEvent 按 eventType 把会议信令分发给 conf:* 各分支
// AV-27 realtime/conferenceRelay.go:HandleConferenceEvent conf:start 校验群成员/忙线,创建会议、签令牌、写会议消息、广播状态
// AV-28 service/conference.go:NewConference 构造待创建房间对象(默认 active、epoch=1、主持人入列)
// AV-29 service/conference.go:CreateConference SetNX 保证同会话唯一活跃会议,再写房间与主持人索引
// AV-30 realtime/conferenceRelay.go:confPayloadWithMedia 拼房间快照并附加 LiveKit url 与短期令牌
// AV-31 service/livekit.go:LiveKitSettings 读取 LiveKit 配置并按 dev 缺省值兜底
// AV-32 service/livekit.go:IssueLiveKitToken 为参与者签发 15 分钟 HS256 JWT 令牌
// AV-33 realtime/conferenceRelay.go:persistConferenceRecord 把会议发起/结束写成一条会议类型群消息
// AV-34 realtime/conferenceRelay.go:broadcastConfRoomState 向在线群成员扇出进行中会议摘要
// AV-35 realtime/conferenceRelay.go:onlineConversationMembers 取群成员并筛出在线用户 id
// AV-36 realtime/conferenceRelay.go:broadcastConfEndedState 向在线群成员广播会议已结束(active=false)
// AV-37 realtime/conferenceRelay.go:HandleConferenceEvent conf:join 校验房间/成员/他会议,加入后通知他人并广播状态
// AV-38 service/conference.go:confJoinLua Lua 原子加入:校验状态与容量,更新或追加参与者并 epoch+1
// AV-39 service/conference.go:JoinConference 先读房间算容量上限,再执行 confJoinLua 并解析结果
// AV-40 realtime/conferenceRelay.go:HandleConferenceEvent conf:leave 按 userID+deviceID 离开,通知他人或回收空房
// AV-41 service/conference.go:confLeaveLua Lua 原子移除参与者,空房删除房间/会话/用户索引
// AV-42 service/conference.go:LeaveConference 读房间后执行 confLeaveLua,返回更新快照或 empty 标记
// AV-43 realtime/conferenceRelay.go:HandleConferenceEvent conf:end 校验主持人后结束会议,写消息并通知全员
// AV-44 service/conference.go:EndConference 回读房间快照,用管道删除房间键与会话/成员索引
// AV-45 realtime/conferenceRelay.go:HandleConferenceEvent conf:media-state 更新静音/关摄像头状态并转发他人
// AV-46 service/conference.go:UpdateConfMediaState 写回参与者静音/关摄像头字段并递增 epoch
// AV-47 realtime/conferenceRelay.go:HandleConferenceEvent conf:invite 校验成员后只刷新房间状态(不弹窗邀请)
// AV-48 realtime/conferenceRelay.go:HandleConferenceEvent conf:query 查询会话是否有活跃会议并返回房间摘要
// AV-49 realtime/conferenceRelay.go:HandleConferenceDisconnect 设备断连直接从会议摘除,空房则回收并广播结束
// AV-50 service/conference.go:GetConference 读 conf:room 键并反序列化房间
// AV-51 service/conference.go:GetActiveConference 经 conf:conv 索引读房间并校验 active
// AV-52 service/conference.go:GetUserConference 读 conf:user 索引获取用户所在房间 id
// AV-53 service/conference.go:UserInActiveConference 校验用户索引指向的房间确实处于 active
// AV-54 service/conference.go:FindConfParticipant 在房间快照里按 userID 查参与者
// AV-55 realtime/conferenceRelay.go:confRoomPayload 把房间快照转成对前端下发的参与者与元信息结构
// AV-56 realtime/conferenceRelay.go:pushToParticipants 把同一帧投给房间内除指定用户外的所有人
// AV-57 realtime/conferenceRelay.go:confParticipant 用网关身份构造参与者条目
// AV-58 realtime/conferenceRelay.go:confDisplayName 计算参与者展示名(昵称→用户名→id)

// 【AV-01】按 eventType 把一条通话信令上行帧分发到 call:* 对应处理分支。
//
// 【执行流程】先从 data 里取出 callId,再 switch eventType 进入 call:start/accept/reject/end/rejoin/ice
// 六个独立分支(各分支上方有各自 AV 编号,按编号往下读),不认识的事件类型回 400 message.error,
// 网关会把响应原样回投给发送方。身份取自网关注入的 uctx(UserID/DeviceID),不信任帧内自报字段。
func HandleCallEvent(ctx context.Context, eventType string, uctx UplinkContext, data json.RawMessage) UplinkResult {
	callID := jsonField(data, "callId")

	switch eventType {
	case "call:start":
		{
			// 【AV-02】校验发起参数与会议互斥,原子创建通话会话,给被叫下行 call:start 并启动超时收尾。
			//
			// 【执行流程】先校验 callId 与被叫 id,并查双方是否在活跃会议(会议占用媒体设备,与 1v1 互斥);
			// 再调 TryCreateSession 用 Lua 脚本原子抢"双方忙线索引 + 会话"锁,抢不到回 call:busy(只回主叫本设备)。
			// 抢锁成功后给被叫做下行投递 call:start —— 它是瞬态帧:被叫离线/后台时帧会先写进其设备邮箱,
			// 等设备重新上线 resume 时重放恢复振铃;最后起 goroutine(后台并发任务,不阻塞本次响应)做 ringing 超时。
			metrics.CallEventsTotal.WithLabelValues("start").Inc()
			calleeID, ok := parseID(jsonField(data, "to"))
			if callID == "" || !ok || calleeID <= 0 {
				return UplinkResult{Status: 400, Body: map[string]any{"type": "call:error", "message": "缺少 callId 或合法被叫"}}
			}
			callType := jsonField(data, "callType")
			if callType == "" {
				callType = "voice"
			}
			// 会议与 1v1 互斥:会议中不发起、不响铃(媒体设备与带宽都已被会议占用)。
			if service.UserInActiveConference(ctx, uctx.UserID) {
				return UplinkResult{Status: 200, Body: map[string]any{"type": "call:error", "message": "会议中,无法发起通话"}}
			}
			if service.UserInActiveConference(ctx, calleeID) {
				metrics.CallEventsTotal.WithLabelValues("busy").Inc()
				return UplinkResult{Status: 200, Body: map[string]any{"type": "call:busy", "data": map[string]any{"callId": callID}}}
			}
			created, err := service.TryCreateSession(ctx, &service.CallSession{
				CallID:       callID,
				CallerID:     uctx.UserID,
				CalleeID:     calleeID,
				CallType:     callType,
				Status:       "ringing",
				StartTime:    nil,
				CallerDevice: strPtr(uctx.DeviceID),
				CalleeDevice: nil,
				GraceEpoch:   0,
			})
			if err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			if !created {
				metrics.CallEventsTotal.WithLabelValues("busy").Inc()
				// 仅回主叫本设备,不打扰被叫
				return UplinkResult{Status: 200, Body: map[string]any{"type": "call:busy", "data": map[string]any{"callId": callID}}}
			}
			metrics.ActiveCalls.Inc()
			// call:start 是瞬态帧:被叫离线/后台时帧进其设备邮箱,归来 resume 重放恢复振铃。
			_ = service.PublishDownlink(ctx, calleeID, "call:start", rawJSON(data), nil)
			// 【AV-05】在后台等 ringing 超时,到点仍无人接听则收场并记录未接来电。
			//
			// 【执行流程】goroutine 睡满 RingTimeout() 后重读 Redis 会话:不存在或状态已不是 ringing
			// (说明已被接听/拒接/挂断)直接退出;仍 ringing 则 ClearSession 清会话与双方索引,
			// 给主叫、被叫各下发 call:end(reason=timeout),给被叫下发 call:missed 载荷(见 AV-06)并写入未接队列(见 AV-07)。
			// 重读会话用于防竞态,因此这里不需要额外 epoch 校验。
			callerPayload := rawJSON(data)
			go func() {
				time.Sleep(service.RingTimeout())
				cur, err := service.GetCallSession(context.Background(), callID)
				if err != nil || cur == nil || cur.Status != "ringing" {
					return
				}
				cleared, err := service.ClearSession(context.Background(), callID)
				if err != nil || cleared == nil {
					return
				}
				metrics.ActiveCalls.Dec()
				endPayload := map[string]any{"callId": callID, "reason": "timeout"}
				_ = service.PublishDownlink(context.Background(), cleared.CallerID, "call:end", endPayload, nil)
				_ = service.PublishDownlink(context.Background(), cleared.CalleeID, "call:end", endPayload, nil)
				missed := missedPayload(callID, callerPayload, cleared.CallType)
				_ = service.PublishDownlink(context.Background(), cleared.CalleeID, "call:missed", missed, nil)
				if b, err := json.Marshal(missed); err == nil {
					_ = service.RecordMissedCall(context.Background(), cleared.CalleeID, b)
				}
			}()
			return UplinkResult{Status: 204}
		}

	case "call:accept":
		{
			// 【AV-08】处理被叫接听:把会话标记为已接通,通知主叫,并通知本用户其他设备"已处理"。
			//
			// 【执行流程】先调 MarkAccepted(见 AV-09)把会话从 ringing 改成 connected 并绑定接听设备与开始时间;
			// 再向 data.to 指定的主叫转发 call:accept;最后给本用户发 call:handled(status=accepted),
			// 并带 ExceptDeviceID 排除当前接听设备(避免自己收到,其他登录设备收起振铃)。
			metrics.CallEventsTotal.WithLabelValues("accept").Inc()
			if _, err := service.MarkAccepted(ctx, callID, uctx.DeviceID); err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			toID, _ := parseID(jsonField(data, "to"))
			if toID > 0 {
				_ = service.PublishDownlink(ctx, toID, "call:accept", rawJSON(data), nil)
			}
			_ = service.PublishDownlink(ctx, uctx.UserID, "call:handled",
				map[string]any{"callId": callID, "status": "accepted"},
				&service.DownlinkOpts{ExceptDeviceID: uctx.DeviceID})
			return UplinkResult{Status: 204}
		}

	case "call:reject":
		{
			// 【AV-10】处理被叫拒接:清理会话,把 call:reject 转发给主叫,并让本用户其他设备收起振铃。
			//
			// 【执行流程】先 ClearSession(见 AV-18)删会话与双方忙线索引,删成功则活跃通话计数减一;
			// 主叫 id 优先从被清理的会话取,取不到时按 callId 的 `callerid_calleeid_...` 格式拆分解析第 2 段;
			// 最后向主叫转发 call:reject,并向本用户发 call:handled(status=rejected,排除本设备)。
			metrics.CallEventsTotal.WithLabelValues("reject").Inc()
			s, err := service.ClearSession(ctx, callID)
			if err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			if s != nil {
				metrics.ActiveCalls.Dec()
			}
			callerID := int64(0)
			if s != nil {
				callerID = s.CallerID
			} else if parts := strings.Split(callID, "_"); len(parts) > 1 {
				callerID, _ = strconv.ParseInt(parts[1], 10, 64)
			}
			if callerID > 0 {
				_ = service.PublishDownlink(ctx, callerID, "call:reject", rawJSON(data), nil)
			}
			_ = service.PublishDownlink(ctx, uctx.UserID, "call:handled",
				map[string]any{"callId": callID, "status": "rejected"},
				&service.DownlinkOpts{ExceptDeviceID: uctx.DeviceID})
			return UplinkResult{Status: 204}
		}

	case "call:end":
		{
			// 【AV-11】处理任一方挂断:清会话,若还在 ringing 则给被叫记未接,并把 call:end 转发给双方。
			//
			// 【执行流程】先 ClearSession 删会话与忙线索引;若清掉的会话状态仍是 ringing(主叫在响铃阶段主动挂断),
			// 则构造未接来电载荷发给被叫并写入 call:missed 队列(在线即时提示,离线进设备邮箱重放);
			// 最后从 callId 里拆出双方 id,分别转发 call:end(同 id 不重复发)。
			metrics.CallEventsTotal.WithLabelValues("end").Inc()
			s, err := service.ClearSession(ctx, callID)
			if err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			if s != nil {
				metrics.ActiveCalls.Dec()
				// ringing 阶段主叫主动挂断:被叫记一条未接来电(在线即时提示,离线进邮箱重放)。
				if s.Status == "ringing" {
					missed := missedPayload(callID, map[string]json.RawMessage{"from": json.RawMessage(fmt.Sprintf(`{"id":%d}`, s.CallerID))}, s.CallType)
					_ = service.PublishDownlink(context.Background(), s.CalleeID, "call:missed", missed, nil)
					if b, err := json.Marshal(missed); err == nil {
						_ = service.RecordMissedCall(context.Background(), s.CalleeID, b)
					}
				}
			}
			parts := strings.Split(callID, "_")
			if len(parts) > 2 {
				id1, err1 := strconv.ParseInt(parts[1], 10, 64)
				id2, err2 := strconv.ParseInt(parts[2], 10, 64)
				if err1 == nil && id1 > 0 {
					_ = service.PublishDownlink(ctx, id1, "call:end", rawJSON(data), nil)
				}
				if err2 == nil && id2 > 0 && id2 != id1 {
					_ = service.PublishDownlink(ctx, id2, "call:end", rawJSON(data), nil)
				}
			}
			return UplinkResult{Status: 204}
		}

	case "call:rejoin":
		{
			// 【AV-12】处理断线方重连接入:恢复会话并把 call:rejoin 精确投递给对端当前属主设备。
			//
			// 【执行流程】先 GetCallSession 读会话:不存在就回 call:end 让重连方干净收场;存在则按当前用户
			// 判断自己属于 caller 还是 callee,取出对端 id;调 MarkRejoined(见 AV-13)更新己方设备、恢复状态并递增 epoch;
			// 再从更新后的会话取对端属主设备 id 做定向投递(TargetDeviceID),取不到就广播给对端全部设备。
			metrics.CallEventsTotal.WithLabelValues("rejoin").Inc()
			s, err := service.GetCallSession(ctx, callID)
			if err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			if s == nil {
				// 会话已不存在:让重连方干净收场
				return UplinkResult{Status: 200, Body: map[string]any{"type": "call:end", "data": map[string]any{"callId": callID}}}
			}
			side := "callee"
			peerID := s.CallerID
			if uctx.UserID == s.CallerID {
				side = "caller"
				peerID = s.CalleeID
			}
			updated, err := service.MarkRejoined(ctx, callID, side, uctx.DeviceID)
			if err != nil {
				return UplinkResult{Status: 500, Body: map[string]any{"type": "call:error", "message": "信令处理失败"}}
			}
			peerDevice := ""
			if updated != nil {
				if side == "caller" {
					if updated.CalleeDevice != nil {
						peerDevice = *updated.CalleeDevice
					}
				} else if updated.CallerDevice != nil {
					peerDevice = *updated.CallerDevice
				}
			}
			if peerDevice != "" {
				// 精确投给对端属主设备(属主路由)
				_ = service.PublishDownlink(ctx, peerID, "call:rejoin", rawJSON(data),
					&service.DownlinkOpts{TargetDeviceID: peerDevice})
			} else {
				_ = service.PublishDownlink(ctx, peerID, "call:rejoin", rawJSON(data), nil)
			}
			return UplinkResult{Status: 204}
		}

	case "call:ice":
		{
			// 【AV-14】转发 ICE 候选(WebRTC 打洞用的网络地址),并排除发送方自己的设备。
			//
			// 【执行流程】从 callId 拆出双方用户 id(格式 callerid_calleeid_前缀),分别向双方下发 call:ice,
			// 都带 ExceptDeviceID=当前设备,避免候选回发给发送者;同 id 只发一次。
			// call:ice 刻意不进设备邮箱(重放过期 ICE 有害),走普通直投/兜底投递。
			metrics.CallEventsTotal.WithLabelValues("ice").Inc()
			parts := strings.Split(callID, "_")
			if len(parts) > 2 {
				id1, err1 := strconv.ParseInt(parts[1], 10, 64)
				id2, err2 := strconv.ParseInt(parts[2], 10, 64)
				if err1 == nil && id1 > 0 {
					_ = service.PublishDownlink(ctx, id1, "call:ice", rawJSON(data),
						&service.DownlinkOpts{ExceptDeviceID: uctx.DeviceID})
				}
				if err2 == nil && id2 > 0 && id2 != id1 {
					_ = service.PublishDownlink(ctx, id2, "call:ice", rawJSON(data),
						&service.DownlinkOpts{ExceptDeviceID: uctx.DeviceID})
				}
			}
			return UplinkResult{Status: 204}
		}

	default:
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "不支持的上行类型: " + eventType}}
	}
}

// 【AV-15】处理设备断连:先把该设备从会议摘除,再对 1v1 通话启动重连宽限流程。
//
// 【执行流程】先调 HandleConferenceDisconnect(见 AV-49)处理会议(多人场景直接摘除,不设宽限);
// 再读 call:user 忙线索引,无通话直接返回;调 MarkReconnecting(见 AV-16)校验掉线设备是否属主
// (非属主返回 nil,直接忽略),会话置 reconnecting 后向对端下发 call:peer-reconnecting;
// 最后记下当前 GraceEpoch(会话版本号,每次状态切换自增),起 goroutine 进入宽限窗(见 AV-17)。
func HandleDisconnect(ctx context.Context, userID int64, deviceID string, logger *slog.Logger) {
	// 会议:设备掉线即摘除参与者(多人在场,不设 grace),再走 1v1 的 grace 逻辑。
	HandleConferenceDisconnect(ctx, userID, deviceID)

	callID, err := service.GetUserCall(ctx, userID)
	if err != nil || callID == "" {
		return
	}
	s, err := service.MarkReconnecting(ctx, callID, deviceID)
	if err != nil || s == nil {
		return // 非属主设备掉线,忽略
	}
	peerID := s.CalleeID
	if userID == s.CalleeID {
		peerID = s.CallerID
	}
	_ = service.PublishDownlink(ctx, peerID, "call:peer-reconnecting", map[string]any{"callId": callID}, nil)

	// 【AV-17】在 grace 宽限窗(留给掉线方重连的时间窗)到点后收场,期间无人 rejoin 则结束通话。
	//
	// 【执行流程】goroutine 睡满 GraceMS(12 秒)后重读会话:若仍 reconnecting 且 GraceEpoch 与掉线时记录的
	// epoch 相同(期间没人 rejoin,否则 epoch 已自增),则 ClearSession 清会话,并给主叫、被叫各下发 call:end;
	// 会话已结束或状态已变则什么都不做。epoch 校验让跨副本的在途定时器失效,避免误杀已重连的通话。
	epoch := s.GraceEpoch
	go func() {
		time.Sleep(GraceMS * time.Millisecond)
		cur, err := service.GetCallSession(context.Background(), callID)
		if err != nil {
			logger.Warn("grace 重读会话失败", "callId", callID, "err", err)
			return
		}
		if cur != nil && cur.Status == "reconnecting" && cur.GraceEpoch == epoch {
			cleared, err := service.ClearSession(context.Background(), callID)
			if err != nil {
				logger.Warn("grace 清理会话失败", "callId", callID, "err", err)
				return
			}
			if cleared != nil {
				metrics.ActiveCalls.Dec()
				_ = service.PublishDownlink(context.Background(), cleared.CallerID, "call:end",
					map[string]any{"callId": callID}, nil)
				_ = service.PublishDownlink(context.Background(), cleared.CalleeID, "call:end",
					map[string]any{"callId": callID}, nil)
			}
		}
	}()
}

// GraceMS grace 宽限窗(与 service.GraceMS 一致)。
const GraceMS = service.GraceMS

// 【AV-06】构造未接来电下发载荷:callId + caller(完整 from 或仅 {id},前端可 searchUser 补齐)+ callType + ts。
//
// 【执行流程】从触发方的原始信令 payload 里取 from 字段作为 caller;取不到就退回 {"id":0} 占位;
// 再附上 callId、callType 与当前毫秒时间戳 ts,组装成可直接下发/落队列的 map。
func missedPayload(callID string, callerPayload map[string]json.RawMessage, callType string) map[string]any {
	var caller any
	if raw, ok := callerPayload["from"]; ok && len(raw) > 0 {
		caller = raw
	} else {
		caller = json.RawMessage(`{"id":0}`)
	}
	return map[string]any{
		"callId":   callID,
		"caller":   caller,
		"callType": callType,
		"ts":       time.Now().UnixMilli(),
	}
}

// ---- helpers ----

func jsonField(data json.RawMessage, key string) string {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(data, &m); err != nil {
		return ""
	}
	raw, ok := m[key]
	if !ok {
		return ""
	}
	// 尝试字符串
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	// 尝试数字(JSON number)
	var f float64
	if err := json.Unmarshal(raw, &f); err == nil {
		return strconv.FormatInt(int64(f), 10)
	}
	return string(raw)
}

// parseID 解析 to 字段:可能直接是数字,也可能是对象 {id}。
func parseID(field string) (int64, bool) {
	if field == "" {
		return 0, false
	}
	if strings.HasPrefix(field, "{") {
		var obj struct {
			ID any `json:"id"`
		}
		if err := json.Unmarshal([]byte(field), &obj); err != nil {
			return 0, false
		}
		switch t := obj.ID.(type) {
		case float64:
			return int64(t), true
		case string:
			n, err := strconv.ParseInt(t, 10, 64)
			return n, err == nil
		}
		return 0, false
	}
	n, err := strconv.ParseInt(field, 10, 64)
	return n, err == nil
}

func strPtr(v string) *string { return &v }

// rawJSON 把原始 JSON 对象直接作为 payload 传出(信令帧原样转发)。
func rawJSON(data json.RawMessage) map[string]json.RawMessage {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(data, &m); err != nil {
		return nil
	}
	return m
}

// parseNonnegAny 非负整数宽松解析。
func parseNonnegAny(v any) (int64, bool) {
	switch t := v.(type) {
	case float64:
		if t >= 0 && t == float64(int64(t)) {
			return int64(t), true
		}
		return 0, false
	case string:
		n, err := strconv.ParseInt(t, 10, 64)
		return n, err == nil && n >= 0
	default:
		return 0, false
	}
}

func logWarn(msg string, err error) { slog.Default().Warn(msg, "err", err) }
func logDownlinkWarn(err error)     { slog.Default().Warn("下行 publish 失败", "err", err) }
