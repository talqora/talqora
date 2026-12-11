# 日志、Loki 与 trace 关联

> 结论先行：
> - **Loki 不是 trace 的必需组件**；trace 存 Tempo，日志存 Loki。
> - 但要做到“metrics → traces → logs”完整排障闭环，**建议接入 Loki**。
> - 当前 dev 已接入：应用日志写 `logs/ourchat-*.log`，OTel Collector filelog 采集后写 Loki；Grafana 已配置日志 → Tempo、Tempo → 日志关联。

---

## 1. 当前日志实现

### 1.1 输出

- biz/gateway 使用 `slog.NewJSONHandler(os.Stdout)`；
- `make start` 重定向到仓库内：
  - `logs/ourchat-biz.log`
  - `logs/ourchat-gateway.log`
- OTel Collector（`our-chat-otel-collector`）通过 `filelog` receiver 读取 `logs/`，写 Loki；
- Grafana 已配置 Loki 数据源和日志看板 `talqora-logs`。

### 1.2 trace_id 注入

`biz/internal/logx/logx.go`、`gateway/internal/logx/logx.go`：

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

只有使用 `InfoContext/WarnContext/ErrorContext` 的调用点才会带 trace_id。

已改造的关键日志：

- gateway：连接建立、presence 登记/续约/摘除、断连通知、上行失败；
- biz：会话成员查询失败、消息落库失败、上行 5xx。

### 1.3 当前能力边界

| 能力 | 当前 |
|---|---|
| 日志结构化 | ✅ JSON |
| trace_id/span_id | ✅ 关键日志 |
| 集中查询 | ✅ Loki（`service_name` label + JSON 过滤） |
| trace → log 跳转 | ✅ Tempo `tracesToLogsV2` |
| log → trace 跳转 | ✅ Loki derived field `trace_id` → Tempo |
| 日志保留/轮转 | Loki `retention_period: 168h`（dev） |

---

## 2. Loki 是什么

Loki 是 Grafana Labs 的日志聚合系统，设计理念类似 Prometheus：

- 只索引 **低基数 label**（service、level、replica）；
- 日志正文压缩存储，不建全文倒排索引；
- 用 LogQL 查询；
- 与 Grafana 集成好。

它**不是** trace 后端，也不是 metrics 后端。

---

## 3. 目标日志架构

```mermaid
flowchart LR
  APP["biz / gateway<br/>JSON logs + trace_id"] --> SHIP["Promtail / Alloy / OTel Collector"]
  SHIP --> LOKI["Loki"]
  LOKI --> GRAF["Grafana LogQL"]
  GRAF["trace_id 跳转"] --> TEMPO["Tempo"]
  TEMPO["Tempo trace"] --> GRAF
```

### 3.1 采集方式

| 方式 | 适用 |
|---|---|
| **Promtail** | 传统，读取容器/文件日志 |
| **Grafana Alloy** | Promtail 后继，统一采集 |
| **OTel Collector `filelog` receiver + `lokiexporter`** | 已在用 OTel 时统一 pipeline |
| 应用直接写 Loki | 不推荐（耦合后端） |

### 3.2 日志格式

保持 JSON，至少：

```json
{
  "time": "2026-12-11T11:59:42.265+08:00",
  "level": "ERROR",
  "msg": "消息落库失败",
  "service": "biz",
  "replica": "biz-1",
  "trace_id": "e51ac221db4e9dfa63853597efbce803",
  "span_id": "40dfdff2a06f8dc9",
  "conversation_id": "...",
  "client_msg_id": "...",
  "err": "..."
}
```

### 3.3 标签纪律

- ✅ `service_name`、`level`、`replica`、`env`；
- ❌ `trace_id`、`span_id`、`user_id`、`conversation_id` 作为 label；
- `trace_id` 放 JSON 字段，用 LogQL：

```logql
{service_name="biz"} | json | trace_id="e51ac221db4e9dfa63853597efbce803"
```

高基数 label 会导致 Loki 的 index 爆炸，和 Prometheus label 纪律一致。

---

## 4. Grafana 关联配置

### 4.1 Loki derived field → Tempo

Loki 数据源：

```yaml
jsonData:
  derivedFields:
    - datasourceUid: tempo
      matcherRegex: '"trace_id":"([a-f0-9]{32})"'
      name: TraceID
      url: '$${__value.raw}'
```

效果：日志行里的 `trace_id` 变成可点击链接，跳到 Tempo trace。

### 4.2 Tempo → Loki

Tempo 数据源：

```yaml
jsonData:
  tracesToLogsV2:
    datasourceUid: loki
    tags:
      - key: service.name
        value: service_name
    filterByTraceID: true
    filterBySpanID: false
```

效果：trace 瀑布图里点“Logs”查同一 trace_id 的日志。

### 4.3 注意

- Loki 的 `trace_id` 不要做 label；
- derived field 的正则要匹配 JSON 字段；
- 日志采样/限流：错误全量，成功日志按需；
- 不要记录消息正文、Token、手机号、文件 URL。

---

## 5. 是否必须接 Loki

| 目标 | 是否需要 Loki |
|---|---|
| 按 traceID 看链路 | ❌ 不需要；Tempo + Grafana/Jaeger 足够 |
| 看 span 为什么慢（CPU/GC/DB） | 不一定；Profiling/DB EXPLAIN 更直接 |
| 从 trace 跳到同一请求日志 | ✅ 需要日志后端 |
| 统一 metrics/traces/logs 排障 | ✅ 建议 |
| 合规日志留存/检索 | ✅ 需要日志后端（Loki/ELK/ClickHouse） |

**结论**：dev/prod compose 均已接入 Loki；生产应用通过共享日志卷写入，Collector filelog 采集。

---

## 6. Loki 部署（当前实现）

### 6.1 dev（已落地）

```yaml
services:
  loki:
    image: grafana/loki:3.7.8
    command: ['-config.file=/etc/loki/config.yaml']
    ports: ['3100:3100']
    volumes:
      - loki-data:/loki

  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.162.0
    volumes:
      - ../../logs:/var/log/ourchat:ro
      - ./otel-collector.yaml:/etc/otelcol-contrib/config.yaml:ro
```

- 应用日志路径：`logs/ourchat-biz.log`、`logs/ourchat-gateway.log`（`make start` 写入）；
- Collector `filelog` 接收 → `loki` exporter；
- Grafana Loki 数据源 + `talqora-logs` 看板；
- 日志保留：Loki `retention_period: 168h`（dev）。

> `make start` 才会把日志重定向到 `logs/`；`make dev` 是前台 stdout，Collector 不会采集。需要 Loki 时用 `make start`。
>
> 日志放在仓库 `logs/` 而不是 `/tmp`，因为 colima 只共享 `/Users`，`/tmp` 不在共享路径里。生产应使用容器 stdout / 节点日志采集，不要依赖宿主机文件。

### 6.2 prod

- Loki 微服务模式（distributor/ingester/querier/compactor）；
- 对象存储（S3/GCS）；
- 多租户 `X-Scope-OrgID`；
- 保留期/限流；
- Promtail/Alloy DaemonSet；
- Grafana 数据源 + derived fields。

### 6.3 备选

- ELK/OpenSearch：全文检索强，成本高；
- ClickHouse：高吞吐日志/分析；
- 云厂商日志服务。
Loki 不是唯一选择；与 Grafana 集成是它的优势。

---

## 7. 验收清单

- [ ] 应用日志 JSON 含 `trace_id`/`span_id`；
- [ ] Loki 能按 `service_name`、`level` 查询；
- [ ] `trace_id` 不作为 Loki label；
- [ ] Grafana 日志 → Tempo 跳转可用；
- [ ] Tempo → Loki 跳转可用；
- [ ] 日志保留期/容量符合要求；
- [ ] 敏感字段脱敏；
- [ ] 日志采集失败不影响业务。
