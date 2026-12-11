# our-chat 链路追踪（Trace）设计与实现

> 目录：`docs/监测设施/trace/`
> 适用：`our-chat` 全 Go 实时链路（web/harness → gateway → biz → PostgreSQL / Redis → gateway → client）
> 目标：把“消息为什么慢/失败”从指标猜测升级为 **按 traceID 看完整调用链**，并明确与 Prometheus、Grafana、Loki 的边界。

---

## 0. 先给结论

| 问题 | 结论 |
|---|---|
| Trace 存在 Prometheus 里吗？ | **不是。** Prometheus 是 metrics（指标）时序库，不存 span/trace。 |
| Trace 存哪里？ | 本项目存 **Grafana Tempo**；生产可换 Tempo 对象存储、Jaeger、Zipkin、SkyWalking 等。 |
| Prometheus 的时序数据能按时间线组织每个 trace 吗？ | **不能。** 时序是 `(metric, labels, timestamp, value)`；trace 是 `traceID` 串起来的 span 树，有 parent/child、事件、link。 |
| 用 traceID 查链路的标准入口？ | Tempo Explore / Jaeger UI / Grafana；不是 Prometheus。 |
| Grafana 是什么？ | **查询与可视化层**，不是存储。Tempo 存 trace，Prometheus 存指标，Grafana 查它们。 |
| Grafana 有必要吗？ | 不是 trace 的必需组件；但要做 metrics + traces + logs 统一排障，Grafana 很有价值。 |
| Loki 必须接吗？ | 对 trace 不是必需；要做“三支柱”日志关联，建议接 Loki（或 ELK/ClickHouse 等）。 |
| 当前实现达到最佳实践了吗？ | **dev/prod compose 均已接入三支柱**：OTel Collector + Tempo + Prometheus exemplar + Loki + Alertmanager + Grafana；生产仍缺 Tempo 对象存储/HA、外部通知渠道、持续 profiling、多集群。 |

---

## 1. 当前实现一句话

`gateway.message.send` 创建 trace，经 `UplinkFrame.traceparent` 传到 `biz.uplink`，再展开 `biz.members` / `biz.persist_message` / `biz.alloc_seq` / `biz.idempotency` / `db.pool.acquire` / `db.query` / `redis.*` / `biz.fanout` / `biz.downlink`，最后经 `DownlinkFrame.traceparent` 回到 `gateway.downlink`。日志通过 `slog` handler 自动带 `trace_id` / `span_id`。

已验证 trace：`c25b8c006302d3f3bf00c4b0ee4eaf78`（24 spans、0 error）；后补的 `gateway.downlink.write` 使完整链路示例达到 26 spans。

---

## 2. 文档索引（一点一文档）

| 文档 | 内容 |
|---|---|
| [01-概念澄清：Prometheus、Trace 与 Grafana.md](./01-概念澄清：Prometheus、Trace%20与%20Grafana.md) | 为什么 Prometheus 不能存 trace；时序模型 vs span 树；exemplar 的正确位置 |
| [02-Tempo 详解.md](./02-Tempo%20详解.md) | Tempo 是什么、架构、存储、TraceQL、部署模式、本项目配置 |
| [03-当前 Trace 实现.md](./03-当前%20Trace%20实现.md) | 代码结构、初始化、传播、span 清单、采样、日志关联、现状 |
| [04-目标架构与最佳实践.md](./04-目标架构与最佳实践.md) | OTel Collector、尾采样、Tempo 对象存储、Prometheus exemplar、Loki、Grafana、SLO/安全 |
| [05-消息链路业务逻辑与逐段解析.md](./05-消息链路业务逻辑与逐段解析.md) | 客户端→网关→biz→DB/Redis→下行的逐步解析；关键 ID 语义；失败路径 |
| [06-Tempo 部署与运维.md](./06-Tempo%20部署与运维.md) | compose、端口、存储、保留期、扩容、备份、排障、容量估算 |
| [07-Grafana 链路追踪看板与 TraceQL.md](./07-Grafana%20链路追踪看板与%20TraceQL.md) | 独立看板、Trace 列表、TraceQL 示例、traceID 查询、当前限制 |
| [08-日志、Loki 与 trace 关联.md](./08-日志、Loki%20与%20trace%20关联.md) | 当前日志、trace_id 注入、Loki 方案、标签纪律、Grafana derived field |
| [09-实施路线图与验收清单.md](./09-实施路线图与验收清单.md) | P0/P1/P2、任务拆解、验收标准、风险与回滚 |
| [10-常见问题 FAQ.md](./10-常见问题%20FAQ.md) | 高频误解：trace 存哪、为什么不全、Grafana/Loki 是否必需、表里 Name 为什么不是根 |
| [11-SLO、告警与仪表盘.md](./11-SLO、告警与仪表盘.md) | SLO 口径、告警规则、Alertmanager、看板矩阵与 Runbook |
| [12-本地运行验收记录.md](./12-本地运行验收记录.md) | 2026-12-11 本地完整栈健康、trace/metrics/logs/告警验收快照 |

> 更高层的 Metrics/Traces/Logs/Profiles 方法论文档见：[`../性能观测与排查标准方案.md`](../性能观测与排查标准方案.md)。

---

## 3. 当前组件与端口

| 组件 | 版本/端口 | 作用 | 本仓库位置 |
|---|---|---|---|
| OpenTelemetry SDK（Go） | biz / gateway 各自内置 | 生成 span、W3C 传播、OTLP 导出 | `biz/internal/observability/`、`gateway/internal/observability/` |
| OTel Collector | `otel/opentelemetry-collector-contrib:0.162.0`，`:4317/:4318` | 批处理、尾采样、文件日志采集 | `docker/monitoring/otel-collector.yaml` |
| Tempo | `grafana/tempo:2.6.1`，HTTP `:3200`，OTLP 仅容器内 `tempo:4317` | trace 存储与查询 | `docker/monitoring/tempo.yaml` |
| Prometheus | `prom/prometheus:v2.54.1`，`:9090`，启用 exemplar-storage | metrics 存储与查询 | `docker/monitoring/prometheus.yml`、`alerts.yml` |
| Grafana | `grafana/grafana:11.2.0`，`:3001` | 查询/可视化层；Prometheus + Tempo + Loki 数据源 | `docker/monitoring/grafana/` |
| Loki | `grafana/loki:3.7.8`，`:3100` | 日志聚合；Collector filelog → Loki | `docker/monitoring/loki.yaml` |
| Alertmanager | `prom/alertmanager:v0.27.0`，`:9093` | 告警路由/静默/通知（dev 不外发） | `docker/monitoring/alertmanager.yml` |

---

## 4. 快速使用

```bash
# 1) 启动监控栈（Grafana 账号密码从 docker/.env.debug 读取）
make monitoring
# 等价于：
# docker compose --env-file docker/.env.debug -f docker/monitoring/docker-compose.monitoring.yml up -d

# 2) 启动 biz / gateway（OTEL_EXPORTER_OTLP_ENDPOINT 指向 Collector :4318）
make build
set -a; . docker/.env.debug; set +a
mkdir -p logs
/tmp/ourchat-biz >> logs/ourchat-biz.log 2>&1 &
/tmp/ourchat-gateway >> logs/ourchat-gateway.log 2>&1 &

# 3) 产生一条消息 trace（客户端会带 traceparent）
cd perf && node gw-probe.mjs

# 4) 查 Tempo
curl -s 'http://localhost:3200/api/search?q=%7B%20resource.service.name%20%3D%20%22our-chat-gateway%22%20%26%26%20name%20%3D%20%22gateway.message.send%22%20%7D&limit=5'

# 5) Grafana 看板
open http://localhost:3001/d/talqora-overview   # 指标
open http://localhost:3001/d/talqora-tracing    # trace
open http://localhost:3001/d/talqora-logs      # 日志
open http://localhost:3001/d/talqora-slo       # SLO/观测面健康
```

---

## 5. 维护约定

- 新增业务链路时，先问三个问题：
  1. 这段是否有独立的 **span 名称**与 **parent**？
  2. 跨进程/跨异步队列是否携带 **traceparent**？
  3. 关键错误日志是否使用 `InfoContext/WarnContext/ErrorContext`，从而带 `trace_id`？
- **不要**把 `user_id`、`conversation_id`、`client_msg_id` 放进 Prometheus label；它们只进 span attribute / 日志。
- **不要**在生产开 100% head sampling；用 OTel Collector 尾采样保留错误/慢请求。
- 压测时先关 trace 或把 `OTEL_TRACE_SAMPLE_RATIO` 降到 `0.01`，避免观测开销污染性能数字。
