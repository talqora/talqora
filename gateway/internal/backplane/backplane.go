// Package backplane 订阅 Redis 下行频道 gw:downlink,把 biz 侧 publish 的下行帧路由到本副本连接。
// 这是跨副本投递的接收端:任意副本的 biz 落库后 publish,持有该用户连接的网关副本据此代投。
//
// 频道载荷(与 biz 侧约定):
//
//	{ "userId": <number>, "frame": <客户端帧原样>, "targetDeviceId"?: <string>, "exceptDeviceId"?: <string> }
//	  - userId 用于路由(投给该用户在本副本的连接);
//	  - frame 是客户端最终收到的 WS 帧(如 { type:"receiveMessage", data:<message> }),网关原样转发不解析;
//	  - targetDeviceId 仅投指定设备;exceptDeviceId 投除指定设备外的连接(见 hub.RouteToUser)。
package backplane

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/gateway/internal/hub"
	"github.com/our-chat/gateway/internal/metrics"
	"github.com/our-chat/gateway/internal/observability"
)

const channel = "gw:downlink"

type downlinkMsg struct {
	UserID         int64           `json:"userId"`
	Frame          json.RawMessage `json:"frame"`
	TargetDeviceID string          `json:"targetDeviceId"`
	ExceptDeviceID string          `json:"exceptDeviceId"`
	Traceparent    string          `json:"traceparent,omitempty"`
}

// Run 订阅下行频道并阻塞分发,直到 ctx 取消。订阅连接独立于命令连接(订阅态不能发普通命令)。
func Run(ctx context.Context, rdb *redis.Client, h *hub.Hub, log *slog.Logger) error {
	sub := rdb.Subscribe(ctx, channel)
	defer sub.Close()

	ch := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case m, ok := <-ch:
			if !ok {
				return nil
			}
			var dm downlinkMsg
			if err := json.Unmarshal([]byte(m.Payload), &dm); err != nil {
				log.Warn("下行帧解析失败", "err", err)
				continue
			}
			if dm.UserID == 0 || len(dm.Frame) == 0 {
				continue
			}
			// 计时窗口:从此刻(已解出本条下行帧)到 RouteToUser 把它投进目标连接 send channel 为止。
			// RouteToUser 内部对该用户在本副本的每条连接都做 enqueue(非阻塞 channel 写),
			// 这里量的是"路由 + 入队"这一段,不含客户端后续真正读走/写到 socket 的耗时。
			ctx := observability.ExtractTraceparent(context.Background(), dm.Traceparent)
			ctx, span := observability.Tracer().Start(ctx, "gateway.downlink",
				trace.WithSpanKind(trace.SpanKindConsumer),
				trace.WithAttributes(
					attribute.Int64("user_id", dm.UserID),
					attribute.String("target_device_id", dm.TargetDeviceID),
					attribute.String("except_device_id", dm.ExceptDeviceID),
					attribute.String("downlink.channel", "pubsub"),
				),
			)
			start := time.Now()
			delivered := h.RouteToUser(ctx, dm.UserID, dm.TargetDeviceID, dm.ExceptDeviceID, dm.Frame)
			span.SetAttributes(attribute.Bool("gateway.delivered", delivered))
			span.End()
			metrics.ObserveDownlinkWithExemplar(ctx, time.Since(start).Seconds())
		}
	}
}
