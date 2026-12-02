# 06 · Redis：从单实例到分域与集群

> 结论：**当前一个 Redis 实例同时承担“不能丢的关键态”和“丢了可重建的在线态”，这是最危险的耦合。**
> `seq` 丢了会导致重号（虽有唯一索引兜底），`presence` 丢了只是瞬时离线；两者用同一份 `maxmemory-policy`、同一次故障转移、同一个 AOF，等于让“可丢数据”拖垮“不可丢数据”。
> 正确顺序：**先按“可丢/不可丢/只做总线”分域 → 再做 Sentinel 高可用 → 最后才按 key 分片上 Cluster。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 单实例 `redis:7-alpine`，AOF `everysec`，关闭 RDB | `docker/docker-compose.prod.yml:40-55` |
| 客户端只做 `ParseURL + NewClient`，未配置 PoolSize/超时/重试 | `biz/internal/db/db.go:130-144` |
| agent-server 另有独立 Redis（SSE pub/sub + 分享限流） | `agent-server/docker/docker-compose.prod.yml:104-116` |
| 单实例承载的键族 | 见下表 |

### 1.1 键族清单

| 键族 | 键模式 | 写入方 | 读取方 | 丢了会怎样 | 可丢性 |
|---|---|---|---|---|---|
| seq | `conv:seq:{conv}` | biz | biz | 从 PG 重装载 + 余量；可能短暂重号，唯一索引兜底 | **不可丢** |
| 幂等 | `msg:idem:{conv}:{sender}:{clientMsgId}` | biz | biz | 重复消息靠 PG 唯一索引兜底 | **不可丢**（但可重建） |
| 会话限流 | `conv:rate:{conv}` | biz | biz | 短窗口限流失效 | 可丢 |
| presence | `presence:{uid}` / `presence:{uid}:meta` | gateway | biz | 用户瞬时“离线”，消息走 `/sync` | 可丢 |
| 设备列表 | `gw:devices:{uid}` | gateway | biz | 设备枚举缺失 | 可丢 |
| 邮箱 | `gw:inbox:{uid}:{device}` / `gw:dseq:{uid}:{device}` | biz | gateway | 瞬态帧（来电等）重放缺失；正常消息靠 `/sync` | 可丢（有损） |
| 通话 | `call:session:{id}` / `call:user:{uid}` / `call:missed:{uid}` | biz | biz | 通话状态机丢失，通话中断 | **不可丢**（有损） |
| 会议 | `conf:room:{id}` / `conf:conv:{id}` / `conf:user:{uid}` | biz | biz | 会议控制态丢失 | **不可丢** |
| 下行总线 | `gw:downlink`（pub/sub） | biz | gateway | 兜底帧丢失；正常路径不受影响 | 可丢 |
| Agent SSE | `<prefix>:run:{runId}`（pub/sub） | worker | rag/game-http | SSE 实时事件丢失，可从 PG `run_events` 补 | 可丢 |

证据：`biz/internal/service/seq.go:34-35`、`ratelimit.go:43`、`presence.go:21`、`mailbox.go:29-39`、`call.go:44-45`、`conference.go:70-74`、`downlink.go:24`、`agent-core/events.py:21-23`。

### 1.2 单实例的四个问题

```mermaid
flowchart TD
    R[("Redis 单实例")]
    R --> K1["不可丢：seq / 幂等 / 通话 / 会议"]
    R --> K2["可丢：presence / 邮箱 / 限流"]
    R --> K3["总线：gw:downlink / SSE"]
    R -.-> F1["故障：全部键族一起不可用"]
    R -.-> F2["内存：可丢数据挤占不可丢数据"]
    R -.-> F3["AOF：everysec 丢 1s，seq 回退"]
    R -.-> F4["扩容：只能垂直加内存/单线程"]
```

| 问题 | 说明 |
|---|---|
| 故障域耦合 | Redis 挂 = 发号、在线态、通话、SSE 全部挂 |
| 淘汰策略冲突 | 关键态不能淘汰，缓存态希望淘汰；同一实例只能选一个策略 |
| AOF 恢复慢 | 大实例 AOF 重放时间长；关键态恢复被可丢数据拖累 |
| 单线程扩容上限 | 单实例约 10 万 ops/s 量级；presence + 消息 + 总线叠加后先撞它 |

---

## 2. 目标架构：先分域，再分片

```mermaid
flowchart TD
    subgraph APP["应用"]
        B["biz"]
        G["gateway"]
        A["rag/game-http"]
    end
    subgraph CRIT["Redis Critical（不可丢）"]
        C1[("seq / 幂等 / 限流")]
        C2[("call / conf")]
    end
    subgraph PRES["Redis Presence（可重建）"]
        P1[("presence / devices / inbox / dseq")]
    end
    subgraph BUS["Redis Bus（只做 pub/sub）"]
        S1[("gw:down:{replica}")]
        S2[("run events")]
    end
    subgraph CACHE["Redis Cache（可选）"]
        K1[("会话列表 / 用户资料 / 热点读")]
    end
    B --> C1
    B --> C2
    B --> P1
    G --> P1
    B --> S1
    G --> S1
    A --> S2
    B -.-> K1
```

### 2.1 分域规则

| 域 | 内容 | 持久化 | 淘汰策略 | 高可用 |
|---|---|---|---|---|
| Critical | seq、幂等、call、conf、限流 | AOF everysec + 副本 | `noeviction` | Sentinel 或 Cluster |
| Presence | presence、devices、inbox、dseq | AOF 可关（丢了可重建） | `volatile-lru`（都带 TTL） | Sentinel 或 Cluster |
| Bus | `gw:down:*`、SSE run 事件 | 无 | `noeviction`（pub/sub 不占内存） | Sentinel；或独立小实例 |
| Cache | 会话列表、用户资料、热点读 | 无 | `allkeys-lru` | 可无（挂了回源） |

> **关键点**：`noeviction` 是 Critical 域的硬要求。一旦 `seq` 键被 LRU 淘汰，下一次取号会从 PG 重装载；余量 1000 能兜住，但如果并发高、装载窗口内有在途事务，仍可能撞唯一索引——不会丢消息，但会产生重试与延迟尖峰。

### 2.2 应用侧改造

当前 `db.Redis()` 返回单一全局客户端。目标：

```go
db.RedisCritical()  // seq / idem / call / conf
db.RedisPresence()  // presence / mailbox
db.RedisBus()       // pub/sub
db.RedisCache()     // 可选
```

配置：

```
REDIS_CRITICAL_URL=redis://...
REDIS_PRESENCE_URL=redis://...
REDIS_BUS_URL=redis://...
REDIS_CACHE_URL=...
```

兼容：未配置时回退到 `REDIS_URL`，保证单机 dev 不改。

客户端参数（当前全是默认值，必须显式设置）：

| 参数 | 建议 | 理由 |
|---|---|---|
| `PoolSize` | 50–200（按 QPS 与单命令耗时算） | 默认 `10×GOMAXPROCS` 可能过大或过小 |
| `MinIdleConns` | 10 | 避免冷启动建连 |
| `ReadTimeout` / `WriteTimeout` | 500ms / 500ms | 快速失败，交给上层降级 |
| `DialTimeout` | 1s | 故障时快速切换 |
| `MaxRetries` | 1–2 | 只对幂等命令重试 |
| `RouteByLatency`（Cluster） | true | 读请求走低延迟节点 |

### 2.3 高可用：Sentinel 还是 Cluster

| 方案 | 分片 | 故障转移 | 多 key/Lua | 运维 | 适用 |
|---|---|---|---|---|---|
| 单实例 + 副本（手工切换） | 否 | 手工 | 无限制 | 低 | 过渡 |
| **Sentinel（1 主 2 从 3 哨兵）** | 否 | 自动 | 无限制 | 中 | **P1 推荐** |
| **Cluster（3 主 3 从起）** | 是 | 自动 | 同 slot 限制 | 高 | P3：Critical/Presence 超过单实例 |
| 代理（Twemproxy/Envoy Redis） | 是 | 依赖后端 | 有限制 | 高 | 不推荐（多一层） |
| 云托管 Redis | 是/否 | 托管 | 按产品 | 低 | 若上云优先 |

**推荐路径**：
1. P1：Critical / Presence 各一套 Sentinel；Bus 可共用 Presence 或独立小实例。
2. P3：当 presence ops 或 seq 内存超过单实例 60%，把 Presence 先迁 Cluster（它可丢、迁移简单）；Critical 最后迁。
3. **通话/会议不迁 Cluster**：`tryCreateLua` / `confJoinLua` 跨用户与房间维度，迁 Cluster 需要改状态模型；它们量小、强状态，继续用 Sentinel 独立实例更稳。
4. 迁移顺序：Cache → Bus → Presence → Critical。**不可丢的域最后动。**

### 2.4 Cluster 的 key 设计

Redis Cluster 的硬约束：**一次 Lua / 一个事务 / 一次 pipeline 里的所有 key 必须在同一个 slot。**

#### 必改的 hash tag

> **先纠正一个容易误读的记号**：下文 `{convId}` / `{uid}` 是**要新增的 Redis hash tag 字面量**；当前代码里的 `{conversationId}` 只是文档占位符，实际键是 `conv:seq:123`、`presence:123`，**没有大括号**。Cluster 下必须把大括号加进键里。

| 键族 | 现状（无 hash tag） | Cluster 后（加 hash tag） |
|---|---|---|
| seq | `conv:seq:<convId>` | `conv:seq:{<convId>}` |
| 幂等 | `msg:idem:<convId>:<sender>:<clientMsgId>` | `msg:idem:{<convId>}:<sender>:<clientMsgId>` |
| 限流 | `conv:rate:<convId>` | `conv:rate:{<convId>}` |
| 合并 Lua 三键 | 三个键 hash 到不同 slot，**Cluster 下会直接报 CROSSSLOT** | 三键都含 `{<convId>}` → 同 slot |
| presence | `presence:<uid>` + `presence:<uid>:meta` | `presence:{<uid>}` + `presence:{<uid>}:meta` |
| 邮箱 | `gw:inbox:<uid>:<device>` + `gw:devices:<uid>` + `gw:dseq:<uid>:<device>` | 全部含 `{<uid>}` |
| 通话 | `call:session:<id>` + `call:user:<uid>` | **不能简单加 tag**：`tryCreateLua` 同时操作被叫索引、session、主叫索引三个键，跨两个用户维度 |
| 会议 | `conf:room:<id>` + `conf:conv:<id>` + `conf:user:<uid>` | **不能简单加 tag**：`confJoinLua` 同时操作 room 与 user 索引，跨房间/用户两个维度 |

> **必做审计**：把所有 `redis.NewScript`、`TxPipeline`、`MGet` 的 key 列出来，逐一确认同 slot。当前 `allocScript` 是三键（`seq.go:224-255`），三键都没有 hash tag，**迁 Cluster 前必须改键格式**；`GetDevices` 的 `TxPipeline` 是 `presence:<uid>` + `presence:<uid>:meta`（`presence.go:75-78`），同样需要统一 tag。

> **Cluster 的真正难点不在 seq，而在通话/会议**：`tryCreateLua`（`call.go:82-91`）三键是 `call:user:<callee>`、`call:session:<callID>`、`call:user:<caller>`；`confJoinLua`（`conference.go:195-218`）两键是 `conf:room:<roomID>`、`conf:user:<uid>`。它们天生跨两个用户/房间维度，**没有一种 hash tag 能同时保留“按用户查”和“按会话查”的能力**。迁 Cluster 前必须做状态模型改造，而不是改键名：
> - 方案 A：把“用户 → 当前通话”索引从 Lua 里拆出去，允许极小概率的并发双接，用数据库唯一约束/后续校正兜底；
> - 方案 B：把所有通话键放进同一个 hash tag（如 `{call}`），牺牲水平分片，通话状态单独一个实例；
> - 方案 C：通话/会议状态不迁 Cluster，留在独立的 Sentinel 实例（推荐：它们量小、强状态、生命周期短）。
>
> **推荐 C**：不要把“消息发号”和“通话状态机”绑在同一次 Cluster 迁移里。通话/会议用独立 Redis（Sentinel）最省事，也避免跨 slot 改造引入业务竞态。

#### 跨 slot 的批量操作

`FilterOnline` / `ReplicaOfBatch` 对 N 个用户各查一个 key。Cluster 下不能一个 pipeline 打所有用户：

```
按 slot 分组：
  slot = CLUSTER KEYSLOT presence:{<uid>}   # 大括号是 hash tag 字面量
  groups[slot] = append(groups[slot], uid)
每组一个 pipeline（同 slot）
```

或者用 `redis.ClusterClient` 的 `ForEachMaster` 做扇出；但更简单的是客户端分组。代价是 RTT 从 1 次变成“slot 数”次；群成员分布均匀时 slot 数可能很多。**优化**：对群扇出改用“按 gateway 批量下行”（见 05），presence 查询只查在线子集，且可接受近似。

#### Pub/Sub 在 Cluster 下

| 方式 | 行为 | 适用 |
|---|---|---|
| 经典 `PUBLISH` | 广播到所有节点，所有订阅者都收到 | 兼容；O(节点数) |
| `SSUBSCRIBE`（Redis 7） | 按 channel slot 路由，只有 owning node 的订阅者收到 | 定向 `gw:down:{replica}` |
| 独立 Bus 实例 | 不分片，pub/sub 专用 | **推荐**：把总线从 Cluster 里拿出来 |

> 结论：**不要让 Cluster 同时承担 pub/sub。** 总线用独立小实例（或 Sentinel），Cluster 只放 key-value；这样 `SSUBSCRIBE` 的 slot 路由问题、广播放大问题都不存在。

### 2.5 故障转移下的行为

| 域 | Sentinel 切换时 | 业务表现 | 兜底 |
|---|---|---|---|
| seq | 最多丢 1s AOF；新主可能回退 | 取号可能重复 | PG 唯一索引 → `RecoverSeqKey` → 重试 |
| 幂等 | 最近 1s 幂等键丢失 | 重复发送可能再次落库 | PG 唯一索引 `uniq_msg_idem` 吸收 |
| presence | 全量或部分丢失 | 用户瞬时离线 | 客户端心跳/重连重写 presence；消息 `/sync` |
| 邮箱 | 最近 1s 瞬态帧丢失 | 来电等可能丢 | 未接来电落库 + `/sync`；通话状态可查 |
| call/conf | 状态丢失 | 进行中的通话/会议中断 | 明确失败 + 客户端提示重连；不要假装成功 |
| Bus | 订阅断开 | 下行兜底短暂失效 | 客户端重连；直投主路径不受影响 |

**关键设计**：`seq` 的恢复必须依赖“PG 唯一索引 + 重装载”，不能依赖“Redis 一定不丢”。这也是为什么 `uq_messages_conv_seq` 是分布式正确性的最后一道门。

### 2.6 内存与热 key

| 项 | 估算 | 优化 |
|---|---|---|
| 幂等键 | 20k msg/s × 300s = 600 万键 × ~100B ≈ 600MB | TTL 从 5min 降到 60s（客户端 5s 重发，60s 足够） |
| presence | 100 万用户 × 200–400B ≈ 200–400MB | 分片；或只保留 gateway 级聚合 |
| 邮箱 | 瞬态帧量 × 500 上限 | 降低单设备上限到 100；只存呼叫域帧 |
| 热 key | 大群 `conv:seq` / `conv:rate` | 组提交 `INCRBY` 摊薄；限流阈值按群配置 |
| 大 key | 无（都是小 ZSET/HASH） | 禁止把消息列表存 Redis |

---

## 3. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 抽 `RedisCritical/Presence/Bus` 三个客户端，未配置回退 | 无 | 单机 dev 行为不变 |
| 2 | 部署三套实例（或至少 Critical 独立） | 无 | 任一非 Critical 实例重启，发号不受影响 |
| 3 | Critical/Presence 接 Sentinel | 2 | 主故障 30s 内自动切换，业务重试成功 |
| 4 | 客户端参数显式化 + 指标 | 1 | 池等待/超时可观测 |
| 5 | 审计所有 Lua/事务的 key slot | 6 | 无跨 slot 脚本 |
| 6 | Presence 迁 Cluster（如需） | 5 | 100 万在线 ops 达标 |
| 7 | Critical 迁 Cluster（最后） | 5/6 | 重号 = 0，切换期间错误 < 0.1% |

### 3.1 验收口径

- 杀 Critical 主节点：30s 内恢复；消息不丢（唯一索引兜底）、重号 = 0。
- 杀 Presence：用户 60s 内重新在线；消息不丢（`/sync`）。
- 杀 Bus：直投主路径不受影响；兜底比例短暂上升后恢复。
- 内存：Critical 使用率 < 60%；Presence 可淘汰；Bus 无积压。
- 热 key：单 key ops < 5 万/s；超过则组提交/分片。

---

## 4. 证据索引

| 事实 | 位置 |
|---|---|
| 单实例与 AOF 配置 | `docker/docker-compose.prod.yml:40-55` |
| 客户端未配置池/超时 | `biz/internal/db/db.go:130-144` |
| 键族定义 | `biz/internal/service/seq.go:34-35`、`ratelimit.go:43`、`presence.go:21`、`mailbox.go:29-39`、`call.go:44-45`、`conference.go:70-74`、`downlink.go:24` |
| 合并 Lua 三键 | `biz/internal/service/seq.go:224-255` |
| presence 双键 TxPipeline | `biz/internal/service/presence.go:75-78` |
| agent SSE 频道 | `agent-server/packages/agent-core/src/agent_core/events.py:21-23` |
| 唯一索引兜底 | `biz/migrations/0009_messages_conv_seq_unique.up.sql:21-42` |

> 未验证项：Sentinel 切换时 `seq` 回退窗口的实际长度取决于复制延迟与 AOF 落盘，需在目标环境做故障注入实测；本文只给机制与兜底，不给固定秒数承诺。
