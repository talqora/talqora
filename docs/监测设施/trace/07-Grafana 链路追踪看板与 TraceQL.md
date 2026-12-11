# Grafana 链路追踪看板与 TraceQL

> 目标：trace 查询单独一个看板，不混在服务指标页。
> 当前看板：`talqora-tracing`（UID），文件 `docker/monitoring/grafana/dashboards-observability/talqora-tracing.json`。

---

## 1. 看板结构

| 面板 | 数据源 | 查询 | 作用 |
|---|---|---|---|
| 消息发送链路 · Trace 列表 | Tempo | TraceQL Search：`service.name=our-chat-gateway` + `name=gateway.message.send` | 最近 15 分钟消息 trace |
| 下行投递链路 · Trace 列表 | Tempo | `name=gateway.downlink`，`tableType=spans` | 直接显示实际下行 span |
| 连接生命周期 · Trace 列表 | Tempo | `name=ws.connection` | 最近连接 |
| TraceQL 使用说明 | Text | — | 查询方式/存储边界 |

看板地址：

```text
http://localhost:3001/d/talqora-tracing
```

配套看板：

```text
http://localhost:3001/d/talqora-overview   # 服务指标
http://localhost:3001/d/talqora-tracing    # 本页 trace
http://localhost:3001/d/talqora-logs       # Loki 日志
http://localhost:3001/d/talqora-slo        # SLO/观测面健康
```

`talqora-overview` 已移除 trace 行/面板；presence/Redis 池等 metrics 仍保留。

---

## 2. 为什么用 table 而不是 traces 瀑布面板

Grafana 11.2 的 `traces` 面板在当前环境实测无法正常渲染（返回空/无数据），因此使用 **table 面板 + Tempo Trace 列表**：

- `tableType=traces`：一行一个 trace，Name 列是**根 span**；
- `tableType=spans`：一行一个匹配 span（下行表用它，Name 列直接是 `gateway.downlink`）；
- Trace ID 列带内部 link，点击进入 Explore 看瀑布图；
- 瀑布图里可看到 `gateway.downlink.write`（真正写 socket）与 `db.pool.acquire`（取连接等待）。

这不是“没有 trace 可视化”，而是：

```text
看板：Trace 列表（按时间/服务/span 名筛选）
点击 Trace ID → Tempo Explore 瀑布图（完整 span 树）
```

如果必须嵌入式瀑布图，可选：

1. 升级 Grafana/Tempo 插件到兼容版本；
2. 使用 Jaeger UI；
3. 使用 Tempo Explore 作为主入口。

---

## 3. TraceQL 常用查询

### 3.1 消息发送

```text
{ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }
```

### 3.2 按业务键

```text
{ name = "gateway.message.send" && span.client_msg_id = "probe-1796961582255" }
```

### 3.3 按会话

```text
{ name = "biz.persist_message" && span.conversation_id = "single_10229_10230" }
```

### 3.4 慢请求

```text
{ name = "gateway.message.send" && duration > 2s }
```

### 3.5 错误

```text
{ name = "gateway.message.send" && status = error }
```

### 3.6 下行

```text
{ name = "gateway.downlink" }
{ name = "gateway.downlink" && span.downlink.channel = "pubsub" }
```

> 属性名以实际 span 为准；`span.` 前缀用于 span 属性，`resource.` 用于资源属性。

---

## 4. 按 traceID 查

### 4.1 Tempo API

```bash
curl -s http://localhost:3200/api/traces/<32位traceID>
```

### 4.2 Grafana Explore

1. 打开 `http://localhost:3001/explore`；
2. 选择 `Tempo` 数据源；
3. 输入 32 位 traceID 或 TraceQL；
4. 查看瀑布图/span 详情。

### 4.3 看板表格

点击 Trace ID 列，Grafana 会用内部 link 打开对应 trace。

---

## 5. 当前看板配置要点

### 5.1 数据源

```yaml
- name: Tempo
  uid: tempo
  type: tempo
  access: proxy
  url: http://tempo:3200
```

### 5.2 TraceQL Search 过滤器

看板 target 使用：

```json
{
  "queryType": "traceqlSearch",
  "filters": [
    {"tag": "service.name", "scope": "resource", "operator": "=", "value": "our-chat-gateway", "valueType": "string"},
    {"tag": "name", "scope": "intrinsic", "operator": "=", "value": "gateway.message.send", "valueType": "string"}
  ],
  "limit": 20,
  "tableType": "traces"
}
```

注意：

- `valueType` 必须是 `string`，否则生成的 TraceQL 值不带引号，Tempo 会返回空；
- `name` 是 **intrinsic**，scope 用 `intrinsic`，不是 `span`；
- `tableType=traces` 显示根 span；要看实际匹配 span 用 `tableType=spans`。

### 5.3 刷新

- 看板 `refresh: 10s`；
- 刚产生 trace 后需等下一次刷新（或手动 Refresh）；
- Tempo ingester 可能有几秒延迟。

---

## 6. 看板与指标看板的边界

| 看板 | 内容 | 不该放什么 |
|---|---|---|
| `talqora-overview` | 连接、消息速率、P99、DB/Redis、presence、运行时 | 不放 trace 列表/瀑布图 |
| `talqora-tracing` | Tempo Trace 列表、TraceQL、traceID 入口 | 不放全量 RED/USE 指标 |
| 日志看板（规划） | Loki LogQL、错误日志、trace_id | 不放 trace 瀑布 |

通过 dashboard link 互相跳转，不混排。

---

## 7. 验证截图要点

已验证独立看板能显示：

- 消息 trace：`e51ac221db4e9dfa63853597efbce803`，`gateway.message.send`，9ms；
- 下行 span：同一 trace 下 `gateway.downlink`，4.08µs / 3.46µs；
- 连接 trace：`ws.connection`，11ms / 7.36min。

如果看到 `No data`：

1. 时间范围是否覆盖 trace；
2. 是否有新消息（连接扫描不发消息，消息表为空是正常的）；
3. 看板是否刚刷新（10s）；
4. Tempo `/api/search` 是否能查到。

---

## 8. 后续改进

- 把 `traces` 瀑布面板升级到可用版本，嵌入看板；
- 增加 TraceQL 变量（service/span/status）而不是硬编码；
- 增加“最近错误 trace”“P99 慢 trace”快捷筛选；
- 与 Loki 日志面板联动；
- 增加 trace 量/采样率/Tempo 查询延迟等观测面板。
