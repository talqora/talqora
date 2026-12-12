// Package metrics 注册业务层 Prometheus 指标。
// 指标名/buckets 与既有监测看板口径保持一致(口径断裂 = 验收失败)。
// 口径说明:GC 指标用 go_gc_duration_seconds(Go runtime 默认);
// server_ws_connections 表示「本副本当前 gRPC edge 流连接数」(连接实体在 gateway);
// server_online_users 在业务层无本地连接注册表,恒 0(presence 在 Redis)。
package metrics

import (
	"context"
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.opentelemetry.io/otel/trace"
)

var (
	// 消息处理耗时(message.send 从收到到 ack/error)。buckets 与 gateway 契约一致。
	MessageDuration = prometheus.NewHistogram(prometheus.HistogramOpts{
		Name:    "server_message_duration_seconds",
		Help:    "message.send 处理耗时(收到帧到 ack/error)",
		Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5},
	})
	// 上行消息计数(收到 message.send 帧,不论成败)。
	MessageInTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_message_in_total",
		Help: "收到的 message.send 帧计数",
	})
	// 上行消息处理结果分布(ok/error)。
	MessageOutTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "server_message_out_total",
		Help: "message.send 处理结果计数",
	}, []string{"result"})
	// ConvRateLimitedTotal 会话热点限流拒绝计数。
	ConvRateLimitedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_conversation_rate_limited_total",
		Help: "会话消息率超限被拒绝的消息数",
	})
	// DownlinkDirectTotal 定向下行(gRPC 流)成功投递计数。
	DownlinkDirectTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_downlink_direct_total",
		Help: "经 gRPC 下行流定向投递的帧数",
	})
	// DownlinkFallbackTotal pub/sub 兜底投递计数(副本未知/离线/发送失败)。
	DownlinkFallbackTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_downlink_fallback_total",
		Help: "回退 Redis pub/sub 投递的帧数",
	})
	// 当前活跃实时流连接数(本副本 gRPC edge 流;连接实体在 gateway)。
	WSConnections = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "server_ws_connections",
		Help: "当前活跃实时流连接数(gRPC edge 流,口径变化见 docs)",
	})
	// 实时流断连计数,按原因分类。
	WSDisconnectsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "server_ws_disconnects_total",
		Help: "实时流断连计数,按断连原因分类",
	}, []string{"reason"})
	// 在线用户数:业务层无本地连接注册表,恒 0 占位(口径见包注释)。
	OnlineUsers = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "server_online_users",
		Help: "当前在线用户数(业务层无本地连接,恒 0;多副本口径为近似值)",
	})
	// 单次消息广播的接收者数量分布。
	BroadcastRecipients = prometheus.NewHistogram(prometheus.HistogramOpts{
		Name:    "server_broadcast_recipients",
		Help:    "单次消息广播的接收者数量分布",
		Buckets: []float64{1, 2, 5, 10, 25, 50, 100, 250, 500, 1000},
	})
	// 通话信令事件计数,按事件类型。
	CallEventsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "server_call_events_total",
		Help: "通话信令事件计数",
	}, []string{"event"})
	// 当前进行中的通话数(近似,含振铃阶段)。
	ActiveCalls = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "server_active_calls",
		Help: "当前进行中的通话数(近似,含振铃阶段)",
	})
	// 前端 RUM web-vitals 数值分布。
	RumWebVitals = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "server_rum_web_vitals",
		Help:    "前端 RUM 上报的 web-vitals 数值分布",
		Buckets: []float64{0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10},
	}, []string{"name", "rating"})
	// HTTP 请求处理耗时。
	HTTPRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "http_request_duration_seconds",
		Help:    "HTTP 请求处理耗时",
		Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5},
	}, []string{"method", "route", "status"})
	// DB 单次操作耗时(pgx 查询计时埋点)。
	// buckets 上限补到 5s:全量读端点曾出现 p99 4.1s,原 1s 封顶会把尾部拍平(问题05)。
	DBQueryDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "db_query_duration_seconds",
		Help:    "DB 单次操作耗时",
		Buckets: []float64{0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5},
	}, []string{"model", "operation"})
	// DB 取连接等待耗时(显式 AcquireWrite 的排队时间,不含 SQL)。
	// 与 db_pool_acquire_wait_seconds_total(累计均值)互补:这里能算 P50/P95/P99。
	DBPoolAcquireDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "db_pool_acquire_duration_seconds",
		Help:    "从连接池取连接的等待耗时",
		Buckets: []float64{0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5},
	}, []string{"pool"})
	// Redis 单命令耗时(问题05:发号/幂等/限流/presence 全在 Redis,此前零可观测)。
	RedisCmdDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "redis_cmd_duration_seconds",
		Help:    "Redis 单命令耗时(含网络往返,pipeline 记在 cmd=pipeline)",
		Buckets: []float64{0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1},
	}, []string{"cmd"})
	// Redis 命令错误计数(redis.Nil 不算错误)。
	RedisErrorsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "redis_errors_total",
		Help: "Redis 命令错误计数(不含 redis.Nil)",
	}, []string{"cmd"})
	// Redis 客户端连接池状态在 db 包用 GaugeFunc 注册(见 db/observability.go),
	// 此处不建 GaugeVec,避免同名指标重复注册。
	// seq 计数器重建次数:每次 +1 表示删过一次 conv:seq 键(问题01 的直接信号)。
	SeqRebuildTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_seq_key_rebuild_total",
		Help: "seq 计数器被重建的次数(唯一索引确认冲突后触发)",
	})
	// seq 撞唯一索引次数(有界重试的触发次数,稳态应为 0)。
	SeqConflictTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_seq_conflict_total",
		Help: "插入消息时撞 uq_messages_conv_seq 的次数",
	})
	// MessageRejectedTotal 因业务校验被拒绝的消息数(按原因,问题 03 正文长度是首个 reason)。
	MessageRejectedTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "server_message_rejected_total",
		Help: "因业务校验被拒绝的消息数(按 reason 分类)",
	}, []string{"reason"})
	// ReplicaInfo 本副本标识(信息型 gauge,恒 1;问题 06 把 REPLICA_ID 接上,多副本排障用)。
	ReplicaInfo = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "server_replica_info",
		Help: "业务层副本标识(恒 1,按 replica 标签区分)",
	}, []string{"replica"})
	// DownlinkMissTotal 定向下行 NACK 补投成功次数(问题 04:在线但投错副本 → pub/sub 补投成功)。
	DownlinkMissTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_downlink_miss_total",
		Help: "定向下行未命中本地连接、pub/sub 补投成功的次数",
	})
	// DownlinkMissFailed NACK 补投失败次数(pub/sub publish 失败)。
	DownlinkMissFailed = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_downlink_miss_failed_total",
		Help: "定向下行 NACK 后 pub/sub 补投失败的次数",
	})
	// DownlinkMissUnknown NACK 无对应 pending 的次数(晚到/未知 trace)。
	DownlinkMissUnknown = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_downlink_miss_unknown_total",
		Help: "收到 DownlinkMiss 但查不到 pending 的次数(晚到/已清理)",
	})
	// AgentEventsDeliveredTotal agent 事件成功推送到 agent-server 的次数。
	AgentEventsDeliveredTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_agent_events_delivered_total",
		Help: "agent 事件推送成功次数(biz → agent-server webhook)",
	})
	// AgentEventsFailedTotal agent 事件重试耗尽仍失败的次数(巡检兜底可发现漏推)。
	AgentEventsFailedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_agent_events_failed_total",
		Help: "agent 事件重试耗尽仍失败的次数",
	})
	// AgentEventsDroppedTotal 事件队列满被丢弃的次数(事件是叫醒信号,可丢,巡检兜底)。
	AgentEventsDroppedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "server_agent_events_dropped_total",
		Help: "agent 事件队列满被丢弃的次数",
	})
)

func init() {
	prometheus.MustRegister(
		MessageDuration, MessageInTotal, MessageOutTotal, ConvRateLimitedTotal,
		DownlinkDirectTotal, DownlinkFallbackTotal,
		WSConnections, WSDisconnectsTotal, OnlineUsers,
		BroadcastRecipients, CallEventsTotal, ActiveCalls,
		RumWebVitals, HTTPRequestDuration, DBQueryDuration, DBPoolAcquireDuration,
		RedisCmdDuration, RedisErrorsTotal,
		SeqRebuildTotal, SeqConflictTotal,
		MessageRejectedTotal, ReplicaInfo,
		DownlinkMissTotal, DownlinkMissFailed, DownlinkMissUnknown,
		AgentEventsDeliveredTotal, AgentEventsFailedTotal, AgentEventsDroppedTotal,
	)
}

// Handler 返回 /metrics 的 promhttp 处理器(默认 Registry 含 go_*/process_* 指标)。
// EnableOpenMetrics=true 才会在 Accept 协商时输出 exemplar（Prometheus 2.54 默认抓取 OpenMetrics）。
func Handler() http.Handler {
	return promhttp.HandlerFor(prometheus.DefaultGatherer, promhttp.HandlerOpts{EnableOpenMetrics: true})
}

// ObserveWithExemplar 记录一次耗时；若调用链有 trace_id，则把 trace_id 作为 exemplar 标签。
// Grafana 的 Prometheus 数据源可用 exemplarTraceIdDestinations 直接跳到 Tempo。
func ObserveWithExemplar(ctx context.Context, o prometheus.Observer, sec float64) {
	if eo, ok := o.(prometheus.ExemplarObserver); ok {
		if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
			eo.ObserveWithExemplar(sec, prometheus.Labels{"trace_id": sc.TraceID().String()})
			return
		}
	}
	o.Observe(sec)
}

// ObserveDBPoolAcquire 记录一次从连接池取连接的等待耗时(秒)。
func ObserveDBPoolAcquire(pool string, sec float64) {
	DBPoolAcquireDuration.WithLabelValues(pool).Observe(sec)
}

// ObserveDbQuery 记录一次 DB 操作耗时(秒)。
func ObserveDbQuery(model, operation string, sec float64) {
	DBQueryDuration.WithLabelValues(model, operation).Observe(sec)
}

// ObserveRedisCmd 记录一次 Redis 命令耗时(秒);pipeline 用 cmd="pipeline"。
func ObserveRedisCmd(cmd string, sec float64) {
	RedisCmdDuration.WithLabelValues(cmd).Observe(sec)
}

// IncRedisError 记一次 Redis 命令错误(redis.Nil 不计)。
func IncRedisError(cmd string) { RedisErrorsTotal.WithLabelValues(cmd).Inc() }

// IncSeqRebuild 记一次 seq 计数器重建(删 conv:seq 键)。
func IncSeqRebuild() { SeqRebuildTotal.Inc() }

// IncSeqConflict 记一次 seq 唯一索引冲突。
func IncSeqConflict() { SeqConflictTotal.Inc() }

// SetReplica 记录本副本标识(问题 06:REPLICA_ID 接入排障链路)。
func SetReplica(id string) { ReplicaInfo.WithLabelValues(id).Set(1) }

// Register 注册自定义采集器(如 pgxpool 的 GaugeFunc)。
func Register(c prometheus.Collector) { prometheus.MustRegister(c) }
