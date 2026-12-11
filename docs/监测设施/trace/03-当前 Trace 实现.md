# 当前 Trace 实现（代码级）

> 本文描述**仓库当前实际代码**，不是目标态。目标态见 [04-目标架构与最佳实践.md](./04-目标架构与最佳实践.md)。
> 当前已验证 trace：`c25b8c006302d3f3bf00c4b0ee4eaf78`，24 spans、0 error；补齐 `gateway.downlink.write` 后完整链路示例为 26 spans。

## 0. 当前架构（实际运行态）

```mermaid
flowchart LR
  C["client / harness"] -->|WS message.send| G["gateway :8090"]
  G -->|WS /ws| G
  G -->|gRPC UplinkFrame.traceparent| B["biz :3007 / gRPC :3008"]
  B -->|SQL| P[("PostgreSQL")]
  B -->|Redis Lua / 幂等 / 发号| R[("Redis")]
  B -->|gRPC DownlinkFrame.traceparent| G
  G -->|WS receiveMessage| C
  G -. OTLP/HTTP :4318 .-> C["OTel Collector :4317/:4318"]
  B -. OTLP/HTTP :4318 .-> C
  C -->|OTLP/gRPC| T["Tempo :3200"]
  G -. /metrics :8090 .-> M["Prometheus :9090"]
  B -. /metrics :3007 .-> M
  G -. logs/ourchat-*.log .-> C
  B -. logs/ourchat-*.log .-> C
  C -->|filelog| L["Loki :3100"]
  T --> GF["Grafana :3001"]
  M --> GF
  L --> GF
```

> 当前 traces 经 OTel Collector 尾采样后写 Tempo；日志经 Collector filelog 写 Loki；指标由 Prometheus 直接抓取。

---

## 1. 代码地图

| 文件 | 作用 |
|---|---|
| `biz/internal/observability/tracing.go` | biz OTel 初始化、W3C 传播、HTTP middleware、`Traceparent`/`ExtractTraceparent` |
| `gateway/internal/observability/tracing.go` | gateway 同上（与 biz 同构） |
| `gateway/internal/ws/server.go` | WS 握手、`ws.connection` span、presence 登记 |
| `gateway/internal/hub/conn.go` | 消息收发、`gateway.message.send/forward/ack`、连接关闭 |
| `gateway/internal/backplane/backplane.go` | Redis pub/sub 兜底下行，提取 traceparent，建 `gateway.downlink` |
| `gateway/cmd/gateway/main.go` | gRPC 下行的 `gateway.downlink`、OTel 初始化、logx |
| `biz/internal/realtime/edge_util.go` | gRPC 上行 `biz.uplink`、提取 traceparent |
| `biz/internal/realtime/handleUplink.go` | `message.send` 业务入口、`biz.members`、`biz.fanout` |
| `biz/internal/service/message.go` | `biz.persist_message`、DB acquire/query |
| `biz/internal/service/seq.go` | `biz.alloc_seq`、`biz.idempotency.check/mark` |
| `biz/internal/service/downlink.go` | `biz.downlink.publish/fanout/send`、traceparent 注入 |
| `biz/internal/db/db.go` | `db.pool.acquire`、`db.query` tracer |
| `biz/internal/db/observability.go` | `redis.*` / `redis.pipeline` span |
| `biz/internal/logx/logx.go`、`gateway/internal/logx/logx.go` | 日志自动注入 `trace_id`/`span_id` |
| `docker/monitoring/tempo.yaml` | Tempo 配置 |
| `docker/monitoring/otel-collector.yaml` | Collector：尾采样 → Tempo；filelog → Loki |
| `docker/monitoring/loki.yaml` | Loki 单机配置 |
| `docker/monitoring/alerts.yml` | Prometheus 告警规则 |
| `docker/monitoring/grafana/dashboards-observability/talqora-tracing.json` | 独立链路追踪看板 |
| `docker/monitoring/grafana/dashboards-observability/talqora-logs.json` | Loki 日志看板 |
| `docker/monitoring/grafana/dashboards-observability/talqora-slo.json` | SLO/观测面健康看板 |

---

## 2. 初始化

biz/gateway 启动时调用各自的 `observability.Init`：

```go
observability.Init(ctx, "our-chat-biz", cfg.ReplicaID)
observability.Init(ctx, "our-chat-gateway", cfg.ReplicaID)
```

行为：

- 若 `OTEL_SDK_DISABLED=true`：返回 no-op；
- 否则创建 OTLP/HTTP exporter，默认 `http://127.0.0.1:4318/v1/traces`；
- Resource：
  - `service.name = our-chat-biz / our-chat-gateway`
  - `service.instance.id = replica`
  - `deployment.environment = dev/prod`
- Sampler：`ParentBased(TraceIDRatioBased(ratio))`，默认 `0.1`，可用 `OTEL_TRACE_SAMPLE_RATIO` 覆盖；
- Propagator：W3C `traceparent` + `baggage`；
- Shutdown：退出时 3s 超时 flush。

> 当前应用向 **OTel Collector** 发 OTLP；Collector 做尾采样后写 Tempo。

---

## 3. 传播路径

### 3.1 HTTP

`observability.HTTPMiddleware`：

```text
入站 traceparent（如果有）
  → Extract
  → http.<METHOD> <path> server span
  → handler
```

跳过 `/metrics`、`/healthz`、`/health`，避免观测端点污染 trace。

### 3.2 WebSocket 消息

WebSocket 没有逐消息 header，所以：

1. 客户端（web `wsClient.ts` / perf harness）在帧顶层生成 `traceparent`；
2. gateway 收到 `message.send` 后解析 `traceparent`，创建 `gateway.message.send`（继承客户端 traceID，link 到 `ws.connection`）；
3. `c.forward` 创建 `gateway.message.forward`；
4. `upstream.Forward` 调 `observability.Traceparent(ctx)`，把 W3C traceparent 写入 `UplinkFrame.traceparent`；
5. biz `processFrame` 用 `observability.ExtractTraceparent(ctx, u.Traceparent)` 恢复父上下文；
6. biz 创建 `biz.uplink` server span。

> 客户端没有导出自己的 span，所以 trace 根仍是 gateway span；但 traceID 由客户端生成，客户端 RTT 与后端 trace 可对齐。旧客户端没有 `traceparent` 时 gateway 回退为新建 trace。

### 3.3 下行

1. biz `sendDirect` 创建 `biz.downlink.send`；
2. `observability.Traceparent(ctx)` 写入 `DownlinkFrame.traceparent`；
3. gateway `downlinkRouter.route` / backplane 提取；
4. 创建 `gateway.downlink`（Consumer span）；
5. `RouteToUser` 把帧投进目标连接的 `send` channel。

Redis pub/sub 兜底载荷也增加了 `traceparent` 字段（`downlinkPayload.Traceparent`），backplane 会解析。

---

## 4. Span 清单

| Span | 产生位置 | 父级 | 关键属性 | 说明 |
|---|---|---|---|---|
| `http.<METHOD> <path>` | biz/gateway HTTP middleware | 入站 traceparent 或 root | `http.method`、`http.target`、`http.status_code` | 登录/HTTP API/WS 握手 |
| `ws.connection` | `gateway/internal/ws/server.go` | root + link 到 `http.GET /ws` | `user_id`、`device_id`、`socket_id` | 连接生命周期；`Conn.close` 时 End |
| `gateway.message.send` | `hub/conn.go` `dispatch` / `dispatchConcurrent` | root + link 到 `ws.connection` | `client_msg_id`、`user_id`、`device_id` | 从收帧到 ack；Producer |
| `gateway.message.forward` | `hub/conn.go` `forward` | `gateway.message.send` | `client_msg_id`、`user_id`、`device_id`、`gateway.code` | 网关→biz 传输 |
| `gateway.message.ack` | `hub/conn.go` `deliverForwardResult` | `gateway.message.send` | `client_msg_id`、`gateway.code`、`gateway.result` | 分类计数 + 回投 |
| `biz.uplink` | `biz/internal/realtime/edge_util.go` | `gateway.message.send`（经 traceparent） | `client_msg_id`、`user_id`、`device_id`、`biz.status` | 业务入口 |
| `biz.members` | `handleUplink.go` | `biz.uplink` | `conversation_id` | 参与者查询 |
| `biz.persist_message` | `service/message.go` | `biz.uplink` | `conversation_id`、`client_msg_id` | 限流/幂等/发号/落库 |
| `biz.alloc_seq` | `service/seq.go` | `biz.persist_message` | `conversation_id`、`client_msg_id`、`alloc.fallback`、`alloc.seq`、`alloc.deduped` | 合并 Lua 分配 |
| `biz.idempotency.check` | `service/seq.go` | `biz.alloc_seq`（回退路径） | `conversation_id`、`client_msg_id`、`idempotent.hit` | 三段式幂等查询 |
| `biz.idempotency.mark` | `service/seq.go` | `biz.persist_message` | `conversation_id`、`client_msg_id` | SETNX 标记 |
| `db.pool.acquire` | `db/db.go` | `biz.persist_message` | `db.pool=write` | 热点落库取连接等待 |
| `db.query` | `db/db.go` `queryTracer` | 当前 span | `db.system=postgresql`、`db.sql.table`、`db.operation` | 单条 SQL；不含 acquire |
| `redis.<cmd>` | `db/observability.go` Hook | 当前 span | `redis.command` | 单命令 |
| `redis.pipeline` | `db/observability.go` | 当前 span | `redis.commands` | pipeline |
| `biz.fanout` | `handleUplink.go` | `biz.uplink` | `conversation_id` | 扇出段 |
| `biz.downlink.publish` | `service/downlink.go` | 当前 span | `user_id`、`downlink.type`、`downlink.inbox` | 非 Fanout 发布路径 |
| `biz.downlink.fanout` | `service/downlink.go` | `biz.fanout` | `downlink.users`、`downlink.type`、`direct/fallback_users` | 群扇出 |
| `biz.downlink.send` | `service/downlink.go` | `biz.downlink.fanout` | `gateway.replica`、`user_id`、`downlink.ok`、`downlink.fallback` | 单副本直发 |
| `gateway.downlink` | `gateway/cmd/gateway/main.go` / `backplane` | `biz.downlink.send` 或 `biz.downlink.fanout` | `user_id`、`downlink.channel=grpc/pubsub`、`gateway.delivered` | 下行入队 |
| `gateway.downlink.write` | `hub/conn.go` `writeLoop` | `gateway.downlink` / `gateway.message.ack` 等入队上下文 | `user_id`、`device_id`、`gateway.write.bytes` | 真正 `ws.WriteMessage` 写 socket |

> `gateway.downlink` 的 `gateway.delivered` 表示“是否投进目标连接 send channel”，**不代表客户端已读走 socket**。

---

## 5. 关键 ID 语义（不要混）

| 名称 | 来源 | 用途 | 是否 OTel traceID |
|---|---|---|---|
| `trace_id` / `traceID` | OTel SDK | 串起一条分布式 trace | ✅ |
| `span_id` / `spanID` | OTel SDK | 标识一个 span | —（span 级） |
| `clientMsgId` | 客户端生成 | 消息幂等/ack 收敛/业务关联 | ❌ |
| `seq` | Redis Lua 发号 | 会话内消息顺序 | ❌ |
| `dseq` | 设备邮箱 | 瞬态帧重放位点 | ❌ |
| `DownlinkFrame.TraceId` | `nextTraceID()` 原子序列 | **NACK 补投关联号**，不是 OTel traceID | ❌ |
| `DownlinkFrame.Traceparent` | OTel | 跨服务传播 | ✅（携带 traceparent 字符串） |

> 命名冲突是历史遗留：`DownlinkFrame.TraceId` 是业务关联号。读代码/排障时不要把它当 W3C traceID。

---

## 6. 采样与开销

当前 `.env.debug`：

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
OTEL_TRACE_SAMPLE_RATIO=1.0
OTEL_SDK_DISABLED=false
```

- dev 1.0 便于验收；
- 生产建议 head sampling 100% + Collector 尾采样（错误/慢全采、正常 5–10%）；
- 容量/S8 压测：`OTEL_TRACE_SAMPLE_RATIO=0.01` 或 `OTEL_SDK_DISABLED=true`。

**已知开销**：

- 每条消息新增约 6–10 个 span；
- OTLP/HTTP exporter 每 2s batch；
- 100% 采样下高吞吐会明显增加 CPU/网络/内存；
- 所以压测性能数字必须关闭 trace 或低采样。

---

## 7. 日志关联

`biz/internal/logx/logx.go` 与 `gateway/internal/logx/logx.go`：

```go
type traceHandler struct{ slog.Handler }

func (h traceHandler) Handle(ctx context.Context, r slog.Record) error {
    if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
        r.AddAttrs(
            slog.String("trace_id", sc.TraceID().String()),
            slog.String("span_id", sc.SpanID().String()),
        )
    }
    return h.Handler.Handle(ctx, r)
}
```

- 只有 `InfoContext/WarnContext/ErrorContext` 会带；
- 普通 `log.Info` 没有 ctx，不会带；
- 已改造的关键日志：
  - gateway 连接建立、presence 登记/续约/摘除、断连通知、上行失败；
  - biz 会话成员查询失败、消息落库失败、上行 5xx；
- 日志写 `logs/ourchat-*.log`，由 Collector filelog 采集到 Loki；Grafana `talqora-logs` 可直接按 `service_name` / JSON `level` / `trace_id` 查询。

---

### 7.1 pprof（可选）

- biz：`BIZ_PPROF_ADDR=127.0.0.1:6061`
- gateway：`GATEWAY_PPROF_ADDR=127.0.0.1:6062`
- 仅 loopback；生产不要对公网暴露。
- 用法：

```bash
go tool pprof http://127.0.0.1:6061/debug/pprof/profile?seconds=30
go tool pprof http://127.0.0.1:6062/debug/pprof/heap
```

## 8. Grafana 看板

独立看板：`docker/monitoring/grafana/dashboards-observability/talqora-tracing.json`

- UID：`talqora-tracing`
- 标题：`Talqora 链路追踪（Tempo）`
- 面板：
  1. `gateway.message.send` Trace 列表（`tableType=traces`）
  2. `gateway.downlink` 列表（`tableType=spans`，直接显示匹配 span）
  3. `ws.connection` 列表
  4. TraceQL 使用说明
- 服务监控看板 `talqora-overview` 已移除 trace 面板，只保留 metrics（包括 presence/Redis 池）。

当前限制：

- Grafana 11.2 的 `traces` 瀑布面板在本环境无法正常渲染；
- 用 **table + Trace ID 链接** 代替；点 Trace ID 进 Explore 看瀑布图。

---

## 9. 当前验证结果

最终验证 trace `c25b8c006302d3f3bf00c4b0ee4eaf78`：

```text
gateway.message.send
  gateway.message.forward
    biz.uplink
      biz.members
      biz.persist_message
        biz.alloc_seq / redis.evalsha
        db.pool.acquire
        db.query
        biz.idempotency.mark / redis.set
      biz.fanout
        biz.downlink.fanout
          biz.downlink.send
            gateway.downlink
  gateway.message.ack
```

结果：26 spans、0 error；`gateway.message.send` 与 `ws.connection` 通过 OTel link 关联；`gateway.downlink.write` 覆盖真正 socket 写出。

---

## 10. 当前实现与最佳实践的差距

| 差距 | 影响 | 状态/计划 |
|---|---|---|
| 客户端没有导出 span | trace 根仍是 gateway span；客户端内部耗时不可见 | traceparent 已注入；客户端 span 可作为 P2 |
| 客户端 ack 无 span | 能看 socket write，但看不到客户端读走/处理 | P2 |
| mailbox/resume 不带 traceparent | 重放帧无法回到原 trace | P2 |
| Tempo local 24h | 无对象存储/HA/长期保留 | 生产项 |
| Alertmanager 默认不外发 | 规则会进 Alertmanager UI，但 dev 没有外部通知渠道 | 生产接 webhook/企微/邮件 |
| DB acquire 只覆盖热点路径 | 其他 SQL 的池等待不可见 | P2 |
| 无持续 profiling | pprof 已开，但没有 Parca/Pyroscope 持续采样 | P2 |
| 无 service graph/span metrics | 只有 trace/TraceQL，没有自动服务拓扑 | P2 |
| Grafana 瀑布面板限制 | 当前用 Trace 列表 + Explore | 升级 Grafana/插件 |

已完成（本轮补齐）：OTel Collector + 尾采样、Prometheus exemplar、Loki + filelog、客户端 traceparent、`gateway.downlink.write`、DB acquire 直方图、pprof、Prometheus 告警规则、SLO/日志看板。
