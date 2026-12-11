# Tempo 详解：它是什么、怎么工作、本项目怎么用

> Tempo 是 Grafana Labs 开源的分布式追踪后端（trace store），不是指标库，也不是可视化 UI。
> 本项目使用 `grafana/tempo:2.6.1` 单二进制模式，作为 trace 的存储与查询后端。

---

## 1. Tempo 是什么

Tempo：

- 接收 **OTLP**（也兼容 Jaeger、Zipkin 等协议）；
- 把 span 组织成 **trace**，按 `traceID` 建索引；
- 把 trace 持久化为 **block**（生产通常写对象存储）；
- 提供 **TraceQL** 查询语言；
- 通过 HTTP API 返回 trace/span 数据，供 Grafana、Jaeger UI 等展示。

它**不负责**：

- 指标存储（那是 Prometheus）；
- 日志存储（那是 Loki）；
- 页面渲染（那是 Grafana/Jaeger UI）；
- 应用埋点（那是 OpenTelemetry SDK）。

### 1.1 是不是本次 trace 模块引入的

是。当前 trace 模块落地前，仓库只有 Prometheus + Grafana 指标栈；本轮新增：

- Tempo 容器与 `docker/monitoring/tempo.yaml`；
- Grafana `Tempo` 数据源（uid `tempo`）；
- biz/gateway 的 OTel SDK 与 OTLP 导出；
- 独立链路追踪看板 `talqora-tracing`。

---

## 2. 为什么需要 Tempo（而不是 Prometheus）

Prometheus 的时序模型无法表达 span 树。Tempo 的定位是：

| 能力 | Prometheus | Tempo |
|---|---|---|
| 存指标 | ✅ | ❌ |
| 存完整 span | ❌ | ✅ |
| 按 traceID 精确查 | ❌ | ✅ |
| parent/child 关系 | ❌ | ✅ |
| 瀑布图数据 | ❌ | ✅ |
| TraceQL 按属性搜索 | ❌ | ✅ |
| 低基数告警 | ✅ | ❌（需派生指标） |

两者是互补关系：Prometheus 发现“哪里慢了”，Tempo 回答“这条请求慢在哪一段”。

---

## 3. Tempo 的核心架构

Tempo 可以单二进制运行，也可以拆成微服务。核心组件：

```mermaid
flowchart LR
  SDK["OTel SDK / Collector"] -->|OTLP| DIST["distributor"]
  DIST --> ING["ingester"]
  ING -->|flush block| STORE["object storage / local filesystem"]
  QUERY["querier / query-frontend"] --> STORE
  QUERY --> ING
  COMP["compactor"] --> STORE
  GRAF["Grafana / Jaeger UI"] -->|TraceQL / traceID| QUERY
```

| 组件 | 职责 |
|---|---|
| **distributor** | 接收 OTLP，按 traceID 哈希分片，写入 ingester |
| **ingester** | 在内存中聚合 span，定期 flush 成 block；同时服务近期 trace 查询 |
| **querier** | 从 ingester + 对象存储检索 trace，执行 TraceQL |
| **query-frontend** | 查询排队、拆分、缓存（微服务模式） |
| **compactor** | 合并 block、执行保留期删除、去重 |
| **storage** | 本地文件系统（dev）或 S3/GCS/Azure Blob（prod） |

### 3.1 单二进制 vs 微服务

| 模式 | 适用 | 本项目 |
|---|---|---|
| 单二进制（monolithic） | 开发、小规模、单机 | ✅ `tempo -config.file=/etc/tempo.yaml` |
| 微服务（distributor/ingester/querier/compactor 分开） | 大规模、多租户、HA | 生产建议 |

单二进制内部仍然跑同样的组件，只是进程合一、配置简化。

---

## 4. 存储模型：block、WAL、对象存储

- **WAL**：ingester 写入前先落 WAL，进程崩溃可恢复；
- **block**：ingester 把一段时间内的 trace  flush 成不可变 block（默认 `max_block_duration: 5m`）；
- **compactor**：合并小 block、按 `block_retention` 删除过期数据；
- **对象存储**：生产把 block 写 S3/GCS/Azure；本地 dev 写 `/var/tempo/traces`。

本项目配置：

```yaml
storage:
  trace:
    backend: local
    local:
      path: /var/tempo/traces
    wal:
      path: /var/tempo/wal
compactor:
  compaction:
    block_retention: 24h
```

含义：

- 数据在 Docker volume `our-chat-monitoring-tempo-data`；
- 保留 **24 小时**；
- 没有对象存储、没有副本、没有 HA；
- 适合开发/验收，不适合生产长期保留。

---

## 5. TraceID 索引与 TraceQL

### 5.1 按 traceID 查询

Tempo 的核心能力：

```bash
curl -s http://localhost:3200/api/traces/<32位traceID>
```

返回该 trace 的所有 span（OTLP JSON）。Grafana 的 Trace 列表点击 Trace ID 就是走这条路。

### 5.2 TraceQL 搜索

TraceQL 用来按 span 属性筛选 trace：

```text
{ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }
{ name = "gateway.message.send" && span.client_msg_id = "probe-..." }
{ name = "gateway.message.send" && duration > 2s }
```

注意：

- TraceQL 搜索会扫描 block/ingester 数据，**不是所有属性都有倒排索引**；
- 属性越多、时间范围越大，查询越慢；
- 生产应控制 span 属性数量与基数，配合合理 retention。

本项目搜索 API：

```bash
curl -s --get 'http://localhost:3200/api/search' \
  --data-urlencode 'q={ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }' \
  --data-urlencode 'limit=20'
```

---

## 6. Tempo 的端口与协议

| 端口 | 协议 | 用途 | 本项目是否暴露到宿主机 |
|---|---|---|---|
| `3200` | HTTP | Tempo query API（`/api/search`、`/api/traces`） | ✅ `3200:3200` |
| `9096` | gRPC | Tempo 内部 gRPC（部分查询/服务图） | ❌ 仅容器网络 |
| `4317` | gRPC | OTLP gRPC 接收 | ❌ 仅容器网络（Collector → `tempo:4317`） |
| `4318` | HTTP | OTLP HTTP 接收 | ❌ 仅容器网络 |

本项目的 biz/gateway 向 `http://127.0.0.1:4318/v1/traces`（OTel Collector）发 OTLP/HTTP；Collector 再以 OTLP/gRPC 写 `tempo:4317`。Tempo 的 4317/4318 不再暴露到宿主机，避免和 Collector 端口冲突。

---

## 7. Tempo 的优缺点

### 优点

- 与 Grafana 集成好，部署简单；
- 使用对象存储，成本低；
- 按 traceID 查询高效；
- 支持 TraceQL；
- 可与 Prometheus（service graph/span metrics）、Loki（logs）联动。

### 限制

- 不是全文索引数据库，TraceQL 搜索比 ES 类后端更依赖块扫描；
- 本地单机没有 HA/副本；
- 默认不生成 span metrics，需要 metrics-generator 或 OTel Collector；
- 长期保留需要对象存储 + 生命周期策略；
- 查询性能与 block 大小、compactor、缓存配置相关。

---

## 8. 本项目 Tempo 配置逐项解释

`docker/monitoring/tempo.yaml`：

```yaml
server:
  http_listen_port: 3200
  grpc_listen_port: 9096

distributor:
  receivers:
    otlp:
      protocols:
        grpc: { endpoint: 0.0.0.0:4317 }
        http: { endpoint: 0.0.0.0:4318 }

ingester:
  max_block_duration: 5m

compactor:
  compaction:
    block_retention: 24h

storage:
  trace:
    backend: local
    local:
      path: /var/tempo/traces
    wal:
      path: /var/tempo/wal

usage_report:
  reporting_enabled: false
```

- `max_block_duration: 5m`：每 5 分钟切一个 block；越小查询越新，但 block 数越多；
- `block_retention: 24h`：compactor 删除 24h 前的 block；
- `backend: local`：开发用本地盘；生产改 S3/GCS；
- `usage_report: false`：关闭匿名使用统计。

---

## 9. 生产化建议

| 项 | 开发（当前） | 生产建议 |
|---|---|---|
| 部署 | 单二进制 | 微服务 / HA，至少 2 副本 |
| 存储 | local `/var/tempo/traces` | S3/GCS/Azure + 生命周期 |
| 保留 | 24h | 7–30 天（按合规/成本） |
| 采样 | head 100%（dev） | head 100% + Collector 尾采样 5–10% |
| 接收 | 应用 → Collector :4318 | OTel Collector（batch/retry/redaction/tail sampling） |
| 安全 | 本机端口 | 内网/TLS/鉴权，不暴露公网 |
| 监控 | 无 | Tempo 自身 metrics + 告警（ingester/compactor/query） |
| 多租户 | 单租户 | `X-Scope-OrgID` + 租户隔离 |

Tempo 不是“装完就完事”的组件：**采样、保留期、对象存储、compactor、查询缓存**共同决定成本和可用性。

---

## 10. 排障命令

```bash
# 健康
curl -s localhost:3200/ready

# 搜索
curl -s --get 'http://localhost:3200/api/search' \
  --data-urlencode 'q={ resource.service.name = "our-chat-gateway" }' \
  --data-urlencode 'limit=5'

# 按 traceID 取完整链路
curl -s http://localhost:3200/api/traces/<traceID>

# 容器日志
docker logs our-chat-tempo --tail 100

# 存储占用
docker exec our-chat-tempo du -sh /var/tempo/traces /var/tempo/wal
```

常见问题：

- `/ready` 返回 `Ingester not ready`：启动后等待 15s 左右；
- 搜索为空但按 traceID 能查到：检查时间范围、TraceQL、ingester flush 状态；
- Grafana 查询报 `unsupported query type`：Grafana/Tempo 插件版本或查询模型问题，当前看板已改用 Trace 列表 table；
- 磁盘满：Tempo local 存储会写满 Docker volume，生产必须对象存储 + 保留策略。
