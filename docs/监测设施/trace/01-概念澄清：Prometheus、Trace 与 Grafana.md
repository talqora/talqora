# 概念澄清：Prometheus、Trace 与 Grafana

> 这一篇只回答三件事：
> 1. Prometheus 为什么不是 trace 后端；
> 2. trace 的“时间线”到底是什么；
> 3. Grafana / Loki / Tempo 各自是什么角色。

---

## 1. 三种数据不是一回事

| 维度 | Metrics（指标） | Traces（链路） | Logs（日志） |
|---|---|---|---|
| 回答的问题 | 系统整体是否健康？吞吐/错误/延迟多少？ | 这一条请求慢在哪一段？ | 这一条请求具体发生了什么？ |
| 数据模型 | `(metric_name, labels, timestamp, value)` | `traceID` + 一棵 span 树（parent/child、开始/结束、属性、事件、link） | 带时间戳的结构化/非结构化事件 |
| 典型后端 | Prometheus、VictoriaMetrics、Mimir | Tempo、Jaeger、Zipkin、SkyWalking | Loki、ELK、ClickHouse |
| 查询方式 | PromQL，按 label 聚合 | traceID 精确查 / TraceQL 搜索 / 瀑布图 | 全文检索、label 过滤、traceID 关联 |
| 基数 | 必须低基数（label 取值有限） | 天生高基数（每条 trace 唯一） | 中高基数（可按 traceID 过滤，但不建议做 label） |
| 本项目 | Prometheus `:9090`（启用 exemplar-storage） | Tempo `:3200` / OTLP 经 Collector `:4318` | OTel Collector → Loki `:3100` |

**关键**：三者互补，不是互相替代。

---

## 2. Prometheus 的数据模型为什么装不下 trace

Prometheus 存储的是**时间序列**：

```text
http_request_duration_seconds_bucket{service="biz", route="/messages", le="0.1"} 12345 1760000000
```

一条样本只有四个要素：

```text
指标名 + 标签集合 + 时间戳 + 数值
```

而一个 trace 是：

```text
traceID = 4ade9e9f...
├─ gateway.message.send  (start=0ms, end=16.2ms, attrs={client_msg_id, user_id})
│   └─ biz.uplink        (start=0.9ms, end=15.9ms, attrs={...})
│       ├─ biz.members
│       ├─ biz.persist_message
│       │   ├─ db.pool.acquire
│       │   ├─ db.query
│       │   └─ redis.evalsha
│       └─ biz.fanout
│           └─ gateway.downlink
```

Prometheus 缺的不是“时间戳”，而是：

1. **没有 parent/child 关系**：无法表达 span 树；
2. **没有 span 生命周期**：一个 span 有 start/end/duration/status/events；
3. **没有高基数索引**：traceID/spanID 每条都不同，作为 label 会产生海量 series；
4. **没有完整属性**：消息体、SQL、异常栈、link 等不适合放进 label；
5. **查询语言不匹配**：PromQL 是聚合查询，不是“取一棵树”；
6. **保留/成本不匹配**：指标按分钟采样，trace 按请求存储，量级差几个数量级。

### 2.1 基数爆炸的直观计算

假设消息 7,000 msg/s，每条消息至少 20 个 span：

```text
7,000 × 20 = 140,000 spans/s
一天 = 140,000 × 86,400 ≈ 121 亿 spans
```

如果每个 span 的 `traceID` / `spanID` 做成 Prometheus label：

- 至少 121 亿个唯一 label 组合/天；
- Prometheus 的 inverted index、head block、查询内存都无法承受；
- 即使只保留 1 小时，也是数亿级 series。

所以“把 trace 存 Prometheus，用 traceID 当 label 查”在工程上不可行。

---

## 3. “时序数据按时间线组织每一个 trace”错在哪

时间线适合回答：

```text
过去 15 分钟，message.send 的 P99 是多少？
哪个服务在 10:55 出现错误尖峰？
```

它不适合回答：

```text
trace 4ade9e... 的第 7 个 span 为什么比第 6 个慢 12ms？
这个 span 的父 span 是谁？它属于哪个客户端消息？
```

Trace 的组织方式是 **traceID → span 树**，不是 **时间 → 指标点**。

Tempo 的 block 确实按时间分块（便于按时间范围检索），但它的核心索引是 **traceID**，查询入口是 `/api/traces/<traceID>` 或 TraceQL；它不会把一条 trace 拆成一条 Prometheus series。

---

## 4. Prometheus 在 trace 体系里的正确位置

Prometheus 不是没用，它负责：

- RED 指标：Rate、Errors、Duration；
- 资源指标：CPU、内存、goroutine、连接池；
- SLO/告警；
- **exemplar**：在指标样本上附带一个 traceID，让 Grafana 从指标尖峰跳到 trace。

### 4.1 Exemplar 是什么

Exemplar 是 Prometheus 2.26+ / OpenMetrics 的能力：

```text
http_request_duration_seconds_bucket{le="0.5"} 1234 # {traceID="4ade9e..."} 1760000000
```

它**不改变 Prometheus 的存储模型**，只是在样本上多挂一个 traceID。Grafana 可以配置：

```text
Prometheus 面板 → Exemplar → 点击 → Tempo 打开 trace
```

这样既保留低基数指标，又能从异常点跳到高基数 trace。

> 当前项目**已启用 exemplar**：Prometheus 开启 `--enable-feature=exemplar-storage`，biz/gateway 的耗时直方图用 `ObserveWithExemplar` 写入 `trace_id`；Grafana Prometheus 数据源配置了 `exemplarTraceIdDestinations`。

---

## 5. Grafana、Tempo、Loki 的角色

| 组件 | 是不是存储 | 作用 | 能不能替代另一个 |
|---|---|---|---|
| **Tempo** | 是（trace 后端） | 存 span、按 traceID/TraceQL 查询、返回瀑布图数据 | 不能被 Prometheus 替代 |
| **Prometheus** | 是（metrics 后端） | 存指标、告警、SLO | 不能被 Tempo 替代 |
| **Loki** | 是（logs 后端） | 聚合日志、按 label/全文/traceID 查日志 | 不是 trace 必需；做日志关联时用 |
| **Grafana** | **不是存储** | 数据源代理、查询编辑器、面板/Explore、关联跳转 | 不是必需；Tempo API/Jaeger UI 也能查 |

### 5.1 Grafana 有必要吗

分两种目标：

1. **只想按 traceID 看一条链路**：不必需。Tempo 有 `/api/traces/<id>`，Jaeger UI 也能看。
2. **想把 metrics / traces / logs 放在一个排障入口**：有必要/很有价值。Grafana 是统一查询与可视化层，且本仓库已经部署了 Prometheus + Grafana。

Grafana **不负责存储**，所以“trace 存 Grafana”是不准确的；准确说法是“trace 存 Tempo，Grafana 查 Tempo”。

---

## 6. 标准架构图

```mermaid
flowchart LR
  APP["应用 / OTel SDK"] -->|OTLP traces| COL["OTel Collector"]
  APP -->|/metrics| PROM["Prometheus"]
  COL -->|traces| TEMPO["Tempo"]
  COL -->|span metrics| PROM
  PROM --> GRAFANA["Grafana"]
  TEMPO --> GRAFANA
  LOGS["应用日志"] --> LOKI["Loki"]
  LOKI --> GRAFANA
  GRAFANA -->|traceID / TraceQL| TEMPO
  GRAFANA -->|PromQL| PROM
  GRAFANA -->|LogQL| LOKI
```

本项目的**当前形态**：

```text
biz/gateway --OTLP/HTTP--> OTel Collector :4318
OTel Collector --OTLP/gRPC--> Tempo :4317
biz/gateway --/metrics--> Prometheus :3007/:8090
Grafana --> Tempo :3200
Grafana --> Prometheus :9090
Grafana --> Loki :3100
应用日志 --> logs/ourchat-*.log --filelog--> OTel Collector --> Loki
```

生产目标形态见 [04-目标架构与最佳实践.md](./04-目标架构与最佳实践.md)。

---

## 7. 一句话记忆

> **Prometheus 存“指标随时间的数值”，Tempo 存“请求的 span 树”，Loki 存“日志事件”，Grafana 是“查它们的地方”。**
