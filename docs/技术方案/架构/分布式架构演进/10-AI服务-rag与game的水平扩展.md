# 10 · AI 服务：rag 与 game 的水平扩展

> **2026-12-13 起 game agent 已下线**：生产 compose 不再创建 game-http / game-worker 容器（定义保留为注释）、nginx `/game/` 返回 404、Prometheus 停止抓取。`agent-server/apps/game-server` 代码保留，恢复步骤见 compose 注释。本文保留 game 部分的设计分析与验收口径，供恢复时直接复用；当前只需落地 rag 相关项。
>
> 结论：**rag/game 的“HTTP / worker 双角色”拆分方向是对的，但四个单机假设让它无法真正水平扩：**
> ① 文档与游戏产物写本地卷；② worker 一次只处理一个 run；③ 每个 SSE 连接新建一条 Redis 连接并 1s 轮询；④ Milvus/Pulsar 都是 standalone。
> 改造顺序：**先把状态搬出本地盘 → 再把 worker 并发化 → 再把 SSE 连接复用 → 最后扩 Milvus/Pulsar。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 双角色按 console script 区分，不靠环境变量 | `apps/rag-server/pyproject.toml:23-24`、`apps/game-server/pyproject.toml:18-19`（game 已下线） |
| rag-http 用 `uvicorn.run(...)` 单进程，无 `workers` | `apps/rag-server/src/rag_server/main.py:94-101` |
| worker 只消费队列，无 HTTP | `apps/rag-server/src/rag_server/worker.py:1,47-68` |
| 端口 3101（game 3102 已下线） | `settings.py:27` |
| 上传文档全量 `await file.read()`，落本地 `storage/documents/{user_id}/` | `modules/documents/router.py:54-60`、`documents/service.py:65-98` |
| 游戏产物落本地 `storage/artifacts/{run_id}/`（已下线，代码保留） | `modules/game/service.py:187-191`、`settings.py:55` |
| 生产 compose 用 `rag_storage` 卷，HTTP 与 worker 共享（game_storage 已注释） | `agent-server/docker/docker-compose.prod.yml:212,243,316` |
| SSE = PG `run_events`（真相源）+ Redis pub/sub + watermark 去重 | `modules/runs/router.py:70-115`、`agent-core/events.py:21-42` |
| 每个 SSE 连接 `Redis.from_url` 新建连接 | `agent-core/events.py:67-72` |
| pub/sub 读取 `get_message(timeout=1.0)` 1s 轮询 | `events.py:37-42` |
| 事件落库 `(run_id, sequence_no)` 唯一 | `apps/rag-server/src/rag_server/db/models.py:217-221` |
| Pulsar Shared 订阅，多 worker 竞争消费 | `agent-core/queue.py:112-117` |
| worker 串行处理：`await self._handler(job)` 后才 ack 下一条 | `queue.py:131-152` |
| 失败 nack 立即重投，无退避/DLQ | `queue.py:150-152` |
| 解析 PDF 在 `asyncio.to_thread`；切分在事件循环内同步 | `documents/ingestion.py:54-64` |
| 每 chunk 一个事务 + commit + refresh | `ingestion.py:154-175` |
| embedding 顺序分批，每批 ≤10 | `ingestion.py:77-111`、`agent-core/llm.py:41,146-148` |
| Milvus standalone，collection `rag_knowledge_chunks`，`consistency_level="Strong"` | `agent-core/vector.py:62-107` |
| SQLAlchemy 仅 `pool_pre_ping=True`，未配 pool_size | `agent-core/db.py:19-21` |
| LLM 异步、超时 120s、无并发限制/Semaphore | `agent-core/llm.py:44-50` |
| 计费 check/report HTTP，失败 fail-open | `agent-core/billing.py:113-142` |
| HTTP 角色已暴露 `/metrics`（2026-12 上线）；worker 仍无 `/metrics` | `agent-core/metrics.py:13-22`、`worker.py` 全文 |
| 迁移在 HTTP 容器启动命令 `alembic upgrade head` | `apps/rag-server/Dockerfile:57` |
| Dockerfile 不装 Playwright 浏览器；生产默认 `GAME_VERIFY_LEVELS=l1`（已下线） | `apps/game-server/Dockerfile:9-13`、`docker-compose.prod.yml:56-82`（注释） |
| 游戏沙箱每次校验新 launch 一个 browser（已下线） | `mechanisms/sandbox.py:45-116` |
| rag 未接入 OTel trace（biz/gateway 已接，见 `docs/监测设施/trace/`） | `packages/agent-core/src/agent_core/` 无 otel 依赖 |

### 1.1 当前 AI 服务拓扑

```mermaid
flowchart TD
    W["Web / iOS"] -->|"/agent/"| N["nginx"]
    N --> RH["rag-http 单副本<br/>uvicorn 单进程"]
    RH -->|"SSE 每连接一条 Redis"| RD[("agent Redis")]
    RH --> PG[("PG schema rag")]
    RH --> MV[("Milvus standalone")]
    RH -->|"chat 流式"| LLM["LLM API"]
    RH -->|"入队"| MQ[("Pulsar standalone")]
    MQ --> RW["rag-worker 单副本<br/>串行 1 run"]
    RW --> PG
    RW --> MV
    RW -->|"本地卷"| FS[("rag_storage")]
    GH["game-http / game-worker<br/>2026-12-13 已下线<br/>（代码保留，compose 注释）"] -.-> MQ
```

---

## 2. 单机假设与后果

| # | 假设 | 代码事实 | 多副本后果 |
|---|---|---|---|
| A1 | 文档在本地盘 | `documents/service.py:70-73` | 上传到副本 A，worker 在副本 B 读不到 |
| A2 | 游戏产物在本地盘（**已下线**） | `game/service.py:187-191` | 恢复部署时必须先迁对象存储，否则生成与试玩跨副本读不到 |
| A3 | worker 串行一个 run | `queue.py:131-152` | 吞吐 = 1/单 run 延迟；加 worker 只能线性，不能利用单机多核 |
| A4 | SSE 每连接一条 Redis | `events.py:67-72` | 1 万 SSE = 1 万 Redis 连接；1s 轮询放大 CPU |
| A5 | uvicorn 单进程 | `main.py:94-101` | 单核事件循环；解析/切分/检索 CPU 阻塞所有请求 |
| A6 | Milvus standalone | compose | 单点；collection load 内存受限 |
| A7 | Pulsar standalone | compose | 单点；无 DLQ/重试主题 |
| A8 | 迁移在 HTTP 启动 | Dockerfile | 多 HTTP 副本并发 `alembic upgrade`，无分布式锁 |
| A9 | worker 无业务指标 | `worker.py` | 扩缩容无依据；积压不可见（HTTP 的 `/metrics` 只覆盖请求侧） |

> 关键理解：**A1/A2 是“多副本直接坏”的硬阻塞；A3 是“扩了也不快”；A4/A5 是“扩了先被连接/单核拖住”；A6/A7 是“数据面单点”。** 顺序不能反：先把状态搬走，再谈并发。

---

## 3. 目标架构

```mermaid
flowchart TD
    subgraph EDGE["入口"]
        N["LB / nginx"]
    end
    subgraph HTTP["HTTP 层（无状态）"]
        RH1["rag-http-1"]
        RH2["rag-http-2"]
    end
    subgraph BUS["事件"]
        RD[("Redis Bus<br/>SSE 扇出")]
        MQ[("Pulsar 集群<br/>retry + DLQ")]
    end
    subgraph WORK["Worker 层（按队列深度扩）"]
        RW1["rag-worker-1<br/>并发 8"]
        RW2["rag-worker-2<br/>并发 8"]
        SW["game 恢复时：sandbox-worker<br/>Playwright 隔离"]
    end
    subgraph DATA["数据"]
        PG[("PG + PgBouncer")]
        MV[("Milvus 集群")]
        COS[("对象存储<br/>documents / artifacts")]
        LLM["LLM Provider"]
    end
    N --> RH1
    N --> RH2
    RH1 --> RD
    RH2 --> RD
    RH1 --> PG
    RH1 --> COS
    RH1 --> MQ
    MQ --> RW1
    MQ --> RW2
    MQ -.->|"game 恢复后"| SW
    RW1 --> MV
    RW1 --> COS
    RW1 --> LLM
    SW -.-> COS
```

### 3.1 状态外置：文档与产物上对象存储

| 数据 | 现状 | 目标 | 读写方式 |
|---|---|---|---|
| RAG 原始文档 | 本地 `/app/storage/documents` | COS `agent-docs/{user_id}/{doc_id}` | 上传直接写 COS；worker 按需下载到临时目录 |
| 解析中间文本 | 内存 | 临时文件/内存 | 不持久化 |
| 游戏 `index.html` / `source.html`（已下线） | 本地 `/app/storage/artifacts` | 恢复时迁 COS `agent-games/{user_id}/{run_id}/` | worker 写；http 读/签名 URL |
| 试玩/分享（已下线） | 本地 `read_text` | CDN + 签名 URL 或 http 代理读 COS | 属主/分享 token 校验 |
| Milvus 底层 | COS | 不变 | Milvus 自己管理 |

改造要点：
- 上传接口不再 `file.read()` 全量：流式写到 COS（或 presigned 直传，见 08）。
- worker 读取对象存储时用临时文件（`tempfile.NamedTemporaryFile`），处理完删除。
- 游戏产物写入用 `put_object`，HTTP 试玩可以 302 到签名 URL，或由 http 进程流式转发（小文件）。
- **不要用 NFS 共享卷**：延迟、锁、故障域都比对象存储差；只在迁移过渡期用。

### 3.2 worker 并发化

当前每个 worker 串行一个 run。目标：

```
consumer.receive → 信号量（max_concurrency）→ create_task(handle) → ack
```

| 任务类型 | 建议并发 | 理由 |
|---|---|---|
| RAG ingestion | 4–8/worker | 解析 CPU + embedding 网络 IO 混合 |
| RAG agent | 8–16/worker | 主要是 LLM 网络等待 |
| game generation（已下线，恢复时启用） | 1–2/worker | 单 run CPU/沙箱重；LLM 等待与代码校验混合 |
| sandbox 校验（已下线，恢复时启用） | 独立 worker + 进程池 | Playwright 内存/CPU 重，不能和生成抢 |

注意：
- Pulsar Shared 订阅保证一条消息只投一个消费者；并发化后同一 run 不会被两个 worker 同时处理（除非 nack 重投或 ack 超时，此时仍要靠 run 状态幂等）。
- 并发化后必须限制**全局** LLM 并发（见 3.4），否则 10 个 worker × 16 并发会把供应商限流打爆。
- worker 退出时等待手头任务完成，再 ack/close（现有 `stop()` 语义要扩展到并发任务）。

### 3.3 SSE：从“每连接一条 Redis”到“每进程一个订阅管理器”

当前每个 SSE 连接：
1. `Redis.from_url` 新建连接。
2. `subscribe(run channel)`。
3. `get_message(timeout=1.0)` 轮询。
4. 先从 PG 补发 `events_since`，再转发实时事件，按 watermark 去重。

目标：

```
SseHub（每进程一个）:
  - 一条 Redis PubSub 连接
  - active_runs: map[runId] -> set[Queue]
  - subscribe(runId) 时，若首次则 SUBSCRIBE；把 Queue 加入集合
  - 收到消息 → 分发给该 run 的所有 Queue
  - 最后一个订阅者离开 → UNSUBSCRIBE
  - 后台任务用 pubsub.listen()，不轮询
```

| 指标 | 现状 | 目标 |
|---|---|---|
| Redis 连接数 | 1/SSE | 1/进程 |
| 事件延迟 | 最多 1s（轮询） | < 50ms（listen 推送） |
| 单进程 SSE 连接 | 受 Redis 连接数限制 | 受内存/fd 限制，可上万 |
| 断线重连 | `Last-Event-ID` 从 PG 补发 | 不变（PG 是真相源） |

实现细节：
- `SseHub` 需要处理 Redis 断线重连：重连后对所有 active run 重新 SUBSCRIBE，并从 PG 补发缺口（用每个客户端自己的 watermark）。
- 每个客户端仍有独立队列（有界，如 1000 事件）；队列满则断开慢客户端，让其重连补发。
- 终止事件（`run_completed`/`run_failed`）后取消订阅、关闭流。
- 多副本时，每个 http 副本只订阅“本副本有客户端”的 run；不同副本各自订阅同一 channel 是允许的（pub/sub 广播）。

### 3.4 LLM 并发与限流

当前无任何 Semaphore/RPM/TPM 控制（`agent-core/llm.py:44-50`）。目标：

| 控制 | 位置 | 说明 |
|---|---|---|
| 全局并发 Semaphore | 进程内 | 每个 provider 一个，如 32 |
| RPM/TPM 令牌桶 | Redis（跨副本） | 按供应商配额；key 按 provider/model |
| 请求超时 | 已有 `timeout_s=120` | 按任务类型区分：chat 60s、game 180s |
| 重试 | 业务层已有 codegen 3 次 | 传输层加指数退避 + jitter；只对 429/5xx |
| 熔断 | 进程内/Redis | 连续失败打开，半开探测 |
| 降级 | 配置 | 备用模型/更小模型；game 可回退 baseline |
| 计费 | 异步 outbox | check 前移、report 异步重试，失败不静默 |

> **反向理解**：只在 worker 里加 Semaphore 是不够的——HTTP 的 chat 流式也调 LLM；必须在**所有进程**共享同一个 Redis 令牌桶，否则多副本叠加仍会超配额。

### 3.5 Milvus 与向量检索

| 项 | 现状 | 目标 |
|---|---|---|
| 部署 | standalone + etcd + COS | Milvus 集群（proxy/query/data/index）或托管 |
| 一致性 | `Strong` | 写入后立即可查用 `Strong`；大规模检索可评估 `Bounded` |
| 多租户 | `filter=user_id == {uid}` | 大租户用 partition key；小租户共用 |
| 索引 | AUTOINDEX / COSINE | 按数据量评估 HNSW/IVF；监控 recall |
| 扩容 | 单节点 | query node 水平扩；collection load 内存规划 |
| 备份 | 无 | Milvus backup 工具 + 对象存储快照 |

检索链路优化：
- 查询 embedding 与 ingestion embedding 必须同模型/同维度；换模型要重建 collection（当前 `settings.py:41-42` 有注释）。
- 检索结果回 PG 取原文是 `WHERE id IN (...)`；chunk 表加 `(document_id, chunk_index)` 索引；批量取。
- 引用/权限：检索前按 `user_id` 过滤，不能只靠后置校验。

### 3.6 PG 与迁移

| 项 | 现状 | 目标 |
|---|---|---|
| 连接池 | 默认 5+10 | 显式 `pool_size=10, max_overflow=20, pool_recycle=1800`，经 PgBouncer |
| chunk 写入 | 每 chunk 一次 commit + refresh | 批量 `INSERT ... VALUES`，每批一次 commit；去掉 refresh |
| 迁移 | HTTP 启动时 alembic | 独立 migrate Job；多副本启动只校验版本 |
| 索引 | `run_events(run_id)` | `(run_id, sequence_no)` 已有唯一约束；补 `(user_id, created_at)` 等查询索引 |
| 归档 | 无 | `run_events` 按时间分区/归档，避免无限增长 |

### 3.7 游戏沙箱隔离（已下线，恢复时按此执行）

- 2026-12-13 game agent 下线，本节保留给恢复时使用。
- 生产默认 `GAME_VERIFY_LEVELS=l1`（静态校验），不装浏览器；如果开启 L2/L3：
  - 独立 `sandbox-worker` Deployment，镜像含 Chromium，资源限制 CPU/内存。
  - 每次校验 launch/close browser 成本高；用 browser pool（每 worker 复用 1–2 个 browser，context 隔离）。
  - 沙箱任务有超时（15s）与并发上限；失败重试有界。
  - 不要把 Playwright 放进 game-http 进程，否则一个恶意页面拖垮 API。

### 3.8 自动扩缩

| 服务 | 指标 | 策略 |
|---|---|---|
| rag-http | CPU、RPS、SSE 连接数 | HPA 2–N；SSE 连接数作为自定义指标 |
| rag-worker | Pulsar backlog / 消费延迟 | KEDA Pulsar scaler；min 1，max 按 LLM 配额 |
| game-worker（已下线） | 队列深度 + 单 run 时长 | 恢复时 KEDA；与 sandbox 分开扩 |
| sandbox-worker（已下线） | 队列深度 + CPU | 恢复时 KEDA；限制最大副本防成本失控 |
| Milvus | query latency / load | 手动或 operator |

---

## 4. 全流程（含分支与异常）

```mermaid
flowchart TD
    A["上传文档（game 已下线，恢复后为发起游戏生成）"] --> B["写对象存储 + 建 Run"]
    B --> C["Pulsar 入队"]
    C --> D{"队列可用?"}
    D -->|"否"| D1["Outbox 重试 / 返回 503"]
    D -->|"是"| E["worker 取消息"]
    E --> F{"并发信号量可用?"}
    F -->|"否"| F1["等待/延迟重投"]
    F -->|"是"| G["处理：解析/切分/embedding 或 codegen"]
    G -->|"成功"| H["写 PG + Milvus/对象存储"]
    H --> I["emit run_completed"]
    I --> J["SSE 推送 / 客户端拉取"]
    G -->|"可重试失败"| K["nack / 延迟重投"]
    K --> E
    G -->|"不可重试/重试耗尽"| L["emit run_failed + DLQ"]
    J --> M{"客户端断线?"}
    M -->|"是"| N["Last-Event-ID 从 PG 补发"]
    N --> J
```

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 文档迁对象存储（产物随 game 恢复再做） | 08 | 多副本上传/摄取全通 |
| 2 | 迁移改独立 Job | 无 | 多副本启动无并发迁移 |
| 3 | worker 并发化 + 全局 LLM 限流 | 1 | 单 worker 吞吐 ≥ 4×；429 不上升 |
| 4 | SseHub 连接复用 + listen 推送 | 06 | 1 万 SSE 连接，Redis 连接 = 副本数 |
| 5 | Pulsar 集群 + retry/DLQ | 11 | 毒消息不无限重投 |
| 6 | Milvus 集群 | 6 | 检索 P99 ≤ 200ms；节点故障可恢复 |
| 7 | HPA/KEDA | 观测文档 | 队列积压 5 分钟内扩出 worker |
| 8 | 补 OTel trace（HTTP → worker → Pulsar 传播） | 观测文档 | 上传→摄取→检索全链路可归因 |

### 5.1 验收口径

- 多副本：随机杀 http/worker，上传、摄取、SSE 均能恢复；无“文件找不到”。
- 吞吐：rag ingestion 单 worker ≥ 4 个并发 run；LLM 调用按配额受限。
- SSE：1 万连接下，事件延迟 P99 < 200ms；断线重连无事件丢失（PG 补发）。
- LLM：429 比例 < 1%；超限时排队而不是雪崩。
- 迁移：10 个 HTTP 副本同时启动，迁移只执行一次。
- 恢复 game 时的附加口径：产物必须已在对象存储，否则不允许多副本。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| 双角色入口 | `apps/rag-server/pyproject.toml:23-24`、`apps/game-server/pyproject.toml:18-19`（game 已下线） |
| uvicorn 单进程 | `apps/rag-server/src/rag_server/main.py:94-101` |
| 文档本地存储 | `apps/rag-server/src/rag_server/modules/documents/service.py:65-98` |
| 游戏产物本地存储（已下线） | `apps/game-server/src/game_server/modules/game/service.py:187-191` |
| compose 卷 | `agent-server/docker/docker-compose.prod.yml:212,243,316` |
| SSE 机制 | `apps/rag-server/src/rag_server/modules/runs/router.py:70-115`、`agent-core/events.py:21-42` |
| 每 SSE 一条 Redis 连接 | `agent-core/events.py:67-72` |
| Pulsar Shared | `agent-core/queue.py:112-117` |
| worker 串行 | `agent-core/queue.py:131-152` |
| nack 无退避 | `agent-core/queue.py:150-152` |
| 解析/切分 | `documents/ingestion.py:54-64` |
| 每 chunk 一事务 | `ingestion.py:154-175` |
| Milvus standalone / Strong | `agent-core/vector.py:62-107` |
| SQLAlchemy 默认池 | `agent-core/db.py:19-21` |
| LLM 无并发限制 | `agent-core/llm.py:44-50` |
| 计费 fail-open | `agent-core/billing.py:113-142` |
| HTTP `/metrics` 已上线；worker 无 metrics | `agent-core/metrics.py:13-22`、`worker.py` |
| 迁移在 HTTP 启动 | `apps/rag-server/Dockerfile:57` |
| game 下线注释块 | `agent-server/docker/docker-compose.prod.yml:56-82,252-304` |

> 未验证项：Milvus 集群模式的具体部署拓扑（etcd/Pulsar/MinIO 依赖）与游戏沙箱 browser pool 的收益需做 PoC；本文只给方向与验收口径，不给未实测的容量数字。
