package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	edgev1 "github.com/our-chat/biz/internal/contracts/gen/ourchat/edge/v1"
	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/observability"
)

// downlink.go:下行投递双通道(V3 §4.3 定向下行落地):
//   - 主通道:按 presence.replica 经 gRPC 下行流定向发给持有连接的网关副本
//     (gateway RouteToUser 回投;注册表与发送器由 realtime 包注入);
//   - 兜底:Redis gw:downlink pub/sub(副本未知/离线/发送失败时回退,网关订阅代投);
//   - 两通道帧形态一致({type,data} 客户端最终 WS 帧),gateway 原样转发。

// DownlinkChannel 下行频道(业务层 publish、网关 subscribe)。
const DownlinkChannel = "gw:downlink"

// DownlinkFrame 客户端最终收到的 WS 帧信封 {type,data}。
// Dseq 为可选顶层字段:瞬态帧(呼叫域)由 PublishDownlink 按设备分配并写邮箱,
// 客户端据此做幂等去重与 resume 位点推进;消息域帧不带 dseq(靠 seq 幂等)。
type DownlinkFrame struct {
	Type string `json:"type"`
	Data any    `json:"data"`
	Dseq int64  `json:"dseq,omitempty"`
}

// downlinkPayload 频道载荷(未用的过滤字段不出现在 JSON 里)。
type downlinkPayload struct {
	UserID         int64         `json:"userId"`
	Frame          DownlinkFrame `json:"frame"`
	TargetDeviceID string        `json:"targetDeviceId,omitempty"`
	ExceptDeviceID string        `json:"exceptDeviceId,omitempty"`
	// Traceparent 让 Redis pub/sub 兜底路径也能接回同一条 trace(网关 backplane 解析)。
	Traceparent string `json:"traceparent,omitempty"`
}

// DownlinkOpts 投递过滤选项(target/except 互斥,由调用方保证)。
type DownlinkOpts struct {
	TargetDeviceID string
	ExceptDeviceID string
}

// directDownlink 定向下行发送器(realtime.StartEdge 时注入;nil=未启用,全走 pub/sub)。
var directDownlink func(ctx context.Context, replica string, frame *edgev1.DownlinkFrame) bool

// SetDirectDownlink 注入定向下行发送器(仅 realtime 包调用)。
func SetDirectDownlink(fn func(ctx context.Context, replica string, frame *edgev1.DownlinkFrame) bool) {
	directDownlink = fn
}

// --- 04: 投递回执(trace + pending + NACK 补投) ---

var (
	downlinkTraceSeq atomic.Int64
	downlinkNackOn   atomic.Bool
	pendingDownlinks sync.Map // traceID → []byte(兜底载荷)
)

// SetDownlinkNackEnabled 开关定向下行 NACK 补投(问题 04 坑6:先升全部网关再开;本仓同仓部署,默认开)。
func SetDownlinkNackEnabled(on bool) { downlinkNackOn.Store(on) }

func nextTraceID() string { return strconv.FormatInt(downlinkTraceSeq.Add(1), 10) }

// registerDownlinkTrace 登记一次定向投递的兜底载荷(供 NACK 补投);开关关闭时不登记。
func registerDownlinkTrace(traceID string, fallback []byte) {
	if !downlinkNackOn.Load() {
		return
	}
	pendingDownlinks.Store(traceID, fallback)
	time.AfterFunc(5*time.Second, func() { pendingDownlinks.Delete(traceID) })
}

// 【IM-32】收到网关回的 NACK:按 traceID 找回当初的兜底载荷,补投一次 pub/sub。
//
// 【执行流程】开关没开直接返回(先升全部网关再开,本仓同仓部署默认开)。用 LoadAndDelete 一次
// 取出并删掉 pending 记录:取不到说明是晚到或已被 5 秒定时器清理,计 DownlinkMissUnknown 并告警后返回,
// 不报错 —— NACK 只是优化信号,发送方早就拿到 ack,最终兜底是 /sync。取到就把载荷 PUBLISH 到
// gw:downlink 让各副本重投;发布失败计 DownlinkMissFailed,成功计 DownlinkMissTotal。
// 只补投不回滚(坑1):presence 陈旧窗口内可能对已送达副本重复投一次,由客户端按 seq/dseq 去重。
func HandleDownlinkMiss(ctx context.Context, traceID string) {
	if !downlinkNackOn.Load() {
		return
	}
	v, ok := pendingDownlinks.LoadAndDelete(traceID)
	if !ok {
		metrics.DownlinkMissUnknown.Inc()
		slog.Default().Warn("下行 NACK 无对应 pending(晚到或已清理)", "traceID", traceID)
		return
	}
	payload, ok := v.([]byte)
	if !ok {
		slog.Default().Warn("下行 pending 载荷类型异常", "traceID", traceID)
		return
	}
	if err := db.Redis().Publish(ctx, DownlinkChannel, payload).Err(); err != nil {
		metrics.DownlinkMissFailed.Inc()
		slog.Default().Warn("下行 NACK 补投失败", "traceID", traceID, "err", err)
		return
	}
	metrics.DownlinkMissTotal.Inc()
}

// sendDirect 向单个副本定向发一帧;写流成功后登记 pending(供 NACK 补投)。返回是否写流成功。
func sendDirect(ctx context.Context, replica string, userID int64, frameData []byte, opts *DownlinkOpts, fallback []byte) bool {
	ctx, span := observability.Tracer().Start(ctx, "biz.downlink.send",
		trace.WithSpanKind(trace.SpanKindProducer),
		trace.WithAttributes(
			attribute.String("gateway.replica", replica),
			attribute.Int64("user_id", userID),
		),
	)
	defer span.End()
	if opts != nil {
		span.SetAttributes(
			attribute.String("target_device_id", opts.TargetDeviceID),
			attribute.String("except_device_id", opts.ExceptDeviceID),
		)
	}
	traceID := nextTraceID()
	f := &edgev1.DownlinkFrame{UserId: userID, RawFrame: frameData, TraceId: traceID, Traceparent: observability.Traceparent(ctx)}
	if opts != nil {
		f.TargetDeviceId = opts.TargetDeviceID
		f.ExceptDeviceId = opts.ExceptDeviceID
	}
	ok := directDownlink(ctx, replica, f)
	span.SetAttributes(attribute.Bool("downlink.ok", ok))
	if !ok {
		// 直发失败会回退 pub/sub，不算终态错误；只留属性，避免 trace 误报红。
		span.SetAttributes(attribute.Bool("downlink.fallback", true))
	}
	if ok {
		registerDownlinkTrace(traceID, fallback) // 写成功才登记(写失败不会产生 NACK,避免残留)
		metrics.DownlinkDirectTotal.Inc()
		return true
	}
	return false
}

// fallbackPayload 构造 pub/sub 兜底载荷(供 NACK 补投复用)。
func fallbackPayload(ctx context.Context, userID int64, typ string, data any, opts *DownlinkOpts) ([]byte, error) {
	payload := downlinkPayload{
		UserID:      userID,
		Frame:       DownlinkFrame{Type: typ, Data: data},
		Traceparent: observability.Traceparent(ctx),
	}
	if opts != nil {
		payload.TargetDeviceID = opts.TargetDeviceID
		payload.ExceptDeviceID = opts.ExceptDeviceID
	}
	return json.Marshal(payload)
}

// publishRaw 走 pub/sub 兜底(计数 + 发布)。
func publishRaw(ctx context.Context, raw []byte) error {
	metrics.DownlinkFallbackTotal.Inc()
	return db.Redis().Publish(ctx, DownlinkChannel, raw).Err()
}

// 【IM-24】把一条下行帧投给指定用户,按帧类型选走"进邮箱"还是"直接投"。
//
// 【执行流程】先开 biz.downlink.publish span,并用 IsInboxType 判定是不是呼叫域瞬态帧
// (call:start/accept/reject/end 等 9 种,见 InboxTypes;call:ice 刻意不进邮箱,重放旧 ICE 有害)。
// 瞬态帧走 publishInboxFrame:每设备分配 dseq → 写设备邮箱 → 再定向投递,离线设备只入箱,
// 重连时由网关 resume 重放。其余帧走 publishPlain:定向优先,失败或收到 NACK 再回退 pub/sub。
// 两支的错误都记到 span 上并原样返回,由调用方决定是否只记日志。
func PublishDownlink(ctx context.Context, userID int64, typ string, data any, opts *DownlinkOpts) error {
	ctx, span := observability.Tracer().Start(ctx, "biz.downlink.publish",
		trace.WithAttributes(
			attribute.Int64("user_id", userID),
			attribute.String("downlink.type", typ),
			attribute.Bool("downlink.inbox", IsInboxType(typ)),
		),
	)
	defer span.End()
	var err error
	if IsInboxType(typ) {
		err = publishInboxFrame(ctx, userID, typ, data, opts)
	} else {
		err = publishPlain(ctx, userID, typ, data, opts)
	}
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
	}
	return err
}

// 【IM-25】瞬态帧投递:给每台目标设备各分配一个 dseq,先入箱再定向投。
//
// 【执行流程】先解析目标设备集(24h 内出现过的全部设备,含离线;TargetDeviceID 优先、
// ExceptDeviceID 排除),解析失败或没有设备就回退 publishPlain(通常说明没人接)。
// 然后逐个设备处理:AssignDseq 分配本设备的下一个 dseq,组一帧带 dseq 的 DownlinkFrame,
// 先 AppendInbox 入箱、再 deliverToDevice 定向投递。入箱失败不阻断投递 —— 实时可达优先,
// 错过的部分由下次 resume 或 REST 重同步兜底,所以只把错误留到 lastErr 最后返回。
func publishInboxFrame(ctx context.Context, userID int64, typ string, data any, opts *DownlinkOpts) error {
	devices, err := targetDevices(ctx, userID, opts)
	if err != nil || len(devices) == 0 {
		return publishPlain(ctx, userID, typ, data, opts)
	}
	var lastErr error
	for _, dev := range devices {
		dseq, err := AssignDseq(ctx, userID, dev)
		if err != nil {
			lastErr = err
			continue
		}
		frame := DownlinkFrame{Type: typ, Data: data, Dseq: dseq}
		if err := AppendInbox(ctx, userID, dev, dseq, mustMarshal(frame)); err != nil {
			// 入箱失败不阻断投递:实时可达性优先,错过的重放由下次 resume/重同步兜底。
			lastErr = err
		}
		if err := deliverToDevice(ctx, userID, dev, frame); err != nil {
			lastErr = err
		}
	}
	return lastErr
}

// targetDevices 解析瞬态帧的目标设备集:TargetDeviceID 优先,ExceptDeviceID 排除,缺省全部已知设备。
func targetDevices(ctx context.Context, userID int64, opts *DownlinkOpts) ([]string, error) {
	if opts != nil && opts.TargetDeviceID != "" {
		return []string{opts.TargetDeviceID}, nil
	}
	devs, err := DevicesOf(ctx, userID)
	if err != nil || opts == nil || opts.ExceptDeviceID == "" {
		return devs, err
	}
	out := make([]string, 0, len(devs))
	for _, d := range devs {
		if d != opts.ExceptDeviceID {
			out = append(out, d)
		}
	}
	return out, nil
}

// deliverToDevice 把带 dseq 的帧定向投给单个设备:查设备所在副本写流,失败/离线回退 pub/sub(带目标设备)。
func deliverToDevice(ctx context.Context, userID int64, deviceID string, frame DownlinkFrame) error {
	fallback, err := json.Marshal(downlinkPayload{UserID: userID, Frame: frame, TargetDeviceID: deviceID})
	if err != nil {
		return err
	}
	if directDownlink != nil {
		replica, rerr := ReplicaForDevice(ctx, userID, deviceID)
		if rerr == nil && replica != "" {
			frameData, merr := json.Marshal(frame)
			if merr == nil && sendDirect(ctx, replica, userID, frameData, &DownlinkOpts{TargetDeviceID: deviceID}, fallback) {
				return nil
			}
		}
	}
	return publishRaw(ctx, fallback)
}

func mustMarshal(frame DownlinkFrame) []byte {
	b, err := json.Marshal(frame)
	if err != nil {
		return []byte(`{}`)
	}
	return b
}

// 【IM-27】非邮箱帧的投递:能定向直发就直发,不行才落回 Redis pub/sub 广播。
//
// 【执行流程】定向发送器没注入(未启用 gRPC 下行流)时,直接组兜底载荷走 publishRaw。
// 启用时先序列化帧和兜底载荷;若指定了 TargetDeviceID,只查该设备所在副本,查不到或写流失败
// 就 pub/sub 兜底;普通帧则查该用户全部在线副本,每个副本各投一次(问题 05:多端可能连在不同副本),
// 全部失败才兜底。至少一个副本写成功就直接返回,剩下的漏投由网关回 NACK 触发补投(见 IM-32)。
func publishPlain(ctx context.Context, userID int64, typ string, data any, opts *DownlinkOpts) error {
	if directDownlink == nil {
		raw, err := fallbackPayload(ctx, userID, typ, data, opts)
		if err != nil {
			return err
		}
		return publishRaw(ctx, raw)
	}
	frameData, err := json.Marshal(DownlinkFrame{Type: typ, Data: data})
	if err != nil {
		return err
	}
	fallback, err := fallbackPayload(ctx, userID, typ, data, opts)
	if err != nil {
		return err
	}

	// 定向场景(问题 05 §5.3):只查指定设备所在副本
	if opts != nil && opts.TargetDeviceID != "" {
		replica, rerr := ReplicaForDevice(ctx, userID, opts.TargetDeviceID)
		if rerr == nil && replica != "" && sendDirect(ctx, replica, userID, frameData, opts, fallback) {
			return nil
		}
		return publishRaw(ctx, fallback)
	}

	// 普通:查全部在线副本,每个副本各投一次(问题 05)。
	//
	// 多副本语义(问题 04×05 的取舍,已显式决策):
	//   - 全部副本写流失败 → 立即 pub/sub 广播兜底;
	//   - 至少一个副本写流成功 → 返回,由异步 NACK 触发补投(见 HandleDownlinkMiss);
	//   - NACK 补投是 pub/sub 广播,presence 陈旧窗口内可能对"已送达副本"重复投一次,
	//     这是文档 04 坑4 接受的代价(/sync 是最终兜底);不据此更新 presence。
	replicas, rerr := ReplicaOf(ctx, userID)
	if rerr != nil || len(replicas) == 0 {
		return publishRaw(ctx, fallback)
	}
	sent := false
	for _, rep := range replicas {
		if sendDirect(ctx, rep, userID, frameData, opts, fallback) {
			sent = true
		}
	}
	if !sent {
		return publishRaw(ctx, fallback)
	}
	return nil
}

// 【IM-28】把同一帧投给一批用户:能直发的逐个直发,剩下的用一次 pipeline 发布兜底。
//
// 【执行流程】用户列表为空直接返回。先 ReplicaOfBatch 批量查出每人所在副本(2 次 pipeline 往返),
// 再逐个判定:没有副本、或定向发送器未注入,就进 fallback 列表;否则序列化帧(只做一次)并
// 给它的每个副本各发一次,任一成功即算直发命中。直发失败者全部进 fallback。
// 最后对 fallback 用一个 Pipeline 批量 PUBLISH —— 旧实现逐个发布,100 人群扇出 p99 111ms,
// 改 pipeline 后 1 次往返、p99 2ms;同一 channel 在单连接 pipeline 内保持顺序,不打乱下游接收序。
func FanoutDownlink(ctx context.Context, userIDs []int64, typ string, data any) {
	ctx, span := observability.Tracer().Start(ctx, "biz.downlink.fanout",
		trace.WithAttributes(
			attribute.Int("downlink.users", len(userIDs)),
			attribute.String("downlink.type", typ),
		),
	)
	defer span.End()
	if len(userIDs) == 0 {
		span.SetAttributes(attribute.Int("downlink.direct_users", 0), attribute.Int("downlink.fallback_users", 0))
		return
	}
	// 批量查 replica(2 次 pipeline 往返:在线判定 + meta 解析);map[uid][]replica
	replicas, _ := ReplicaOfBatch(ctx, userIDs)
	fallback := make([]int64, 0, len(userIDs))
	directUsers := 0
	var frameData []byte
	for _, uid := range userIDs {
		reps, ok := replicas[uid]
		if !ok || len(reps) == 0 || directDownlink == nil {
			fallback = append(fallback, uid)
			continue
		}
		if frameData == nil {
			frameData, _ = json.Marshal(DownlinkFrame{Type: typ, Data: data})
		}
		fb, _ := fallbackPayload(ctx, uid, typ, data, nil)
		sent := false
		for _, rep := range reps {
			if sendDirect(ctx, rep, uid, frameData, nil, fb) {
				sent = true
			}
		}
		if sent {
			directUsers++
		} else {
			fallback = append(fallback, uid)
		}
	}
	span.SetAttributes(
		attribute.Int("downlink.direct_users", directUsers),
		attribute.Int("downlink.fallback_users", len(fallback)),
	)
	if len(fallback) == 0 {
		return
	}
	metrics.DownlinkFallbackTotal.Add(float64(len(fallback)))

	// 兜底发布必须 pipeline:旧实现逐个 PUBLISH,100 人群扇出实测 span p99 111ms;
	// 改 pipeline 后 1 次往返、p99 2ms。命令数不变,省的是 N-1 个网络 RTT。
	// 同一 channel 的 PUBLISH 在单连接 pipeline 内保持顺序,不会打乱下游接收顺序。
	// 注意:这里的成本是 O(兜底人数 × 网关副本数),所以直发命中率下降会放大它。
	rdb := db.Redis()
	pipe := rdb.Pipeline()
	for _, uid := range fallback {
		raw, err := fallbackPayload(ctx, uid, typ, data, nil)
		if err != nil {
			logDownlinkError(err)
			continue
		}
		pipe.Publish(ctx, DownlinkChannel, raw)
	}
	if _, err := pipe.Exec(ctx); err != nil && !isRedisNil(err) {
		logDownlinkError(err)
	}
}

// EmitToUser best-effort 推送(失败只记日志,不影响主流程)。
func EmitToUser(ctx context.Context, userID int64, event string, payload any) {
	if err := PublishDownlink(ctx, userID, event, payload, nil); err != nil {
		logDownlinkError(err)
	}
}
