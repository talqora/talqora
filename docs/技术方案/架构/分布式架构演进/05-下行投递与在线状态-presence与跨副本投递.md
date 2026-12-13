# 05 · 下行投递与在线状态：presence 与跨副本投递

> 结论：**presence 的设计本身是“分布式友好”的（键在 Redis、gateway 只写、biz 只读），真正的放大器在“怎么写”和“怎么投”。**
> 当前每个心跳一次 Redis 写、群扇出按成员逐个 RPC、兜底向所有 gateway 广播；在线规模一上来，这三件事会同时变成 Redis 与 gateway 的负担。
> 改造方向：**批量续约、按网关聚合投递、定向兜底、用 registry 判网关死活而不是靠 presence TTL 猜。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| `presence:{uid}` ZSET：member=deviceId，score=过期时刻 ms | `biz/internal/service/presence.go:21` |
| `presence:{uid}:meta` HASH：field=deviceId，value=`{replica}:{socketId}` | `presence.go:21`、`gateway/internal/presence/presence.go:31-32` |
| gateway 注册：ZADD + HSET + `gw:devices` + EXPIRE；续约：ZADD + touchDevice | `gateway/internal/presence/presence.go:41-68` |
| TTL = 心跳超时 60s；客户端 25s 一次心跳 | `gateway/cmd/gateway/main.go:112`、`web/src/ws/wsClient.ts:23-24` |
| 断连摘除：ZREM + HDEL；崩溃时靠读侧惰性过期 | `gateway/internal/presence/presence.go:71-80`、`biz/internal/service/presence.go:70-83` |
| biz 读侧：`FilterOnline` 一条 pipeline；`ReplicaOf` 先摘过期再 HMGET；`ReplicaOfBatch` 两段 pipeline | `biz/internal/service/presence.go:35-68,70-99,127-175` |
| 群扇出：`FilterOnline` + `ReplicaOfBatch` + 逐用户 `PublishDownlink` | `biz/internal/realtime/handleUplink.go:196-243`、`biz/internal/service/downlink.go:172-260` |
| 定向下行：按 `presence.meta` 找到 gateway，经 gRPC 流发送 | `biz/internal/service/downlink.go:112-147` |
| 兜底：Redis `gw:downlink`，所有 gateway 订阅 | `downlink.go:29,162-196`、`gateway/internal/backplane/backplane.go:27` |
| 瞬态帧邮箱：`gw:inbox:{uid}:{device}`，TTL 10min，最多 500 条；`gw:dseq` 每设备递增 | `biz/internal/service/mailbox.go:22-40`、`gateway/internal/mailbox/mailbox.go:29-40` |
| 客户端重连按 `lastDseq` 发 `resume`，gateway 从邮箱重放 | `web/src/ws/wsClient.ts:42-86`、`gateway/internal/hub/conn.go:230-256` |
| NACK 补投：pending 只保留 5s，且只在本副本 | `biz/internal/service/downlink.go:78-108` |

> 记号说明：文中 `{uid}` / `{deviceId}` 是占位符；当前代码实际键为 `presence:123`、`gw:inbox:123:dev`，**没有 Redis hash tag 大括号**。迁 Redis Cluster 时的键改造见 06 §2.4。

### 1.1 一次群消息的下行成本

```mermaid
flowchart TD
    M["消息落库"] --> F["FilterOnline：N 个 ZRANGEBYSCORE<br/>1 次 pipeline"]
    F --> R["ReplicaOfBatch：2 次 pipeline"]
    R --> L["逐用户 PublishDownlink"]
    L --> D1["用户 1 → gateway A 1 次 RPC"]
    L --> D2["用户 2 → gateway A 1 次 RPC"]
    L --> D3["用户 N → gateway B 1 次 RPC"]
    D1 --> H1["gateway A RouteToUser"]
    D2 --> H1
    D3 --> H2["gateway B RouteToUser"]
```

500 人群：**2 次 Redis pipeline + 最多 500 次定向 RPC**。其中很多用户落在同一个 gateway，却各发一帧。

---

## 2. 在线规模上来后的五个放大器

| # | 放大器 | 当前 | 规模后果 |
|---|---|---|---|
| P1 | 每心跳一次 Redis 写 | 25s/连接，每次 TxPipeline 3–4 命令 | 100 万连接 ≈ 4 万心跳/s ≈ 16 万 ops/s，单实例 Redis 打满 |
| P2 | 群扇出按成员 RPC | O(成员数) 次定向投递 | 500 人群一条消息 500 次 RPC；1 万群并发时线程/流排队 |
| P3 | 兜底全副本广播 | O(gateway 数) 次无效投递 | 直发失败率 1% 时，20 副本 = 20 倍浪费 |
| P4 | presence TTL 判网关死活 | 60s | gateway 崩溃后 60s 内仍被定向，直发全失败再广播 |
| P5 | 读侧惰性清过期 | 每次 `GetDevices` 先 ZRange + TxPipeline | 大群扇出时额外 Redis 往返；高并发下放大 |

> 关键理解：**P1 是“写放大”，P2 是“投递放大”，P3 是“兜底放大”，P4 是“失效检测慢”，P5 是“读放大”。** 五个都指向同一个原则：**按 gateway / 按批聚合，而不是按用户/按心跳逐条操作。**

---

## 3. 目标架构

```mermaid
flowchart TD
    subgraph BIZ["biz"]
        F["扇出聚合器<br/>按 gateway 分组"]
        DS["DownlinkService<br/>批量 RPC"]
        SCH["定时任务调度器"]
    end
    subgraph REG["Redis"]
        GW[("gw:alive:{replica}<br/>TTL 10s")]
        PR[("presence:{uid}<br/>ZSET + meta")]
        MB[("gw:inbox / gw:dseq")]
        CH[("gw:down:{replica}<br/>定向兜底")]
    end
    subgraph GW["gateway 副本"]
        G1["gateway-1<br/>本地连接表"]
        G2["gateway-2<br/>本地连接表"]
    end
    F --> DS
    DS -->|"1 次批量 RPC / gateway"| G1
    DS --> G2
    DS -->|"直发失败"| CH
    CH --> G1
    G1 -->|"批量续约 45s"| PR
    G2 --> PR
    G1 -->|"注册"| GW
    G2 --> GW
    DS -->|"读路由"| PR
    DS -->|"查活"| GW
    SCH -->|"ringing/grace 超时"| BIZ
    G1 -->|"resume"| MB
```

### 3.1 presence 批量续约

**现状**：每个客户端心跳触发一次 `Refresh`（ZADD + touchDevice + EXPIRE）。

**目标**：心跳只更新本地连接活性；presence 由 gateway 后台批量刷新。

```
每 45s：
  快照本地连接（分片读，避免长时间持锁）
  按 1000 条一批 pipeline：
    ZADD presence:{uid} {expireAt} {deviceId}
    HSET presence:{uid}:meta {deviceId} "{replica}:{socketId}:{az}"
    EXPIRE presence:{uid} {ttl}
  TTL = 120s（约 2.7 个刷新周期）
```

| 指标 | 现状（心跳 25s，TTL 60s） | 批量（刷新 45s，TTL 120s） |
|---|---|---|
| 100 万连接 Redis 命令/s | 40k 心跳/s × 3–4 ≈ 14 万 | 22k 设备/s × 3 ≈ 6.7 万 |
| 断连感知 | 立即 Remove | 立即 Remove（不依赖批量） |
| 崩溃感知 | TTL 60s | TTL 120s + registry 10s |
| 心跳路径 Redis 依赖 | 强（Redis 抖动导致心跳失败） | 弱（心跳只回 ack，presence 后台刷） |

> 注意：批量刷新**不改变“每个设备仍要写 presence”这一线性关系**。它能降 ops，是因为把 TTL 从 60s 拉到 120s、把刷新周期从 25s 拉到 45s，减少了每秒的刷新次数；代价是用户崩溃后的 presence 最长 120s 才过期。**gateway 级故障由 `gw:alive` 10s TTL 兜住**，用户级“在线但实际已死”的窗口由客户端重连与 `/sync` 兜住。要继续降 ops，只能上 Redis Cluster 分片。

### 3.2 按 gateway 聚合的批量下行

biz 侧新增：

```
type DownlinkBatch struct {
  Targets []Target   // userId + deviceId
  Frame   []byte
}
```

流程：
1. 扇出聚合器拿到目标用户集合。
2. `ReplicaOfBatch` 一次拿到每个用户的 gateway。
3. 按 gateway 分组；每组发一帧 `DownlinkBatch`。
4. gateway `RouteToUsers` 遍历本地连接表，逐用户入 send channel；返回每个目标的投递结果（可选）。
5. biz 对失败目标做一次定向/兜底重试。

| 指标 | 现状 | 批量后 |
|---|---|---|
| 500 人群 RPC 数 | ≤500 | ≤gateway 数（通常 3–20） |
| gateway 侧入口 | `RouteToUser` 单用户 | `RouteToUsers` 批量 |
| 失败粒度 | 单用户 | 批量结果 + 单用户重试 |

### 3.3 定向兜底，取消全副本广播

| 场景 | 现状 | 目标 |
|---|---|---|
| 直发失败（流断） | publish `gw:downlink`，所有 gateway 收 | publish `gw:down:{replica}`，只有目标副本收 |
| presence 指向的副本已死 | 同上，全部收，全部 miss | 查 `gw:alive` 不存在 → 不 publish；等用户重连/`/sync` |
| presence 未命中（刚上线） | 同上 | publish `gw:down:unknown`，所有 gateway 查本地表（低频） |

> **反向理解**：取消全局广播后，“用户刚连上、presence 还没写”的窗口会短暂收不到实时帧。这是可接受的：客户端连上后会发 `resume` 拉邮箱，正常消息走 `/sync`。**不要为了消灭这个毫秒级窗口，保留一个 O(N) 的永久广播通道。**

### 3.4 网关存活与失效检测

| 信号 | 用途 | TTL |
|---|---|---|
| `gw:alive:{replica}` | biz 判断能否直投 | 10s，gateway 每 3s 续约 |
| `presence:{uid}` | 用户是否在线、在哪台设备 | 120s，gateway 每 45s 批量续约 |
| TCP 连接关闭 | 立即 `Remove` presence | 即时 |
| `DownlinkMiss` | 直投到了但本地无连接 | 即时回给 biz |

崩溃时：registry 10s 内消失 → biz 停止直投；presence 120s 后过期 → 用户视为离线。客户端在这期间重连到新 gateway，presence 重新写入。

> biz 侧对 `gw:alive` 做 **3–5s 本地缓存**：正常直投不查 Redis；只有直投失败或缓存过期时才刷新。否则每条下行都多一次 Redis GET，反而抵消批量下行的收益。

### 3.5 通话/会议的跨副本状态

当前通话/会议状态在 Redis（`call:session:*`、`conf:room:*`），但**超时定时器在进程内**（见 03）。跨副本后必须保证：

- 任一副本都能处理 `call:accept/reject/end`，状态以 Redis 为准。
- ringing 超时、grace 超时由分布式调度器触发（Redis ZSET + leader 租约），不依赖“发起呼叫的那个副本还活着”。
- 超时处理器幂等：检查 `state` 与 `version/epoch`，重复触发直接丢弃。
- 未接来电落库（`call:missed:*`）与邮箱写入要在同一逻辑步骤完成；失败可重试。

### 3.6 读回执与 @我

| 能力 | 现状 | 分布式改造 |
|---|---|---|
| 已读人数 | `CountReadMembers` 两个 `COUNT(*)`（`service/read.go:124-131`） | 会话维度 Redis 计数器 + 异步落库；或按会话分片后单库 COUNT |
| @我 | `MarkMentions` 逐条 PG UPDATE（`handleUplink.go:195-210`） | 批量 UPDATE / 与消息同批写入 |
| 已读游标 | `user_conversations.last_read_seq` | 用户维度，留核心库；按 user 分片 |

> 这些不是当前第一瓶颈，但消息分库后会变成跨库查询；在 P3 之前要先有读模型。

---

## 4. 容量与成本模型

| 指标 | 公式 | 100 万在线示例 |
|---|---|---|
| presence 内存 | 每用户 ZSET + HASH ≈ 200–400B | 200–400MB |
| presence 写 ops | 连接数 ÷ 刷新周期 × 每设备命令数 | 100 万 ÷ 45s × 3 ≈ 6.7 万 ops/s（再高需 Cluster） |
| 群扇出 RPC | 群数 × 成员数 ÷ 批大小 | 1 万群 × 100 人 ÷ 50 = 2 万 RPC/s |
| 邮箱内存 | 每设备最多 500 帧 × 帧大小 × 活跃设备 | 按实际瞬态帧量估，通常远小于 presence |

> 结论：**presence 的瓶颈是 ops 不是内存。** 单实例 Redis 在 10 万 ops/s 量级开始吃力；到百万在线必须按 userId 分片（Redis Cluster）或把 presence 降级为“粗粒度在线”（只保留 gateway 级聚合）。

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | `gw:alive` 注册；biz 直投前查活 | 02 | 副本崩溃 10s 内停止直投 |
| 2 | 兜底频道改 `gw:down:{replica}` | 02 | 全局广播占比 < 1% |
| 3 | gateway 批量续约 presence | 06 | 心跳路径无同步 Redis 写；presence 准确率 ≥ 99.9% |
| 4 | biz 按 gateway 聚合批量下行 | 03 | 500 人群 RPC ≤ gateway 数 |
| 5 | 通话/会议定时器上分布式调度器 | 03 | 杀副本后超时仍触发 |
| 6 | presence 分片（Cluster） | 06 | 100 万在线 ops 达标 |

### 5.1 验收口径

- 10 万连接：presence 续约 p99 < 50ms；心跳 ack p99 < 20ms。
- 500 人群：一条消息端到端下行 p99 < 200ms（不含离线成员）。
- gateway 崩溃：10s 内 biz 停止直投；用户 30s 内重连并 `resume` 成功。
- 兜底：全局广播占比 < 1%；`downlink_miss_unknown` 可观测且 < 0.01%。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| presence 键结构 | `biz/internal/service/presence.go:21`、`gateway/internal/presence/presence.go:31-32` |
| gateway 注册/续约/摘除 | `gateway/internal/presence/presence.go:41-80` |
| TTL = 心跳超时 | `gateway/cmd/gateway/main.go:112` |
| biz 读侧三条路径 | `biz/internal/service/presence.go:35-68,70-99,127-175` |
| 群扇出 | `biz/internal/realtime/handleUplink.go:196-243`、`biz/internal/service/downlink.go:172-260` |
| 定向投递 | `biz/internal/service/downlink.go:112-147` |
| 广播兜底 | `biz/internal/service/downlink.go:29,162-196`、`gateway/internal/backplane/backplane.go:27` |
| 邮箱与 dseq | `biz/internal/service/mailbox.go:22-40`、`gateway/internal/mailbox/mailbox.go:29-40` |
| 客户端 resume | `web/src/ws/wsClient.ts:42-86` |
| NACK pending 5s | `biz/internal/service/downlink.go:78-108` |
| 已读人数 COUNT | `biz/internal/service/read.go:124-131` |

> 未验证项：百万在线 presence 的 Redis Cluster 分片收益需实测；本文的 ops 估算是按命令数线性外推，未计入 pipeline 合并与内核批处理的实际提升。
