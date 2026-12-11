# 常见问题 FAQ

---

## Q1：Prometheus 不是也能存很多数据吗？为什么不能存 trace？

能存“很多指标”，不能存“trace 的 span 树”。

Prometheus 的样本是：

```text
(metric_name, labels, timestamp, value)
```

它没有 parent/child、span start/end、events、links，也不适合把 `traceID`/`spanID` 做成 label（基数爆炸）。

trace 应该存 **Tempo/Jaeger/Zipkin/SkyWalking** 这类 trace 后端。

---

## Q2：Tempo 是什么？是这次新引入的吗？

Tempo 是 Grafana Labs 的 trace 后端：

- 接收 OTLP；
- 按 traceID 存/查 span；
- 支持 TraceQL；
- 生产用对象存储，dev 用本地盘。

是本次 trace 模块引入的：之前仓库只有 Prometheus + Grafana 指标栈。

详见 [02-Tempo 详解.md](./02-Tempo%20详解.md)。

---

## Q3：标准方案是不是在 Prometheus 里用 traceID 查链路？

不是。

标准是：

```text
traceID 查询 → Tempo/Jaeger/Zipkin → 瀑布图
```

Prometheus 里最多通过 **exemplar** 挂一个 traceID，点击后跳到 Tempo；trace 本身不在 Prometheus。

---

## Q4：时序数据能按时间线组织每一个 trace 吗？

不能。

时间线适合指标：

```text
过去 15 分钟 P99 是多少？
```

trace 是：

```text
traceID → span 树（parent/child）
```

Tempo 的 block 按时间分块，但查询核心是 traceID/TraceQL，不是把 trace 变成 Prometheus series。

---

## Q5：Grafana 的作用是什么？有必要吗？

Grafana 是**查询与可视化层**，不是存储。

- trace 存 Tempo；
- metrics 存 Prometheus；
- logs 存 Loki；
- Grafana 查它们并展示。

不是 trace 的必需组件：Tempo API / Jaeger UI 也能看 trace。但要做 metrics + traces + logs 统一排障，Grafana 很有价值；本仓库已经部署，边际成本低。

---

## Q6：Loki 必须接吗？

对 trace 不是必需。

- 只按 traceID 看链路：Tempo + Grafana/Jaeger 足够；
- 想从 trace 跳到同一请求日志：需要日志后端，Loki 是自然选择（ELK/ClickHouse 也可）；
- 当前日志只写文件，Grafana 不能直接查。

当前 dev 已接入 Loki（Collector filelog → Loki），并配置了 trace/log 双向关联；它不是 trace 正确性的前置条件。

---

## Q7：为什么 trace 不是 100% 全量？

采样：

- dev 可 100%；
- 生产 head sampling 100% + Collector tail sampling 5–10%；
- 错误/慢请求用 Collector tail sampling 全采；
- 100% 追 7k msg/s 成本高，且会污染性能测试。

看不到某条 trace，先确认采样比例、时间范围、retention。

---

## Q8：为什么 Grafana Trace 列表里 Name 是 `gateway.message.send`，我筛的是 `gateway.downlink`？

TraceQL Search 是**按 span 匹配 trace**：

- `tableType=traces`：返回 trace，Name 列是**根 span**；
- `tableType=spans`：返回匹配的 span，Name 列才是实际 span。

下行表用 `tableType=spans`，所以能看到 `gateway.downlink`；消息表用 `traces`，Name 是根 `gateway.message.send`。

---

## Q9：为什么 `gateway.downlink` 显示“已投递”，客户端却没收到？

`gateway.delivered=true` 只表示：

```text
帧已写进目标连接的 send channel
```

不代表：

- socket 已写出；
- 客户端已读走；
- 客户端已处理。

现在有 `gateway.downlink.write`（真正写 socket）span；客户端读走/处理/ack 仍没有 span，这是剩余边界。

---

## Q10：Tempo 数据存在哪？能保留多久？

当前 dev：

```text
Docker volume: our-chat-monitoring-tempo-data
容器路径: /var/tempo/traces
保留: 24h（block_retention）
```

生产应换对象存储 + 更长 retention。

---

## Q11：怎么按 traceID 查？

```bash
curl -s http://localhost:3200/api/traces/<32位traceID>
```

或 Grafana Explore → Tempo → 输入 traceID；或看板点击 Trace ID。

---

## Q12：`DownlinkFrame.TraceId` 是 OTel traceID 吗？

不是。

- `DownlinkFrame.TraceId` 是 `nextTraceID()` 生成的**业务 NACK 关联号**；
- `DownlinkFrame.Traceparent` 才是 OTel W3C traceparent。

排障时不要混。

---

## Q13：为什么客户端到 gateway 的耗时不在 trace 里？

客户端（web/harness）已经在 `message.send` 顶层携带 traceparent；gateway 会继承客户端 traceID。但客户端没有导出自己的 span，所以 trace 的根仍是 `gateway.message.send`，客户端内部耗时不可见。

---

## Q14：为什么 presence 心跳没有 trace？

心跳是高频操作（每秒数千次），逐次 trace 成本高、价值低。

用 metrics：

- `gateway_presence_operations_total`
- `gateway_presence_duration_seconds`
- `gateway_redis_pool_*`

错误/慢请求再通过采样 trace 定位。

---

## Q15：要不要上 OTel Collector？

当前 dev 已通过 Collector 转发；生产更应保留 Collector：

- batch/retry/memory_limiter；
- tail sampling；
- redaction；
- 多后端导出；
- 应用与后端解耦。

不是 P0 必需，是 P1 最佳实践。

---

## Q16：什么是 exemplar？

Prometheus 样本上的 traceID：

```text
http_request_duration_seconds_bucket{le="0.5"} 1234 # {traceID="..."}
```

当前已启用：Prometheus `--enable-feature=exemplar-storage`，biz/gateway 直方图写入 `trace_id`，Grafana 可点击 exemplar 跳到 Tempo。

---

## Q17：trace 里能放消息正文吗？

不要。

只放 ID/状态/耗时：

- ✅ `client_msg_id`、`conversation_id`、`user_id`、`seq`
- ❌ 消息正文、Token、手机号、文件 URL、密码

Tempo/Loki 都可能被多人查询，PII 风险高。

---

## Q18：为什么 Grafana 里没有嵌入式瀑布图？

Grafana 11.2 的 `traces` 面板在当前环境无法正常渲染；当前用 **Trace 列表 table + Trace ID 链接**，点击进 Explore 看瀑布图。

可选：升级 Grafana/插件、使用 Jaeger UI、或 Tempo Explore。

---

## Q19：Tempo 和 Jaeger 怎么选？

| 维度 | Tempo | Jaeger |
|---|---|---|
| 存储 | 对象存储，成本低 | Cassandra/ES，运维重 |
| 查询 | TraceQL | Jaeger UI/查询 |
| 与 Grafana | 原生集成 | 数据源集成 |
| 适合 | 云原生、成本敏感 | 已有 Jaeger 生态 |

本项目选 Tempo 是因为与 Grafana/Prometheus 同栈。

---

## Q20：当前达到最佳实践了吗？

**主消息链路已可用，但不是完整最佳实践。**

已完成（dev）：

- OTel 埋点、W3C 传播、Tempo、Grafana 独立看板、trace_id 日志、fallback traceparent；
- OTel Collector + 尾采样、Prometheus exemplar、Loki + filelog、客户端 traceparent、`gateway.downlink.write`、DB acquire 直方图、pprof、Prometheus 告警规则、SLO/日志看板。

仍未完成（生产/边界）：

- 客户端导出 span、客户端 ack span、mailbox/resume traceparent；
- Tempo 对象存储/HA、Alertmanager 外部通知渠道、持续 profiling、service graph、多集群；
- Grafana `traces` 瀑布面板限制。

路线图见 [09-实施路线图与验收清单.md](./09-实施路线图与验收清单.md)。
