# 11 · 异步任务与消息队列：Pulsar 集群与 Outbox

> 结论：**当前 Pulsar 只被 AI 服务当作“任务队列”用，且是 standalone；IM 侧的扇出、读模型、延迟任务都还在进程内。**
> 这带来三个问题：① Pulsar 单点，挂了 AI 生成全停；② “落库成功但入队失败”没有补偿；③ 重试是立即 nack，毒消息会无限重投。
> 改造方向：**先补 Outbox 与重试/DLQ 语义，再把 Pulsar 做成集群，最后把 IM 扇出/延迟任务迁到队列。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| Pulsar `standalone` 单进程容器，`-Xms512m -Xmx1536m` | `agent-server/docker/docker-compose.prod.yml:118-134` |
| topic：`rag-runs` / `game-runs`；subscription：`rag-worker` / `game-worker` | `apps/rag-server/src/rag_server/settings.py:64-65`、`game_server/settings.py:44-45` |
| 订阅类型 `Shared`：多 worker 竞争消费，一条消息只投一个副本 | `agent-core/queue.py:112-117` |
| 载荷只带 `{runId, userId, kind}`，内容回查 DB | `queue.py:29-46` |
| 成功 `acknowledge`；失败 `negative_acknowledge` 立即重投 | `queue.py:147-152` |
| 消费循环 `receive(1000ms)` 空轮询；异常 sleep 1s | `queue.py:131-140` |
| 单 worker 串行处理一个 run | `queue.py:131-152` |
| 无 DLQ、无重试主题、无最大重投次数 | 全仓无 `dead_letter`/`max_redeliver` 配置 |
| 入队与 `create_run` 是两次独立操作，无 outbox | `modules/game/router.py:76-95`、`modules/documents/service.py:65-98` |
| IM 群扇出在消息请求内同步完成 | `biz/internal/realtime/handleUplink.go:172-210` |
| 通话 ringing / grace 超时在进程内 goroutine | `biz/internal/realtime/callRelay.go:68-87,251-271` |
| seq checkpoint / OAuth 清理在进程内循环 | `biz/internal/service/seq.go:351-386`、`oauth/storage.go:183-208` |
| 迁移在 HTTP 启动时执行，无分布式锁 | `apps/rag-server/Dockerfile:54` |

### 1.1 当前“落库 + 入队”的断点

```mermaid
flowchart TD
    A["HTTP 请求"] --> B["create_run 写 PG<br/>status=queued"]
    B --> C["producer.send 到 Pulsar"]
    C -->|"成功"| D["202 返回"]
    C -->|"失败/超时"| E["异常返回 500"]
    B -.->|"已提交但未入队"| F["run 永远停在 queued"]
    F --> G["没有扫描/补偿任务"]
```

这是典型的“双写不一致”：DB 与 MQ 不在同一事务。客户端重试可能创建重复 run；不重试则任务永久卡住。

---

## 2. 目标架构

```mermaid
flowchart TD
    subgraph APP["业务进程"]
        H["HTTP / worker"]
        OB[("outbox 表<br/>同事务写入")]
        RELAY["relay<br/>SKIP LOCKED 批量取"]
    end
    subgraph MQ["Pulsar 集群"]
        T1["业务 topic<br/>分区 + Key_Shared"]
        T2["retry topic<br/>延迟投递"]
        T3["DLQ topic"]
    end
    subgraph CONSUMER["消费者"]
        C1["worker 实例 1<br/>并发 N"]
        C2["worker 实例 2<br/>并发 N"]
    end
    H -->|"同事务"| OB
    H -->|"commit 后立即尝试"| T1
    RELAY -->|"标记 published"| OB
    RELAY --> T1
    T1 --> C1
    T1 --> C2
    C1 -->|"可重试失败"| T2
    T2 -->|"延迟后"| T1
    C1 -->|"重试耗尽"| T3
    T3 --> ALERT["告警 + 人工/补偿任务"]
```

### 2.1 为什么是 Outbox，而不是“先入队再落库”

| 方案 | 一致性 | ack 语义 | 复杂度 | 结论 |
|---|---|---|---|---|
| 先入队，消费者落库 | 队列是真相源，DB 可能落后 | 客户端 202 后无法知道是否落库 | 中 | 适合纯异步任务，不适合 IM 消息 |
| 落库后直接 send（现状） | 可能丢消息 | ack 已返回但任务没入队 | 低 | **有断点** |
| **同事务 Outbox + relay** | DB 与事件同事务；投递至少一次 | ack 语义不变 | 中 | **推荐** |
| CDC（Debezium） | 不侵入业务 | 需要额外组件与位点管理 | 高 | P3 评估 |
| 分布式事务（2PC） | 强一致 | 性能差、跨服务难 | 高 | 不做 |

Outbox 的边界：
- 只保证“事件最终会被投递”，不保证“只投一次”；消费端必须幂等。
- relay 是单写者/多实例竞争：`SELECT ... FOR UPDATE SKIP LOCKED`，每批 500，投递成功标记 `published_at`。
- relay 失败重试；积压告警。
- outbox 表按时间分区/归档，避免无限增长。

### 2.2 Pulsar topic 与订阅设计

| topic | 用途 | key | 订阅 | 消费语义 |
|---|---|---|---|---|
| `rag-runs` | 文档摄取 / agent 任务 | `runId` | `rag-worker` Shared | 至少一次 |
| `game-runs` | 游戏生成/修改 | `runId` | `game-worker` Shared | 至少一次 |
| `im-fanout` | 群消息扇出 | `conversationId` | `im-fanout-worker` Key_Shared | 同会话有序 |
| `read-model` | 会话列表/最后消息更新 | `conversationId` | `read-model-worker` Key_Shared | 同会话有序 |
| `media-process` | 缩略图/转码/病毒扫描 | `fileId` | `media-worker` Shared | 至少一次 |
| `sched-delay` | 延迟任务（ringing/grace） | `sessionId` | `sched-worker` Key_Shared | 同会话有序 |
| `*.retry` | 重试 | 原 key | 对应 worker | 延迟投递 |
| `*.dlq` | 死信 | 原 key | 人工/补偿 | 只读 |

> 分区数按峰值吞吐定，不要按当前 QPS。Pulsar 分区 topic 的并行度 = 分区数 × 消费者数；Key_Shared 保证同 key 有序。

### 2.3 重试与 DLQ

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Processing: 消费
    Processing --> Done: 成功 ack
    Processing --> Retry: 可重试失败
    Retry --> Processing: 延迟到期
    Retry --> DLQ: 超过最大重试
    Processing --> DLQ: 不可重试/毒消息
    DLQ --> Pending: 人工重放
    Done --> [*]
```

| 参数 | 建议 |
|---|---|
| 最大重试 | 5 次 |
| 退避 | 1s、5s、30s、2min、10min（指数 + jitter） |
| 延迟实现 | Pulsar `deliverAfter` 或 retry topic + 定时转发 |
| 毒消息判定 | 解析失败、schema 不兼容、业务明确不可重试 |
| DLQ 告警 | 有新增即告警；保留 7 天 |
| 重放 | 管理工具按 messageId 重放，幂等 |

> **反向理解**：只加 DLQ 不加“最大重试”没用——Pulsar 的 `negative_acknowledge` 会立即重投，毒消息会在消费者之间死循环，把整个 subscription 拖住。必须同时设置 `maxRedeliverCount` 与 `deadLetterPolicy`（或应用层计数）。

### 2.4 消费者并发与背压

| 项 | 现状 | 目标 |
|---|---|---|
| 单 worker 并发 | 1 | 可配置，默认 4–8 |
| 预取 | 无 | `receiverQueueSize` 按并发 × 2 |
| ack 超时 | 无 | 处理超时（如 10min）自动重投 |
| 全局 LLM 并发 | 无 | Redis 令牌桶（见 10） |
| 队列满 | 无 | 暂停消费/降低预取，而不是 OOM |
| 优雅退出 | 处理完手头再关 | 并发任务全部完成后关 |

### 2.5 延迟任务：把进程内定时器迁出来

当前三类进程内定时器：

| 定时器 | 位置 | 迁移方式 |
|---|---|---|
| ringing 30s | `callRelay.go:68-87` | `sched-delay` 延迟消息，key=sessionId；处理器校验 state/version |
| grace 12s | `callRelay.go:251-271` | 同上；`GraceEpoch` 保证旧事件失效 |
| seq checkpoint 60s | `seq.go:351-386` | 可用 Pulsar 定时消息或 Redis ZSET leader 租约；不必上 Pulsar |

延迟消息的坑：
- 长延迟（小时级）不要占 Pulsar 内存；用“定时扫描 + 到期投递”的 scheduler topic。
- 取消：不要试图删除已投递的延迟消息；用版本号/状态校验让旧事件失效。
- 重复：延迟消息可能重复投递；处理器幂等。

### 2.6 Pulsar 集群化

| 组件 | standalone 现状 | 集群目标 |
|---|---|---|
| Broker | 1（内嵌） | ≥3，无状态，前置 LB |
| BookKeeper | 内嵌 | ≥3 bookie，机架感知 |
| 元数据 | 本地 | ZooKeeper 3 节点或 etcd（按 Pulsar 版本） |
| 存储 | 本地卷 | 多盘 + 副本；或分层存储到 COS |
| 保留 | 默认 | 按 topic 设置 retention；DLQ 7 天 |
| 认证 | 无 | Token/JWT + TLS；namespace 隔离 |
| 监控 | 无 | backlog、publish rate、consume rate、延迟 |

**队列选型对比**：

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **Pulsar** | 已在用；多租户、延迟消息、Shared/Key_Shared、分层存储 | 运维复杂（broker+bookie+zk） | **继续用** |
| Kafka | 生态成熟、吞吐高 | 无原生延迟消息/多租户弱；要加 Kafka Connect | 不迁移 |
| RabbitMQ | 路由灵活、延迟插件 | 堆积性能差、运维 | 不适合大吞吐 |
| Redis Streams | 轻、已在用 Redis | 持久化/多租户/延迟弱；消费组语义简单 | 只做轻量场景 |
| NATS JetStream | 轻、低延迟 | 生态与运维经验少 | 不评估 |

> 不要同时引入 Kafka + Pulsar。**Pulsar 已经在跑，就把它做对**；迁移队列的收益远小于把 Outbox/重试/DLQ 补齐。

### 2.7 事件契约与版本

- 事件 payload 带 `eventId`、`eventType`、`version`、`occurredAt`、`traceId`。
- 消费端按 `eventId` 幂等（Redis/DB 唯一键）。
- schema 演进：只加字段、不删不改语义；consumer 忽略未知字段。
- 大 payload 不放队列：只放定位信息，内容回查 DB/对象存储（现有 `RunJob` 已这样做）。

---

## 3. 迁移路径

| 阶段 | 动作 | 兼容 |
|---|---|---|
| 1 | 各服务加 outbox 表 + relay | 旧直接 send 保留，双写过渡 |
| 2 | Pulsar 加 retry/DLQ + 最大重试 | 旧 subscription 可回滚 |
| 3 | worker 并发化 + ack 超时 | 配置开关 |
| 4 | IM 扇出迁 `im-fanout` | 先双跑对比，再切主 |
| 5 | 延迟任务迁 `sched-delay` | 旧定时器保留一个版本 |
| 6 | Pulsar 集群化 | 蓝绿：新集群双写，切消费 |

---

## 4. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | outbox + relay（AI 两服务） | 07 | 杀 Pulsar 30s，恢复后任务不丢 |
| 2 | retry/DLQ + 最大重试 | 1 | 毒消息进 DLQ，不阻塞 subscription |
| 3 | worker 并发 + ack 超时 | 10 | 吞吐 ≥ 4×，无重复处理 |
| 4 | IM 扇出 topic | 04/05 | 大群 ack 延迟不随成员数线性增长 |
| 5 | 延迟任务 topic | 03/05 | 杀副本后超时仍触发 |
| 6 | Pulsar 集群 | 1–5 | 单 broker/bookie 故障不影响消费 |

### 4.1 验收口径

- 不丢：kill Pulsar / kill worker，任务最终完成率 100%（允许延迟）。
- 不重：同一 `runId` 不会产生两条 completed 事件（消费端幂等）。
- 不堵：毒消息 5 次后进 DLQ，subscription backlog 不再增长。
- 可观测：backlog、消费延迟、DLQ 数量、重试次数四个指标齐全。
- 有序：同一 `conversationId` 的扇出事件按 seq 顺序消费（Key_Shared）。

---

## 5. 证据索引

| 事实 | 位置 |
|---|---|
| Pulsar standalone | `agent-server/docker/docker-compose.prod.yml:118-134` |
| topic/subscription | `apps/rag-server/src/rag_server/settings.py:64-65`、`game_server/settings.py:44-45` |
| Shared 订阅 | `agent-core/queue.py:112-117` |
| 载荷只带定位 | `agent-core/queue.py:29-46` |
| ack/nack | `agent-core/queue.py:147-152` |
| 串行消费 | `agent-core/queue.py:131-152` |
| 无 DLQ/重试 | 全仓无相关配置 |
| create_run / send 分离 | `modules/game/router.py:76-95`、`documents/service.py:65-98` |
| IM 扇出同步 | `biz/internal/realtime/handleUplink.go:172-210` |
| 进程内定时器 | `biz/internal/realtime/callRelay.go:68-87,251-271` |
| checkpoint/清理循环 | `biz/internal/service/seq.go:351-386`、`oauth/storage.go:183-208` |

> 未验证项：Pulsar 版本对 `deliverAfter`、`maxRedeliverCount`、Key_Shared 的具体支持边界需按所选 3.3.0 文档确认；本文给的是通用语义，不假设所有版本行为一致。
