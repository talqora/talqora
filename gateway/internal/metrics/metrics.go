// Package metrics 暴露网关运行时的 Prometheus 指标:连接量、握手结果、上下行计数、
// 慢消费者逐出、上行落库耗时。运维据此判断网关健康与背压是否在生效。
package metrics

import (
	"context"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.opentelemetry.io/otel/trace"
)

var (
	// 当前活跃连接数。配额/容量规划的核心观测量,接近 MaxConns 即需扩副本。
	Connections = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "gateway_connections",
		Help: "当前活跃 WS 连接数",
	})

	// 握手结果分布(ok / unauthorized / over_quota)。鉴权失败激增=被刷或密钥不一致。
	Handshakes = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "gateway_handshakes_total",
		Help: "WS 握手结果计数",
	}, []string{"result"})

	// 上行处理结果(ok / rejected_biz / upstream_error)。透传到 biz 的成败。
	Uplink = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "gateway_uplink_total",
		Help: "上行消息处理结果计数",
	}, []string{"result"})

	// 下行投递计数(delivered=路由到本地连接 / dropped=本副本无此用户连接)。
	Downlink = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "gateway_downlink_total",
		Help: "下行消息投递结果计数",
	}, []string{"result"})

	// 慢消费者逐出计数。发送缓冲打满即逐出,这条上扬=有客户端读得太慢(背压在生效)。
	Evicted = promauto.NewCounter(prometheus.CounterOpts{
		Name: "gateway_evicted_total",
		Help: "因发送缓冲打满被逐出的慢消费者连接数",
	})

	// 上行端到端耗时(网关收到帧 → biz 落库返回 ack)。p99 是消息可靠性的关键 SLI。
	UplinkDuration = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "gateway_uplink_duration_seconds",
		Help:    "上行从收帧到拿到 biz ack 的耗时",
		Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5},
	})

	// 下行端到端耗时(网关从 backplane 收到帧 → 投递进目标连接的发送 channel)。
	// buckets 与 UplinkDuration 保持一致,便于上下行同口径对比。
	DownlinkDuration = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "gateway_downlink_duration_seconds",
		Help:    "下行从 backplane 收到到写入客户端连接发送缓冲的耗时",
		Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5},
	})

	// presence 操作计数/耗时:register/refresh/remove。40k 连接起续约失败是本轮容量测试
	// 的第一失效环节(见 Presence写路径容量分析.md),必须能在仪表盘直接看到。
	PresenceOperations = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "gateway_presence_operations_total",
		Help: "presence 操作结果计数",
	}, []string{"op", "result"})

	PresenceDuration = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "gateway_presence_duration_seconds",
		Help:    "presence 操作耗时(含 Redis pool 排队)",
		Buckets: []float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 3},
	}, []string{"op"})

	// go-redis 连接池状态:presence 容量分析里 pool=181 是最直接的证据。
	RedisPoolConns = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "gateway_redis_pool_conns",
		Help: "go-redis 连接池连接数(state=total/idle/stale)",
	}, []string{"state"})

	RedisPoolMisses = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "gateway_redis_pool_misses",
		Help: "go-redis 连接池累计未命中次数(需新建连接/排队)",
	})

	RedisPoolTimeouts = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "gateway_redis_pool_timeouts",
		Help: "go-redis 连接池累计等待超时次数",
	})
)

// ObservePresence 记录一次 presence 操作的耗时与结果。
func ObservePresence(op string, err error, d time.Duration) {
	result := "ok"
	if err != nil {
		result = "error"
	}
	PresenceOperations.WithLabelValues(op, result).Inc()
	PresenceDuration.WithLabelValues(op).Observe(d.Seconds())
}

// runtime 指标(goroutine 数、GC 耗时、内存等 go_*/process_*)由 promauto 使用的默认
// registry 自动暴露,无需在此额外注册。

// ObserveUplinkWithExemplar 记录一次上行耗时，并把 trace_id 作为 exemplar 标签。
func ObserveUplinkWithExemplar(ctx context.Context, sec float64) {
	if eo, ok := UplinkDuration.(prometheus.ExemplarObserver); ok {
		if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
			eo.ObserveWithExemplar(sec, prometheus.Labels{"trace_id": sc.TraceID().String()})
			return
		}
	}
	UplinkDuration.Observe(sec)
}

// ObserveDownlinkWithExemplar 记录一次下行耗时，并把 trace_id 作为 exemplar 标签。
func ObserveDownlinkWithExemplar(ctx context.Context, sec float64) {
	if eo, ok := DownlinkDuration.(prometheus.ExemplarObserver); ok {
		if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
			eo.ObserveWithExemplar(sec, prometheus.Labels{"trace_id": sc.TraceID().String()})
			return
		}
	}
	DownlinkDuration.Observe(sec)
}

// Handler 返回 /metrics 的 HTTP 处理器,挂到网关的 metrics 监听上供 Prometheus 抓取。
// EnableOpenMetrics=true 才会在 Accept 协商时输出 exemplar。
func Handler() http.Handler {
	return promhttp.HandlerFor(prometheus.DefaultGatherer, promhttp.HandlerOpts{EnableOpenMetrics: true})
}
