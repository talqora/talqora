# Presence 写路径容量分析

> 期次目录：`26-12-06-最大并发容量实测`。配套主报告：[`最大并发容量压测报告.md`](./最大并发容量压测报告.md) §3.3、§7 P0。
> 指标口径：[`指标口径与术语定义.md`](./指标口径与术语定义.md) §2.2；批量关闭的 Remove 失败/键残留/陈旧路由单独见 [`批量断开Presence残留与陈旧路由分析.md`](./批量断开Presence残留与陈旧路由分析.md)。
> 证据数据：`data/s8_conns_multilevel_gateway.json` / `_table.csv`、`data/s8_conns50k_ip_*`、`data/s8_conns50k_nohb_*`、`data/gateway_multilevel.log.gz`。
> 本轮没有改产品代码；本文是**容量归因 + 修复方案 + 下一步实验设计**。

---

## 一、结论摘要

1. **连接本身不是瓶颈**：无应用心跳时 **49,750 条连接稳定持有、零掉线**，gateway CPU **0.7%**、RSS **1.69 GB**；带心跳 49,517/49,802 条也零掉线。`gateway_connections == 客户端持有`、`droppedAfterOpen=0`、`gateway_evicted_total=0`。
2. **先失效的是 presence 心跳续约**：10k/20k/30k 级 presence 失败 **0**；40k 级心跳续约失败 **4,866 次/60s（约 5%）**；50k 级 **96,873 次/60s（约 80%）+ 329 次登记失败**。
3. **无心跳对照是决定性证据**：同样 49,750 条连接，关闭应用层心跳（仅协议 ping/pong）后 **register/refresh 失败均为 0**，**单级** CPU 从 2.5 核降到 0.13 核、RSS 从 2.5 GB 降到 1.69 GB。差量就是 **每 25 s 一次的 presence 写**。
4. **错误形态**：50k 级 `refresh` 失败中 120,009 次是 `context deadline exceeded`、74,584 次是 `dial tcp 127.0.0.1:6379: i/o timeout`；`remove` 失败中 24,350 次 dial、23,970 次 deadline。换成 `REDIS_URL=127.0.0.1` 后仍存在，**不是 DNS**。
5. **直接原因是 presence 写路径被自己的命令形态/pool 卡住**：`Refresh` 每 25 s 一次，50k 连接 = **2,000 次/s**；每次是 `TxPipeline`（MULTI + ZADD presence + ZADD gw:devices + EXPIRE + EXEC，约 5 条命令）。go-redis 默认 `PoolSize = 10 × GOMAXPROCS = 180`（实测 `connected_clients=181`），3 s 上下文在 pool 排队/cancel 后反复重拨，形成“超时 → 连接被判坏 → 重拨 → dial 超时 → 更多超时”的正反馈。
6. **容量拐点在 30k–40k 连接之间**：按 `H = N/25`，30k = 1,200 次/s（0 失败）、40k = 1,600 次/s（约 5% 失败）、50k = 2,000 次/s（约 80% 失败）。按 pool 180 反推，刷新一次占用连接约 **100–120 ms** 时容量约 1,500–1,800 次/s，与观测吻合。
7. **批量断开会留下 presence 残留**：49,517 条关闭中 44,721 次 `Remove` 失败（90.3%）；无心跳 49,750 条中 49,421 次失败（99.3%）。Redis 残留 **99,894 个 `presence:*` 键，`TTL=-1`**（键本身没有 TTL，靠 member score 过期）。`ReplicaForDevice` 直接 `HGET meta`、**不校验 score**，可能把定向下行路由到已死网关，最终靠 fallback 兜底。
8. **修复顺序**：P0 = 扩 pool（512–1024）+ 超时/重试参数；`Refresh` 改普通 pipeline/Lua，去掉 `gw:devices` 的每跳写；批量续约（5 s 一批）；`Remove` 异步/批量 + 给 presence 键加 TTL；`ReplicaForDevice` 加 `ZSCORE` 判活。P1 = 补 Redis pool/命令指标，做 50k 复测与远程压测端/多 IP 对照，排除同机端口耗尽这一测试端因素。

---

## 二、现象与证据

### 2.1 连接保持：零掉线

| 目标连接 | 实际持有 | 网关连接数 | 建连成功率 | gateway RSS | goroutine | 服务端 CPU |
|---|---|---|---|---|---|---|
| 10,000 | 10,000 | 10,000 | 100% | 446 MB | 20,027 | 0.4% |
| 20,000 | 20,000 | 20,000 | 100% | 922 MB | 40,027 | 0.7% |
| 30,000 | 29,999 | 29,999 | 99.99% | 1,299 MB | 60,024 | 1.1% |
| 40,000 | 39,948 | 39,948 | 99.48% | 1,847 MB | 79,922 | 1.6% |
| 50,000 | 49,517 | 49,517 | 95.19% | 2,503 MB | 99,063 | 6.9% |

- 差额全部是压测端 `EADDRINUSE`（本地端口冲突），不是网关拒绝；`droppedAfterOpen=0`、`gateway_evicted_total=0`。
- 50k 单级（Redis IP）49,802/50,001，网关 49,802/49,802；无心跳单级 49,750/50,001，网关 49,750/49,750。

### 2.2 presence 失败随连接数突变

| 级别 | presence 登记失败 | presence 续约失败 | presence 摘除失败 | 说明 |
|---|---|---|---|---|
| 10,000 | 0 | 0 | 0 | 健康 |
| 20,000 | 0 | 0 | 0 | 健康 |
| 30,000 | 0 | 0 | 0 | 健康 |
| 40,000 | 0 | **4,866** | 0 | 续约开始失败（约 5%） |
| 50,000 | **329** | **96,873** | **44,721** | 续约约 80% 失败；关闭时摘除 90% 失败 |

> 多级表是每级 **hold 60s** 的窗口计数；50k 单级（`REDIS_URL=127.0.0.1`）的 195,120 是**整轮（含 50k ramp）**计数，不能与 60s 列直接比。单级完整计数：登记失败 385、续约失败 **195,120**、摘除失败 48,500。

### 2.3 错误分类（50k 单级，Redis 用 IP；整轮含 ramp）

| 操作 | 错误 | 次数 | 含义 |
|---|---|---|---|
| Refresh | `context deadline exceeded` | 120,009 | 3 s 上下文内拿不到 pool 连接 / 命令未完成 |
| Refresh | `dial tcp 127.0.0.1:6379: i/o timeout` | 74,584 | go-redis 重拨 Redis 失败 |
| Refresh | `[::1]:6379` / `read tcp` 超时 | 4 | 少量 IPv6/读超时 |
| Remove | `dial tcp 127.0.0.1:6379: i/o timeout` | 24,350 | 关闭瞬间重拨失败 |
| Remove | `context deadline exceeded` | 23,970 | 关闭瞬间 pool 排队超时 |
| Register | `context deadline exceeded` | 355 | 握手期 pool 排队 |
| Register | `dial tcp 127.0.0.1:6379: i/o timeout` | 30 | 握手期重拨失败 |

> 第一次出现 `lookup localhost: i/o timeout` 是在 `REDIS_URL=localhost` 的轮次；换成 `127.0.0.1` 后 DNS 错误消失，但 deadline/dial 仍在——**DNS 只是叠加因素，不是根因**。

### 2.4 无心跳对照：差量就是心跳写

| 跑法 | 连接数 | 应用心跳 | register/refresh 失败 | gateway CPU | gateway RSS | goroutine |
|---|---|---|---|---|---|---|
| 50k + 心跳（Redis IP） | 49,802 | 25 s | 385 + 195,120 | 14.0%（2.5 核） | 2.50 GB | ~99k |
| 50k + **无应用心跳**（仅协议 ping/pong） | 49,750 | — | **0 + 0** | **0.7%（0.13 核）** | **1.69 GB** | 99,526 |

- 两者连接数几乎一样，差别只在“每 25 s 一次 presence `Refresh`”。
- 无心跳时 `Remove` 仍有 49,421 次失败——说明**关闭路径的同步 Remove 是另一个独立问题**，与心跳无关。

### 2.5 批量关闭后的键残留

- 50k + 心跳：49,517 条关闭，`Remove` 失败 44,721（90.3%）；50k 无心跳：49,750 条关闭，失败 49,421（99.3%）。
- Redis 残留 **99,894 个 `presence:*` 键**，抽样 `TTL=-1`；键结构：
  - `presence:{userId}`：ZSET，member=deviceId，score=过期时刻（ms）；
  - `presence:{userId}:meta`：HASH，field=deviceId，value=`{replica}:{socketId}`。
- 键本身没有 TTL；member score 过期后在线判定会过滤，但 `ReplicaForDevice` 直接 `HGET meta`，不校验 score。
- 测试结束后已清理 `presence:9*` 合成用户键；99,894 是**清理前**计数；证据在 `data/gateway_multilevel.log.gz`。

---

## 三、代码路径（为什么是这里先坏）

### 3.1 注册：握手期 3 s

`gateway/internal/ws/server.go:105-122`：`hub.NewConn` 成功后，用 3 s 上下文 `presence.Register`；失败只 `Warn`，**仍然 `hub.Start(c)`**。所以注册失败不会拒绝连接，但 Redis 里没有该用户 → 直投缺失，只能走 fallback。

### 3.2 心跳：读循环里同步 Refresh

`gateway/internal/hub/conn.go:137-160`：

- 收到 `heartbeat` → `presence.Refresh(ctx 3s)` → 成功/失败都回 `heartbeat.ack`；
- `Refresh` 在 `readLoop` 里同步执行；3 s 上下文意味着单条连接的读循环最多被阻塞 3 s；
- 50k 连接 × 每 25 s 一次 = **2,000 次/s**。

```mermaid
sequenceDiagram
  autonumber
  participant C as 客户端
  participant G as gateway
  participant H as Conn.readLoop
  participant P as presence.Registry
  participant R as Redis(pool 180)

  C->>G: heartbeat(25 s)
  G->>H: dispatchLocal
  H->>P: Refresh(ctx 3 s)
  P->>R: TxPipeline 5 命令<br/>MULTI / ZADD presence / ZADD gw:devices / EXPIRE / EXEC
  R-->>P: OK 或 context deadline / dial timeout
  P-->>H: err（失败也继续）
  H-->>C: heartbeat.ack
  Note over C,R: 50k × 1/25 s = 2,000 次/s
```

### 3.3 写放大：每次心跳 5 条命令

`gateway/internal/presence/presence.go:40-63`：

- `Register`：`TxPipeline` = `MULTI` + `ZADD presence` + `HSET meta` + `ZADD gw:devices` + `EXPIRE gw:devices` + `EXEC`；
- `Refresh`：`TxPipeline` = `MULTI` + `ZADD presence` + `ZADD gw:devices` + `EXPIRE gw:devices` + `EXEC`；
- `Remove`：`TxPipeline` = `MULTI` + `ZREM presence` + `HDEL meta` + `EXEC`。

`gw:devices` 的 TTL 是 **24 h**（`gateway/internal/mailbox/mailbox.go:24-25`），但 `Refresh` 每 25 s 就 `ZADD` + `EXPIRE` 一次——**3,456 倍的无效写**。这是最明显的低风险优化点：心跳只需要续 `presence`，不需要每跳续设备全集。

### 3.4 Redis 客户端：默认 pool 180，无自定义超时

`gateway/cmd/gateway/main.go:44-51`：

```go
opt, err := redis.ParseURL(cfg.RedisURL)
rdb := redis.NewClient(opt)
subRdb := redis.NewClient(opt) // 订阅独立
```

- 没有设置 `PoolSize`、`MinIdleConns`、`DialTimeout`、`ReadTimeout`、`PoolTimeout`、`MaxRetries`；
- go-redis 默认 `PoolSize = 10 × GOMAXPROCS = 180`；实测 Redis `connected_clients=181`（含 1 条其他连接）；
- `subRdb` 只用于 pub/sub，不占 presence 命令池；但 `rdb` 还共享给 mailbox（`main.go` 里 `mailbox.NewRedis(rdb)`），`mailbox.Trim` 也走这个池；本轮心跳帧不带 `lastDseq`，Trim 未触发。

### 3.5 关闭：一个 3 s 上下文串行做两件事

`gateway/internal/hub/conn.go:84-102`：

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
if err := c.hub.presence.Remove(ctx, ...); err != nil { Warn }
if err := c.hub.upstream.NotifyDisconnect(ctx, ...); err != nil { Warn }
```

- `Remove` 与 `NotifyDisconnect` **共用同一个 3 s 上下文**；Remove 一旦慢，NotifyDisconnect 直接没时间；
- 50k 连接同时关闭 → 50k 个 `Remove` + 50k 个 gRPC 通知同时涌入；`Remove` 失败 90%–99%；
- `close()` 在每个连接的读循环 goroutine 里执行，不是后台队列。

### 3.6 读侧：在线判定看 score，定向设备不看 score

`biz/internal/service/presence.go`：

- `FilterOnline` / `ReplicaOf` 用 `ZRangeByScore(Min=now)`，**看 score**；过期 member 不会被选中；
- `GetDevices` 先惰性删除 `score < now` 的 member，再 `HMGet meta`；
- `ReplicaForDevice`（`presence.go:128-139`）直接 `HGet presence:{uid}:meta deviceID`，**不校验 ZSET score**——Remove 失败/过期后仍可能返回旧 replica，定向下行打到死网关，最终靠 fallback。

---

## 四、容量模型与根因链

### 4.1 心跳速率与失败曲线

`H = N / 25`（25 s 心跳）：

| 连接数 N | 心跳 H（次/s） | 观测 presence 续约失败 | 失败率 |
|---|---|---|---|
| 30,000 | 1,200 | 0 / 60 s | 0 |
| 40,000 | 1,600 | 4,866 / 60 s | ~5% |
| 50,000 | 2,000 | 96,873 / 60 s | ~80% |

- 失败率在 **1,200 → 1,600 次/s** 之间开始抬头，**1,600 → 2,000** 急剧恶化；这是典型的**固定容量资源排队**，不是线性变慢。
- 按 pool 180 反推：`容量 ≈ 180 / T_refresh`。若 `T_refresh ≈ 120 ms`，容量 = 1,500 次/s；与拐点 1,500–1,800 次/s 吻合。
- `T_refresh` 包含：pool 排队 + `MULTI/EXEC` 5 条命令 + Redis 处理 + 网络 RTT + go-redis 调度。3 s 上下文意味着**只要排队超过 3 s 就 cancel**；cancel 后连接可能被判坏/丢弃，触发重拨。

### 4.2 正反馈：超时 → 重拨 → dial 超时

```mermaid
flowchart TD
  A["心跳 H = N/25<br/>50k = 2,000 次/s"] --> B{"H 超过 presence 写容量？<br/>≈1,500–1,800 次/s"}
  B -->|否| C["Refresh 成功"]
  B -->|是| D["pool 180 排队<br/>3 s 上下文超时"]
  D --> E["连接被判坏/丢弃<br/>go-redis 重拨"]
  E --> F["同机 50k loopback socket 下<br/>dial 127.0.0.1:6379 超时"]
  F --> G["pool 抖动<br/>更多命令排队"]
  G --> D
  D --> H["member score 过期<br/>用户离线/直投退化"]
```

- `context deadline exceeded` = pool 排队/命令未完成；
- `dial i/o timeout` = 连接被替换时的重拨失败；
- 放大因素：每次 `Refresh` 5 条命令（含 `gw:devices` + `EXPIRE` 的无效写）、`TxPipeline` 的 `MULTI/EXEC`、3 s 上下文、pool 仅 180、无重试/超时调优。
- **更重的生产影响**：`Refresh` 在 `heartbeat.ack` 之前同步执行；3 s 上下文可让 ack 超过客户端 1.5 s 的 heartbeat 等待阈值，触发客户端重连 → 新连接 Register → 更高写负载。本轮 harness 只发心跳、不强制 1.5 s 内等 ack，所以生产环境的实际影响可能比本轮数据更重。
- **测试端因素**：同机 50k 客户端显式绑定了大量本地端口（1025–65535），可能挤压宿主临时端口；gateway 的 Redis 重拨也走临时端口，`dial i/o timeout` 可能是“端口/网络栈压力”而不是 Redis 逻辑错误。无心跳对照只需 270 次/s 的 Register，不触发重拨，所以 0 失败；带心跳 2,000 次/s 触发 pool 抖动后，重拨就撞上这个压力。**这一因素需要在生产/远程压测端复测排除**（见 §七）。

### 4.3 根因结论（分清“已证实”与“推断”）

**已证实**：

- 连接保持不是瓶颈：49,750 条无心跳零掉线，CPU 0.7%；
- 差量是心跳写：关心跳后 presence 失败 0；
- 失败形态是 deadline + dial 超时，不是 DNS（IP 轮仍失败）、不是 Redis maxclients（181 << 10,000）、不是 maxmemory（0 / noeviction）、不是 CPU（2.5/18 核）；
- 批量关闭时同步 `Remove` 失败 90%–99%，键无 TTL、残留 99,894 个；
- `ReplicaForDevice` 不校验 score。

**强推断**：

- presence 写容量约 **1,500–1,800 次/s**（pool 180 × 100–120 ms/次）；
- `TxPipeline` 5 条命令 + `gw:devices` 每跳写 + 3 s 上下文 + 无 pool 调优，共同把容量压到心跳速率以下；
- pool 抖动后的重拨在同机 50k socket 下更容易超时，形成正反馈；
- 生产（客户端不在同一台机）阈值可能更高，但**修复前不能假设 50k 安全**。

**未完全隔离**：

- pool 等待 vs Redis 单线程 RTT vs 宿主端口压力的各自占比；
- 需要 §七 的 A/B（扩 pool、去 `gw:devices`、批量、异步 Remove、远程压测端）来分离。

---

## 五、影响

1. **在线状态错误**：Refresh 失败后 member score 60 s 过期，用户被判离线；`FilterOnline`/`ReplicaOf` 不再选中，群扇出/定向下行退化。
2. **定向下行可能打到死网关**：`ReplicaForDevice` 不校验 score；Remove 失败留下 meta；`RouteToUser` 找不到连接时 fallback，但多一跳、可能丢帧/延迟。
3. **Redis 键泄漏**：键无 TTL；批量关闭 Remove 失败后，键和 meta 长期存在；测试里 49.5k 连接留下 99,894 个键。生产 deviceId 稳定，member 不会像本轮每连接唯一 deviceId 那样膨胀，但**键/`Remove` 失败是真实缺陷**。
4. **资源成本**：带心跳 **单级** 50k 时 gateway CPU 2.5 核（14%）、RSS 2.5 GB；无心跳 0.13 核（0.7%）、1.69 GB。presence 写路径把连接成本抬高了约 **19× CPU / 0.8 GB**（多级 50k 因续约大量失败、实际工作量反而少，只跑 6.9%）。
5. **连接容量结论被误读**：TCP 能挂 5 万，但带正确 presence 的**安全连接数约 3 万**；要承诺 5 万必须先修 presence。

---

## 六、优化方案

### 6.1 P0（决定能否把安全连接从 30k 提到 50k）

| # | 改动 | 预期 | 风险/注意 |
|---|---|---|---|
| 1 | **go-redis pool 180 → 512–1024**，显式 `DialTimeout=2s`、`Read/WriteTimeout=2s`、`PoolTimeout=2s`、`MinIdleConns=64`、`MaxRetries=1` | 直接提高 presence 写并发；pool 等待下降 | Redis `maxclients=10000`；每网关 2 个 client（rdb/subRdb）× 副本数，需算总连接预算 |
| 2 | **`Refresh` 改普通 `Pipeline` 或单条 Lua**，去掉 `TxPipeline` 的 `MULTI/EXEC` | 每次少 2 条命令、少事务开销 | `ZADD` 本身原子；不需要 MULTI/EXEC |
| 3 | **心跳不再 `touchDevice`**：`gw:devices` 只在 Register 写，或每 5 min 后台续一次 | 每跳命令 5 → 1–2 条；写放大约 3–5× 下降 | `DevicesTTL=24h`，25 s 续一次本来就是浪费 |
| 4 | **批量续约**：后台 goroutine 每 5 s 收集 `(userID, deviceID)`，每 500–1000 条一个 pipeline 批量 `ZADD` | 2,000 次/s → 200–400 次/s RTT；pool 占用大幅下降 | 批量间隔必须 < presence TTL（60 s）；队列有界；去重 |
| 5 | **`Remove` 异步/批量**：关闭时投递到有界队列，后台批量 `ZREM`+`HDEL`；`Remove` 与 `NotifyDisconnect` 分开上下文 | 关闭风暴不再打满 pool；remove 失败率下降 | 队列满时的降级策略（丢弃 + TTL 兜底）；不能阻塞 close |
| 6 | **presence 键加 TTL**：`EXPIRE presence:{uid} 120s`、`:meta` 同 TTL；每次写续期 | 即使 Remove 失败，键 2×心跳 TTL 后自动消失 | TTL 必须 > 心跳间隔；多设备时任一设备续期会延长整键，但 member score 仍过滤过期设备 |
| 7 | **`ReplicaForDevice` 加 `ZSCORE` 判活** | 不再把定向下行路由到已死网关 | 多 1 条 Redis 命令；可与 HGet 放同一 pipeline |

### 6.2 P1（可观测性与隔离）

1. **补指标**：`presence_refresh_total{result}`、`presence_remove_total{result}`、`redis_pool_used/idle/wait_seconds`、`redis_cmd_duration_seconds{cmd}`；当前 gateway 没有这些指标，故障只能靠日志计数。
2. **远程压测端/多 IP 对照**：本轮同机 50k 客户端显式占端口；用第二台机器或 loopback 别名（需 sudo）复测，排除宿主临时端口耗尽对 Redis 重拨的影响。
3. **Redis Unix socket 诊断**：如果怀疑端口压力，可让 gateway 用 `unix:///...` 连 Redis（go-redis 支持 `Network=unix`）做一次对照；不作为生产默认。
4. **Redis 预算**：`maxclients=10000`；pool 1024 × 2 client × N 副本 + biz 48；多副本前先算，必要时上 PgBouncer 式的 Redis 代理/分片。

### 6.3 P2（不建议先做）

- 把 `GATEWAY_HEARTBEAT_TIMEOUT_SEC` 从 60 s 调大：只会延迟离线判定，不解决写容量。
- 关闭 presence：会破坏 `FilterOnline`/`ReplicaOf`/定向投递，不可接受。
- 把心跳间隔从 25 s 调大：客户端协议固定 25 s；收益有限（2,000→1,667 次/s），且影响在线判定。
- `synchronous_commit` 那套是 PG 的，和 presence 无关；不要混。

---

## 七、实验计划（下一步）

### 7.1 A/B 矩阵

| 组 | 配置 | 连接/时长 | 观测 |
|---|---|---|---|
| 基线 | 当前 pool 180 + TxPipeline + 每跳 touchDevice | 50k × 60s | presence 失败、Redis pool 等待、CPU/RSS |
| A | pool 512 | 同上 | 失败率是否降 |
| B | 普通 pipeline / Lua（去 MULTI/EXEC） | 同上 | 命令数/失败率 |
| C | 心跳不写 `gw:devices` | 同上 | 写放大量、失败率 |
| D | 批量续约 5 s | 同上 | RTT 次数、失败率、在线正确性 |
| E | 异步 Remove + 键 TTL | 50k 关闭 | remove 失败率、残留键数 |
| F | A+B+C+D+E | 同上 | 是否 0 失败、CPU/RSS |

- 每级至少 2 轮；50k ramp 约 3 min + hold 60s；建议在独立时段做，避免磁盘/Redis 其他负载。
- 同时跑 **30k/40k**，确认拐点是否后移，而不是只看 50k 一个点。
- 控制组：50k 无心跳（已知 0 失败）、50k 带心跳（已知 80% 失败）。

### 7.2 验收指标

- 50k × 60s：`presence_refresh` 失败 **0**、`register` 失败 0；
- 关闭后 `Remove` 失败 < 1%，`presence:*` 键数在 TTL 后回落到 0；
- 连接零掉线、`gateway_evicted=0`；
- Redis CPU < 50%、gateway CPU/RSS 不高于当前基线（理想是显著下降）；
- 在线判定正确：`FilterOnline`/`ReplicaOf`/`ReplicaForDevice` 对已关闭设备返回空；
- 定向下行 direct 比例不下降、fallback 不上升。

### 7.3 测试端隔离

- 用第二台机器/多 IP 复测 50k；若同机端口压力是 `dial` 超时的主因，远程端应显著改善；
- 若远程端仍 40k 起失败，则 presence 写容量是真实瓶颈，按 P0 修；
- 无论哪种，`Remove` 泄漏和 `ReplicaForDevice` 不校验 score 都是真实缺陷，要修。

---

## 八、风险与边界

1. **pool 不是越大越好**：Redis 单线程、`maxclients=10000`；1024 × 2 client × 多副本会撞上限；先算预算，再压测。
2. **批量续约的 TTL**：批量间隔必须 < 60 s；否则用户会在两次批量之间被判离线。建议 5 s，队列有界。
3. **键 TTL 的语义**：多设备共享一个 `presence:{uid}` 键；任一设备续期会延长整键；过期 member 仍靠 score 过滤，不影响在线判定，但要接受“键比设备活得久一点”。
4. **异步 Remove 的丢弃**：队列满时只能丢弃 + 依赖键 TTL；必须监控丢弃数，不能静默。
5. **`NotifyDisconnect` 也在 3 s 上下文里**：只修 presence 不够，关闭风暴还会打 gRPC 上行流；建议一起异步化/分批。
6. **同机压测的端口因素**：本轮 `dial i/o timeout` 可能是测试端与 gateway 抢宿主端口；不要把“50k 失败”全部归因于 presence 代码，也不要把“修完 pool 就一定 50k”当成结论——必须远程复测。
7. **本轮没有改产品代码**：以上是方案与实验设计；任何实现都要走独立优化分支 + A/B + 正确性校验。

---

## 九、附录

### 9.1 代码索引

| 对象 | 位置 |
|---|---|
| 握手/注册 | `gateway/internal/ws/server.go:105-122` |
| 心跳/Refresh | `gateway/internal/hub/conn.go:137-160` |
| 关闭/Remove+NotifyDisconnect | `gateway/internal/hub/conn.go:84-102` |
| Register/Refresh/Remove/touchDevice | `gateway/internal/presence/presence.go:40-72` |
| Redis 客户端（默认 pool） | `gateway/cmd/gateway/main.go:44-51` |
| `gw:devices` TTL 24h | `gateway/internal/mailbox/mailbox.go:24-25` |
| 读侧在线/定向 | `biz/internal/service/presence.go:63-139` |
| `ReplicaForDevice` 不校验 score | `biz/internal/service/presence.go:128-139` |
| 连接配额/心跳超时 | `gateway/internal/config/config.go:62-64` |

### 9.2 证据文件

| 文件 | 内容 |
|---|---|
| `data/s8_conns_multilevel_gateway.json` / `_table.csv` | 10k→50k 连接与 presence 失败逐级证据 |
| `data/s8_conns50k_ip_gateway.json` / `_table.csv` | 50k + 心跳（Redis IP）单级 |
| `data/s8_conns50k_nohb_gateway.json` / `_table.csv` | 50k 无应用心跳对照 |
| `data/gateway_multilevel.log.gz` | 网关逐级日志（presence 失败原始计数） |
| `data/s8_conns_multilevel_table.csv` | 连接/RSS/goroutine/CPU 表 |
| `shots/连接容量_1万到5万连接_约5万活跃_1622.png` | Grafana 连接容量面板 |

### 9.3 关键 Redis 配置

| 参数 | 值 |
|---|---|
| `maxclients` | 10,000 |
| `timeout` / `tcp-keepalive` | 0 / 300 |
| `tcp-backlog` | 511（宿主 `somaxconn=128`） |
| `appendonly` / `appendfsync` | yes / everysec |
| `io-threads` / `hz` | 1 / 10 |
| `maxmemory` / policy | 0 / noeviction |

> `connected_clients=181` 是 presence 池满的直接证据；`maxclients=10000` 说明不是 Redis 拒绝连接，而是**客户端 pool 自己只有 180 条**。
