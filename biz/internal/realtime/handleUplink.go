package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/observability"
	"github.com/our-chat/biz/internal/service"
)

// handleUplink.go:网关上行帧共用业务处理。
// HTTP 端点(/internal/gateway/uplink)与 gRPC 流服务共用同一份实现。

// UplinkContext 网关注入的身份(不信任帧内自报)。
type UplinkContext struct {
	UserID   int64
	DeviceID string
}

// UplinkResult 处理结果对齐 HTTP 语义:NoContent=不回投(仅确认);其余=回投 body。
type UplinkResult struct {
	Status int
	Body   any
}

// wsEnvelope 客户端信封 {type,data}。
type wsEnvelope struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

// HandleUplink 处理一条网关上行帧(message.send / read.report / call:* / conf:*)。
func HandleUplink(ctx context.Context, raw []byte, uctx UplinkContext) UplinkResult {
	var env wsEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || env.Type == "" {
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "缺少帧类型 type"}}
	}

	switch {
	case env.Type == "message.send":
		return handleMessageSend(ctx, env.Data, uctx)
	case env.Type == "read.report":
		return handleReadReport(ctx, env.Data, uctx)
	case len(env.Type) > 5 && env.Type[:5] == "call:":
		return HandleCallEvent(ctx, env.Type, uctx, env.Data)
	case len(env.Type) > 5 && env.Type[:5] == "conf:":
		return HandleConferenceEvent(ctx, env.Type, uctx, env.Data)
	default:
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "不支持的上行类型: " + env.Type}}
	}
}

// ---- message.send ----

// sendMessageInput 上行发消息入参。
type sendMessageInput struct {
	ClientMsgID    string          `json:"clientMsgId"`
	ConversationID string          `json:"conversationId"`
	SenderID       json.RawMessage `json:"senderId"` // 仅前端回显,忽略
	Content        string          `json:"content"`
	Type           string          `json:"type"`
	Mentions       json.RawMessage `json:"mentions"`
	Extra          json.RawMessage `json:"extra"`
	FileInfo       json.RawMessage `json:"fileInfo"`
}

// parseSendMessage 校验入参并补齐缺省值。
func parseSendMessage(payload json.RawMessage) (sendMessageInput, bool) {
	var in sendMessageInput
	if err := json.Unmarshal(payload, &in); err != nil {
		return in, false
	}
	if in.ClientMsgID == "" || len(in.ClientMsgID) > 64 {
		return in, false
	}
	if in.ConversationID == "" || len(in.ConversationID) > 100 {
		return in, false
	}
	if in.Type == "" {
		in.Type = "text"
	}
	if len(in.Type) > 32 {
		return in, false
	}
	return in, true
}

func handleMessageSend(ctx context.Context, data json.RawMessage, uctx UplinkContext) UplinkResult {
	in, ok := parseSendMessage(data)
	if !ok {
		// 错误回投带 clientMsgId
		var cmid struct {
			ClientMsgID string `json:"clientMsgId"`
		}
		_ = json.Unmarshal(data, &cmid)
		return UplinkResult{Status: 400, Body: map[string]any{
			"type": "message.error", "message": "消息参数非法",
			"data": map[string]any{"clientMsgId": cmid.ClientMsgID},
		}}
	}

	metrics.MessageInTotal.Inc()
	start := time.Now()
	defer func() {
		metrics.ObserveWithExemplar(ctx, metrics.MessageDuration, time.Since(start).Seconds())
	}()

	// 正文业务上限(问题 03):在限流/幂等/发号之前拒绝,避免超长消息白占 seq。
	if service.ContentTooLarge(in.Content) {
		metrics.MessageRejectedTotal.WithLabelValues("content_too_large").Inc()
		return UplinkResult{Status: 400, Body: map[string]any{
			"type": "message.error", "message": "消息内容过长",
			"data": map[string]any{"clientMsgId": in.ClientMsgID},
		}}
	}

	// 会话热点限流(V3 §4.3):拒绝帧语义与其它 message.error 一致(带 clientMsgId 收敛 pending)。
	// 合并 Lua 模式下限流在 PersistMessage 的分配脚本里原子完成(方向C);
	// 这里只保留"整体回退三段式"时的前置检查,否则会重复计数(阈值被砍半)。
	if service.AllocFallbackEnabled() && service.CheckConvRate(ctx, in.ConversationID) {
		metrics.ConvRateLimitedTotal.Inc()
		return UplinkResult{Status: 429, Body: map[string]any{
			"type": "message.error", "message": "会话消息频率过高,请稍后重试",
			"data": map[string]any{"clientMsgId": in.ClientMsgID},
		}}
	}

	senderID := uctx.UserID
	mctx, mspan := observability.Tracer().Start(ctx, "biz.members",
		trace.WithAttributes(attribute.String("conversation_id", in.ConversationID)))
	participants, err := service.GetConversationMembers(mctx, in.ConversationID, senderID)
	if err != nil {
		mspan.RecordError(err)
		mspan.SetStatus(codes.Error, err.Error())
	}
	mspan.End()
	if err != nil {
		metrics.MessageOutTotal.WithLabelValues("error").Inc()
		slog.ErrorContext(ctx, "查询会话成员失败",
			"conversation_id", in.ConversationID,
			"client_msg_id", in.ClientMsgID,
			"err", err,
		)
		return UplinkResult{Status: 500, Body: map[string]any{
			"type": "message.error", "data": map[string]any{"message": "消息发送失败", "clientMsgId": in.ClientMsgID},
		}}
	}

	res, err := service.PersistMessage(ctx, service.PersistMessageInput{
		ConversationID: in.ConversationID,
		SenderID:       senderID,
		ClientMsgID:    in.ClientMsgID,
		Content:        in.Content,
		Type:           in.Type,
		Mentions:       in.Mentions,
		Extra:          in.Extra,
		FileInfo:       in.FileInfo,
		ParticipantIDs: participants,
	})
	if err != nil {
		if errors.Is(err, service.ErrConvRateLimited) {
			metrics.ConvRateLimitedTotal.Inc()
			return UplinkResult{Status: 429, Body: map[string]any{
				"type": "message.error", "message": "会话消息频率过高,请稍后重试",
				"data": map[string]any{"clientMsgId": in.ClientMsgID},
			}}
		}
		metrics.MessageOutTotal.WithLabelValues("error").Inc()
		slog.ErrorContext(ctx, "消息落库失败",
			"conversation_id", in.ConversationID,
			"client_msg_id", in.ClientMsgID,
			"err", err,
		)
		return UplinkResult{Status: 500, Body: map[string]any{
			"type": "message.error", "data": map[string]any{"message": "消息发送失败", "clientMsgId": in.ClientMsgID},
		}}
	}
	metrics.MessageOutTotal.WithLabelValues("ok").Inc()

	// 去重命中不重复扇出
	fctx, fspan := observability.Tracer().Start(ctx, "biz.fanout",
		trace.WithAttributes(attribute.String("conversation_id", in.ConversationID)))
	defer fspan.End()
	if !res.Deduped {
		isGroup := len(in.ConversationID) > 0 && in.ConversationID[0] == 'g'
		targets := map[int64]bool{}
		if isGroup {
			online, ferr := service.FilterOnline(fctx, participants)
			if ferr != nil {
				metrics.MessageOutTotal.WithLabelValues("error").Inc()
				return UplinkResult{Status: 500, Body: map[string]any{
					"type": "message.error", "data": map[string]any{"message": "消息发送失败", "clientMsgId": in.ClientMsgID},
				}}
			}
			targets = online
		} else {
			for _, p := range participants {
				targets[p] = true
			}
		}
		targetIDs := make([]int64, 0, len(targets))
		for uid := range targets {
			targetIDs = append(targetIDs, uid)
		}
		service.FanoutDownlink(fctx, targetIDs, "receiveMessage", res.Message)

		mentioned := service.ParseMentionIDs(in.Mentions, participants)
		if len(mentioned) > 0 {
			if err := service.MarkMentions(fctx, in.ConversationID, res.Message.Seq, mentioned); err != nil {
				logWarn("markMentions 失败", err)
			}
			onlineMentioned, _ := service.FilterOnline(fctx, mentioned)
			mentionIDs := make([]int64, 0, len(onlineMentioned))
			for uid := range onlineMentioned {
				mentionIDs = append(mentionIDs, uid)
			}
			service.FanoutDownlink(fctx, mentionIDs, "mention", map[string]any{
				"conversationId": in.ConversationID,
				"seq":            res.Message.Seq,
				"serverMsgId":    res.Message.ID,
			})
		}
		// Agent 深度融合:落库成功且非去重命中 → 判定并异步派发事件(入队即返回,不阻塞主链路)。
		service.DispatchAgentEvents(ctx, res.Message, mentioned, participants)
	}

	return UplinkResult{Status: 200, Body: map[string]any{
		"type": "message.ack",
		"data": map[string]any{
			"clientMsgId": in.ClientMsgID,
			"seq":         res.Message.Seq,
			"serverMsgId": res.Message.ID,
		},
	}}
}

// ---- read.report ----

func handleReadReport(ctx context.Context, data json.RawMessage, uctx UplinkContext) UplinkResult {
	var in struct {
		ConversationID string `json:"conversationId"`
		UptoSeq        any    `json:"uptoSeq"`
	}
	if err := json.Unmarshal(data, &in); err != nil {
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "已读上报参数非法"}}
	}
	if in.ConversationID == "" || len(in.ConversationID) > 100 {
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "已读上报参数非法"}}
	}
	upto, ok := parseNonnegAny(in.UptoSeq)
	if !ok {
		return UplinkResult{Status: 400, Body: map[string]any{"type": "message.error", "message": "已读上报参数非法"}}
	}

	member, err := service.IsConversationMember(ctx, uctx.UserID, in.ConversationID)
	if err != nil {
		return UplinkResult{Status: 500, Body: map[string]any{"type": "message.error", "message": "已读上报失败"}}
	}
	if !member {
		return UplinkResult{Status: 403, Body: map[string]any{"type": "message.error", "message": "无权操作该会话"}}
	}

	advanced, err := service.AdvanceLastRead(ctx, uctx.UserID, in.ConversationID, upto)
	if err != nil {
		return UplinkResult{Status: 500, Body: map[string]any{"type": "message.error", "message": "已读上报失败"}}
	}
	// 单调未推进时无需扰动其它端
	if advanced {
		if err := service.PublishDownlink(ctx, uctx.UserID, "read.sync",
			map[string]any{"conversationId": in.ConversationID, "uptoSeq": upto},
			&service.DownlinkOpts{ExceptDeviceID: uctx.DeviceID}); err != nil {
			logDownlinkWarn(err)
		}
	}
	return UplinkResult{Status: 204}
}
