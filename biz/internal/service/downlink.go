package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	edgev1 "github.com/our-chat/biz/internal/contracts/gen/ourchat/edge/v1"
	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
)

// downlink.go:下行投递双通道(V3 §4.3 定向下行落地):
//   - 主通道:按 presence.replica 经 gRPC 下行流定向发给持有连接的网关副本
//     (gateway RouteToUser 回投;注册表与发送器由 realtime 包注入);
//   - 兜底:Redis gw:downlink pub/sub(副本未知/离线/发送失败时回退,网关订阅代投);
//   - 两通道帧形态一致({type,data} 客户端最终 WS 帧),gateway 原样转发。

// DownlinkChannel 下行频道(与 Node push.ts/internal.ts 同一频道)。
const DownlinkChannel = "gw:downlink"

// DownlinkFrame 客户端最终收到的 WS 帧信封 {type,data}。
type DownlinkFrame struct {
	Type string `json:"type"`
	Data any    `json:"data"`
}

// downlinkPayload 频道载荷(ws.ts:17-22;未用的过滤字段不出现在 JSON 里)。
type downlinkPayload struct {
	UserID         int64         `json:"userId"`
	Frame          DownlinkFrame `json:"frame"`
	TargetDeviceID string        `json:"targetDeviceId,omitempty"`
	ExceptDeviceID string        `json:"exceptDeviceId,omitempty"`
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
	downlinkTraceSeq   atomic.Int64
	downlinkNackOn     atomic.Bool
	pendingDownlinks   sync.Map // traceID → []byte(兜底载荷)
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

// HandleDownlinkMiss 收到网关 NACK:按 traceID 找回兜底载荷补投 pub/sub(坑1:只补投不回滚)。
// NACK 是纯优化信号,查不到 pending(晚到/已清理)只记指标不报错——发送方早已收到 ack,/sync 是最终兜底。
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
	traceID := nextTraceID()
	f := &edgev1.DownlinkFrame{UserId: userID, RawFrame: frameData, TraceId: traceID}
	if opts != nil {
		f.TargetDeviceId = opts.TargetDeviceID
		f.ExceptDeviceId = opts.ExceptDeviceID
	}
	if directDownlink(ctx, replica, f) {
		registerDownlinkTrace(traceID, fallback) // 写成功才登记(写失败不会产生 NACK,避免残留)
		metrics.DownlinkDirectTotal.Inc()
		return true
	}
	return false
}

// fallbackPayload 构造 pub/sub 兜底载荷(供 NACK 补投复用)。
func fallbackPayload(userID int64, typ string, data any, opts *DownlinkOpts) ([]byte, error) {
	payload := downlinkPayload{UserID: userID, Frame: DownlinkFrame{Type: typ, Data: data}}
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

// PublishDownlink 把一条下行帧投给指定用户(handleUplink.ts:20-26 同语义)。
// 定向优先(问题 05:多设备跨副本时每个副本各投一次),失败/NACK 回退 pub/sub。
func PublishDownlink(ctx context.Context, userID int64, typ string, data any, opts *DownlinkOpts) error {
	if directDownlink == nil {
		raw, err := fallbackPayload(userID, typ, data, opts)
		if err != nil {
			return err
		}
		return publishRaw(ctx, raw)
	}
	frameData, err := json.Marshal(DownlinkFrame{Type: typ, Data: data})
	if err != nil {
		return err
	}
	fallback, err := fallbackPayload(userID, typ, data, opts)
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

// FanoutDownlink 把同一帧批量投给多个用户(群扇出/单聊双方)。
// 定向成功者直发(每个副本各一次,问题 05);其余回退 pub/sub pipeline 单次往返(O3 成果保留)。
func FanoutDownlink(ctx context.Context, userIDs []int64, typ string, data any) {
	if len(userIDs) == 0 {
		return
	}
	// 批量查 replica(2 次 pipeline 往返:在线判定 + meta 解析);map[uid][]replica
	replicas, _ := ReplicaOfBatch(ctx, userIDs)
	fallback := make([]int64, 0, len(userIDs))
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
		fb, _ := fallbackPayload(uid, typ, data, nil)
		sent := false
		for _, rep := range reps {
			if sendDirect(ctx, rep, uid, frameData, nil, fb) {
				sent = true
			}
		}
		if !sent {
			fallback = append(fallback, uid)
		}
	}
	if len(fallback) == 0 {
		return
	}
	metrics.DownlinkFallbackTotal.Add(float64(len(fallback)))

	rdb := db.Redis()
	pipe := rdb.Pipeline()
	for _, uid := range fallback {
		raw, err := fallbackPayload(uid, typ, data, nil)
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

// EmitToUser best-effort 推送(push.ts:34-38;失败只记日志不影响主流程)。
func EmitToUser(ctx context.Context, userID int64, event string, payload any) {
	if err := PublishDownlink(ctx, userID, event, payload, nil); err != nil {
		logDownlinkError(err)
	}
}
