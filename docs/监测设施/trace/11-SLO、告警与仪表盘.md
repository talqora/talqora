# SLO、告警与仪表盘

> 目标：把“能看 trace”升级为“能发现、能告警、能验收”。
> 当前 dev 已落地 Prometheus 规则 + Alertmanager + SLO 看板；阈值是 dev 基线，生产按真实 SLO 调整。

---

## 1. 看板矩阵

| 看板 | UID | 内容 |
|---|---|---|
| 服务监控总览 | `talqora-overview` | 连接、消息、DB/Redis、presence、运行时、DB acquire P95 |
| 链路追踪 | `talqora-tracing` | `gateway.message.send` / `gateway.downlink` / `ws.connection` Trace 列表 |
| 日志 | `talqora-logs` | Loki WARN/ERROR、日志速率、TraceID 跳转 |
| SLO / 观测面健康 | `talqora-slo` | 核心 SLI、趋势、Tempo/Loki/Collector UP |

```text
http://localhost:3001/d/talqora-overview
http://localhost:3001/d/talqora-tracing
http://localhost:3001/d/talqora-logs
http://localhost:3001/d/talqora-slo
```

Alertmanager：

```text
http://localhost:9093
```

---

## 2. SLO 口径（dev 基线）

| SLI | PromQL | dev 目标 |
|---|---|---|
| 消息 ack P99 | `histogram_quantile(0.99, sum by (le) (rate(server_message_duration_seconds_bucket{job="our-chat-biz"}[5m])))` | < 500ms |
| 消息错误率 | `sum(rate(server_message_out_total{result="error"}[5m])) / clamp_min(sum(rate(server_message_out_total[5m])), 0.001)` | < 1% |
| 网关上行 P99 | `histogram_quantile(0.99, sum by (le) (rate(gateway_uplink_duration_seconds_bucket{job="our-chat-gateway"}[5m])))` | < 1s |
| presence 错误速率 | `sum(rate(gateway_presence_operations_total{result="error"}[5m]))` | < 0.1/s |
| DB 取连接 P95 | `histogram_quantile(0.95, sum by (le, pool) (rate(db_pool_acquire_duration_seconds_bucket{job="our-chat-biz"}[5m])))` | < 100ms |
| 观测面 UP | `sum(up{job=~"tempo|loki|otel-collector|alertmanager"})` | = 4 |

> 错误率/P99 是“症状”指标；根因看 trace + DB/Redis/池 + 日志。

---

## 3. 告警规则

文件：`docker/monitoring/alerts.yml`

| 告警 | 条件 | 级别 |
|---|---|---|
| `OurChatGatewayUplinkP99High` | gateway 上行 P99 > 1s，持续 5m | warning |
| `OurChatMessageErrorRateHigh` | 消息错误率 > 1%，持续 5m | critical |
| `OurChatPresenceOperationErrors` | presence 错误 > 1/s，持续 5m | warning |
| `OurChatDBPoolWaitHigh` | DB 取连接 P95 > 100ms，持续 5m | warning |
| `OurChatRedisErrors` | Redis 错误 > 0，持续 5m | warning |
| `OurChatTempoDown` | `up{job="tempo"}=0`，持续 2m | critical |
| `OurChatLokiDown` | `up{job="loki"}=0`，持续 2m | critical |
| `OurChatOtelCollectorDown` | `up{job="otel-collector"}=0`，持续 2m | critical |

Prometheus 已配置：

```yaml
rule_files:
  - /etc/prometheus/alerts.yml
alerting:
  alertmanagers:
    - static_configs:
        - targets: ['alertmanager:9093']
```

Alertmanager 配置：dev 用 `docker/monitoring/alertmanager.yml`，生产用 `alertmanager.prod.yml`（默认不外发；接 webhook/企微/邮件时再配 receiver）。Grafana SLO 看板的“观测面 UP”包含 Tempo/Loki/Collector/Alertmanager 四个 job。

---

## 4. 排障 Runbook

### 4.1 消息 P99 / 错误率升高

1. 打开 `talqora-slo` 确认是 P99 还是错误率；
2. `talqora-overview` 看 DB 查询 P99、DB 取连接 P95、Redis、CPU/RSS；
3. `talqora-tracing` 按 `gateway.message.send` 找慢 trace；
4. 展开 trace：
   - `biz.persist_message` 慢 → `db.pool.acquire` / `db.query` / `redis.*`；
   - `gateway.message.forward` 慢 → gRPC 流/biz；
   - `gateway.downlink.write` 慢 → 客户端读得慢/网络；
5. `talqora-logs` 用 trace_id 查同一请求日志；
6. 需要 CPU/锁/GC：`go tool pprof http://127.0.0.1:6061/debug/pprof/profile`（biz）或 `:6062`（gateway）。

### 4.2 presence 错误

- `gateway_presence_operations_total{result="error"}` 按 op 拆；
- `gateway_presence_duration_seconds` P95；
- `gateway_redis_pool_*`：total/idle/stale/timeouts；
- 日志 `presence 登记/续约/摘除失败`（带 trace_id）。

### 4.3 观测面自身故障

- `OurChatTempoDown` / `OurChatLokiDown` / `OurChatOtelCollectorDown`；
- 业务不应因观测栈故障而失败（OTLP exporter 异步、失败只丢观测数据）；
- 检查容器、端口、磁盘、对象存储、Collector 队列。

---

## 5. 生产化清单

- [ ] SLO 按业务重新定义（当前 dev 阈值）
- [ ] Alertmanager 接通知渠道 + 抑制规则
- [ ] Tempo 对象存储 + retention/compactor
- [ ] Loki 对象存储 + retention
- [ ] Collector 多副本 + TLS + redaction
- [ ] Grafana SSO/关闭匿名
- [ ] 告警演练（触发/恢复/静默）
- [ ] 观测组件自身的 SLO（采集延迟、丢弃率）
