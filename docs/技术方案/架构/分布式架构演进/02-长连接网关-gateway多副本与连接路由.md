# 02 · 长连接网关：gateway 多副本与连接路由

> 结论：**gateway 的“业务状态”已经外置得比较干净（presence/mailbox 都在 Redis），真正阻碍多副本的是三件事：**
> ① 单副本没有实例注册与优雅摘流；② 下行兜底是“全副本广播”；③ 建连路径在写锁里做 O(在线用户数) 扫描。
> 把这三件事改掉，gateway 就能从“单机 5 万连接上限”变成“按连接数水平扩”。

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 单容器 `our-chat-gateway`，只暴露 `/ws`、`/metrics`、`/healthz` | `docker/docker-compose.prod.yml:117-153`、`gateway/cmd/gateway/main.go:159-165` |
| 连接上限 `GATEWAY_MAX_CONNS=50000` | `gateway/internal/config/config.go:65` |
| 每连接发送缓冲 `GATEWAY_SEND_BUFFER=256` 条 | `gateway/internal/config/config.go:66` |
| 心跳超时 60s；服务端协议 ping 每 24s | `gateway/internal/config/config.go:67`、`gateway/internal/hub/conn.go:417-419` |
| 每连接固定 2 条 goroutine（readLoop + writeLoop） | `gateway/internal/hub/hub.go:192-194` |
| 本地连接表 `map[userID]map[deviceID]*Conn` + 一把 RWMutex | `gateway/internal/hub/hub.go:36-38` |
| 建连配额检查 `countLocked()` 遍历全部用户 | `gateway/internal/hub/hub.go:86,163-170` |
| 上行：gRPC 双向流，每后端默认 4 条，按 `userId % streams` 分片 | `gateway/internal/upstream/grpc.go:81-83`、`config.go:64` |
| 多后端：`userId % n` 选 biz，目标不健康则顺序降级 | `gateway/internal/upstream/multi.go:45-60` |
| 上行每帧 1 条 goroutine，受 per-conn `inflightLimit=64` 约束，无进程级上限 | `gateway/internal/hub/conn.go:208,296`、`conn.go:75` |
| 每帧 JSON 至少解析 2 次 | `gateway/internal/hub/conn.go:182-230,258` |
| 已接全链路 Trace：WS 握手与每帧 `traceparent` 透传 biz（2026-12-11） | `gateway/internal/observability/tracing.go`、`gateway/internal/hub/conn.go:84-96` |
| 下行主通道：biz 经 gRPC 流定向发送，gateway `RouteToUser` 投本地 hub | `gateway/cmd/gateway/main.go:147-156`、`hub.go:130-161` |
| 下行兜底：Redis pub/sub `gw:downlink`，**每个 gateway 都订阅** | `gateway/internal/backplane/backplane.go:27,38-62` |
| presence：`presence:{uid}` ZSET + `presence:{uid}:meta` HASH，TTL=心跳超时 60s | `gateway/internal/presence/presence.go:31-50` |
| 邮箱：`gw:inbox:{uid}:{device}`，TTL 10min，最多 500 条 | `gateway/internal/mailbox/mailbox.go:29-40` |
| 健康检查 `/healthz` 恒 200，不检查 Redis/上游 | `gateway/cmd/gateway/main.go:161-164` |
| 优雅关闭发 1012 后关闭（不等待排空） | `gateway/internal/hub/hub.go:174-190`、`main.go:183-200` |
| 客户端重连是指数退避，但**无抖动** | `web/src/ws/wsClient.ts:323-324` |

### 1.1 当前下行路径

```mermaid
flowchart TD
    B["biz 发送下行"] --> P{"presence.meta 有副本?"}
    P -->|"有"| D["gRPC 流定向到 gateway"]
    D --> H{"本地有该用户连接?"}
    H -->|"有"| OK["入 send channel"]
    H -->|"无"| MISS["回 DownlinkMiss"]
    MISS --> F["biz 回退 Redis publish"]
    P -->|"无/直发失败"| F
    F --> SUB["所有 gateway 订阅 gw:downlink"]
    SUB --> R1["gateway-1 RouteToUser"]
    SUB --> R2["gateway-2 RouteToUser"]
    SUB --> RN["gateway-N RouteToUser"]
    R1 --> D1["命中则投递"]
    R2 --> D2["未命中计 dropped"]
    RN --> DN["未命中计 dropped"]
```

**广播兜底的代价是 O(副本数)**：正常情况只有 1 个 gateway 命中，其余 N-1 个都要反序列化、查本地表、计一次 `dropped`。副本越多，兜底越贵。

---

## 2. 多副本后的六个真问题

| # | 问题 | 触发条件 | 后果 |
|---|---|---|---|
| G1 | 没有实例注册表 | 扩容/缩容/重启 | biz 只能从 presence 猜副本；实例刚死时 presence 仍指向它（最长 60s） |
| G2 | 广播兜底 O(N) | 直发失败、presence 过期 | N 倍无效投递；高峰时挤占 backplane 单 goroutine |
| G3 | 建连 O(用户数) 扫描 | 惊群重连、发布重启 | 写锁内遍历 5 万用户，建连延迟飙升 |
| G4 | 每帧 1 goroutine、无全局上限 | 高消息率 | goroutine 创建/GC 抖动；单流 `SendMsg` 并发不安全 |
| G5 | 关闭不排空 | 发布/缩容 | 客户端立刻重连到未就绪实例，形成重连风暴 |
| G6 | presence 只靠 TTL 判活 | 进程崩溃 | 最长 60s 内仍被定向投递，直到 TTL 过期 |

> 关键理解：**G1/G6 是“路由准确性”问题，G2 是“兜底成本”问题，G3/G4 是“单机容量”问题，G5 是“发布可用性”问题。** 它们必须一起改，否则多副本只是把单点换成“更复杂的单点”。

---

## 3. 目标架构

```mermaid
flowchart TD
    subgraph EDGE["边缘"]
        LB["LB / nginx"]
    end
    subgraph GW["gateway 副本组"]
        G1["gateway-1<br/>AZ-a"]
        G2["gateway-2<br/>AZ-b"]
        G3["gateway-3<br/>AZ-a"]
    end
    subgraph REG["实例注册"]
        R[("Redis<br/>gw:alive:{replica}<br/>TTL 10s")]
    end
    subgraph BIZ["biz 副本组"]
        B1["biz-1"]
        B2["biz-2"]
    end
    subgraph BUS["下行通道"]
        D["gRPC 直投（主）"]
        C1[("gw:down:{replica}（兜底）")]
    end
    LB --> G1
    LB --> G2
    LB --> G3
    G1 -->|"注册/续约"| R
    G2 --> R
    G3 --> R
    G1 -->|"gRPC 上行流"| B1
    G1 --> B2
    G2 --> B1
    G2 --> B2
    B1 -->|"查 registry + presence"| R
    B1 --> D
    D --> G1
    B1 -->|"直发失败"| C1
    C1 --> G1
```

### 3.1 设计要点

| 设计 | 做法 | 解决 |
|---|---|---|
| 实例注册 | 每个 gateway 每 3s `SET gw:alive:{replica} {addr,az,conns} EX 10` | G1/G6 |
| 关闭摘流 | 收到 SIGTERM：`readyz=503` → 从 LB 摘除 → 发 1012（带 `retry_after_ms`）→ 等 10s 排空 → 删 registry/presence → 退出 | G5 |
| 定向兜底 | 频道改为 `gw:down:{replica}`，biz 只发往目标副本；未知副本才走一次全局 `gw:down:unknown` | G2 |
| 建连计数 | `atomic.Int64` 维护连接数；连接表按 userID 哈希分 64 个 shard，每个 shard 一把锁 | G3 |
| 上行 worker pool | 每 gateway 固定 N 个 worker + 有界队列；队列满则对读循环施加背压（不回 ack，让客户端超时重发） | G4 |
| 每流单写者 | 每条 gRPC 流一个 writer goroutine + 有界帧队列；`Send` 只在 writer 里调用 | G4 |
| presence 批量续约 | gateway 每 45s 把本地连接按 1000 条一批 pipeline `ZADD`，不再“每心跳一次 Redis” | 见 05 |
| 跨 AZ 优先 | registry/presence 带 AZ；biz 直投优先同 AZ，跨 AZ 仅当同 AZ 无副本 | 延迟 |

### 3.2 实例注册的数据结构

```
gw:alive:{replica}  STRING  value = JSON {addr, az, conns, startedAt}  TTL = 10s
gw:replicas         SET     member = replica                     （可选，便于枚举）
presence:{uid}      ZSET    member = deviceId, score = expireAtMs
presence:{uid}:meta HASH    field = deviceId, value = "{replica}:{socketId}:{az}"
```

- `gw:alive` 由 gateway 自己续约；崩溃后 10s 内消失。
- biz 直投前查 `gw:alive:{replica}`，但**本地缓存 3–5s**，不要每帧一次 Redis；直投失败时才强制刷新。
- presence TTL 按 05 的 120s（刷新 45s），作为“用户在线”的判据；两者职责分离：**registry 判 gateway 活，presence 判用户在线**。

### 3.3 上行：从“每帧一 goroutine”到固定 worker 池

> 分片键说明：当前所有上行帧按 `userId % streams` 选流。若 04 采用“gateway 按 `conversationId` 选消息 owner”，则 `message.send` 需要**独立的按会话流池**，其它帧（heartbeat/resume/call/read）仍按 userId。两种流池可以在同一 gateway 内并存。

当前 `edge.go` 每帧 `go func()`；多副本后单 gateway 的连接数下降，但单连接消息率可能上升，仍需上界。

```
readLoop → 解析 type/clientMsgId → 入 per-connection 有界队列（长度 64）
        → 全局有界队列（长度 8192）
        → N 个 worker（N = 2 × CPU）
        → 选 biz 流（userId % n，健康降级）
        → 等待 ack → 回写客户端
```

背压策略：
- per-connection 队列满：阻塞 readLoop（TCP 背压），不丢帧。
- 全局队列满：拒绝新帧并回 `message.error{code:"server_busy"}`，客户端按 `clientMsgId` 重试；**不要**无限堆积。
- 同一 `clientMsgId` 在途去重保留（`conn.go:231-239`）。

### 3.4 下行：直投为主、定向兜底、全局广播只做“寻址”

| 场景 | 路径 | 成本 |
|---|---|---|
| presence 命中且 registry 活 | biz → 目标 gateway gRPC 流 → 本地 hub | 1 次 RPC（可按 gateway 批量） |
| presence 命中但 registry 死 | biz 跳过直投 → 目标副本频道已无人订阅 → 记 miss；用户重连后 `/sync` 补 | 1 次 publish，0 投递 |
| presence 未命中（可能刚上线） | biz → `gw:down:unknown` 全局频道，所有 gateway 查本地表 | O(N)，但只应在“刚上线/状态抖动”发生 |
| 目标设备明确 | 帧里带 `targetDeviceId`，gateway 只投该设备 | 避免多设备重复 |

> **优化点**：群消息扇出时，biz 先按 gateway 聚合目标用户，再对每个 gateway 发**一帧批量下行**（`userIds[]`），把 O(成员数) 次 RPC 降到 O(gateway 数)。gateway 侧新增 `RouteToUsers` 批量入口，内部仍逐用户入队。

### 3.5 优雅关闭时序

```mermaid
sequenceDiagram
    participant O as 编排/LB
    participant G as gateway
    participant R as Redis
    participant C as 客户端
    O->>G: SIGTERM
    G->>G: readyz 置 503
    O->>G: 健康检查失败，摘除
    G->>C: 1012 + retry_after_ms
    C->>C: 退避（带抖动）
    G->>G: 等待 send buffer 排空（≤10s）
    G->>R: DEL gw:alive:{replica}
    G->>R: 批量 ZREM/HDEL 本机 presence
    G->>G: 退出
    C->>O: 重连到其它 gateway
```

关键：**先摘流，再通知客户端**。如果先发 1012 再摘流，客户端可能立刻重连到同一台正在退出的实例。

---

## 4. 容量模型

| 指标 | 当前实测/配置 | 目标 |
|---|---|---|
| 单连接内存 | 10k 连接 291MB ≈ 29KB/连接 | ≤ 30KB/连接（send buffer 256 条，但平均帧远小于 1MB） |
| 单连接 goroutine | 2（read/write）+ 浮动上行 | 2 + 固定 worker 分摊 |
| 单 pod 连接数 | 上限 50000，但未验证 | **10000–20000**（按 PDB 与故障爆炸半径定） |
| 单 pod 消息率 | 2800 msg/s 时 gateway 0.44–0.48 核 | 每万连接约 0.5–1 核（纯转发） |
| 集群规模 | 1 | 10 万连接 = 6–10 个 pod |

> 不要把 `GATEWAY_MAX_CONNS` 设成 5 万去“省 pod”。单 pod 连接越多，重启/崩溃的影响面越大，重连风暴越猛。**用更多小 pod + 优雅摘流**，比少量大 pod 更稳。

---

## 5. 实施步骤

| 步 | 动作 | 验收 |
|---|---|---|
| 1 | 加 `gw:alive` 注册与续约；`/readyz` 检查注册状态 | registry 键 TTL 正常 |
| 2 | 建连计数改原子变量；连接表分 shard | 5 万连接下建连 p99 不随在线数线性增长 |
| 3 | 上行改固定 worker 池 + 有界队列 | 峰值 goroutine 数 ≤ 常数；无丢帧 |
| 4 | 每条 gRPC 流加单 writer goroutine | 消除并发 `Send`，fallback 率下降 |
| 5 | 兜底频道改 `gw:down:{replica}` | 全局广播占比 < 1% |
| 6 | 优雅关闭：摘流 → 1012 → 排空 → 删 presence | 滚动发布 0 个客户端报错 |
| 7 | 客户端退避加抖动、支持 `retry_after_ms` | 惊群重连峰值下降 ≥ 50% |
| 8 | 部署 ≥2 副本，LB 轮询 | 杀 1 副本，其余连接 30s 内恢复 |

### 5.1 客户端配套改动

当前 `wsClient.ts` 的退避：

```ts
const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS);
```

改为：

```ts
const base = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS);
const delay = base * (0.5 + Math.random()); // 抖动，避免同刻重连
```

并在收到 1012 时读取 `retry_after_ms`，优先使用服务端建议值。iOS 端需同步同样的抖动逻辑。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| 单容器部署 | `docker/docker-compose.prod.yml:117-153` |
| 连接/缓冲/心跳配置 | `gateway/internal/config/config.go:64-71` |
| 每连接 2 goroutine | `gateway/internal/hub/hub.go:192-194` |
| 本地连接表与锁 | `gateway/internal/hub/hub.go:36-38` |
| 建连 O(用户数) 扫描 | `gateway/internal/hub/hub.go:86,163-170` |
| 上行分片与多后端 | `gateway/internal/upstream/grpc.go:81-83`、`multi.go:45-60` |
| 每帧一 goroutine | `gateway/internal/hub/conn.go:208,296` |
| 每帧两次 JSON 解析 | `gateway/internal/hub/conn.go:182-230,258` |
| traceparent 透传 | `gateway/internal/hub/conn.go:84-96`、`observability/tracing.go` |
| 下行兜底广播 | `gateway/internal/backplane/backplane.go:27,38-62` |
| presence 键与 TTL | `gateway/internal/presence/presence.go:31-50` |
| 邮箱 TTL/上限 | `gateway/internal/mailbox/mailbox.go:29-40` |
| 关闭只发 1012 | `gateway/internal/hub/hub.go:174-190`、`main.go:183-200` |
| 客户端无抖动退避 | `web/src/ws/wsClient.ts:323-324` |

> 未验证项：单 pod 2 万连接的实际内存/CPU 需在目标机型压测确认；本文给的是基于 10k=291MB 的线性外推，未做 2 万连接实测。
