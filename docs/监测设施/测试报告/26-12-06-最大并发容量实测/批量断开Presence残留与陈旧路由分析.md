# 批量断开 Presence 残留与陈旧路由分析

> 期次：`26-12-06-最大并发容量实测`。配套主报告：[`最大并发容量压测报告.md`](./最大并发容量压测报告.md) §3.4、§7 P0。  
> 相关文档：[`Presence写路径容量分析.md`](./Presence写路径容量分析.md)（心跳写容量）、[`连接容量与压测端端口限制分析.md`](./连接容量与压测端端口限制分析.md)、[`指标口径与术语定义.md`](./指标口径与术语定义.md) §2.2。  
> 证据数据：`data/s8_conns_multilevel_gateway.json`、`data/s8_conns50k_ip_gateway.json`、`data/s8_conns50k_nohb_gateway.json`、`data/gateway_multilevel.log.gz`。  
> 本轮没有改产品代码；本文单独分析**批量关闭路径**的缺陷，它和“心跳续约容量”是两个独立问题，修复与验收也应分开。

---

## 一、结论摘要

1. **批量断开时 `Remove` 大面积失败，且与心跳无关。** 50k + 心跳关闭 49,517 条连接，`Remove` 失败 **44,721（90.3%）**；50k **无心跳**关闭 49,750 条，失败 **49,421（99.3%）**。无心跳仍有 99.3% 失败，证明这不是心跳写容量导致的，而是**关闭路径同步清理风暴**本身的问题。
2. **Redis 残留 99,894 个 `presence:*` 键，`TTL=-1`。** 键本身没有 TTL；`presence:{uid}` 是 ZSET（member=deviceId，score=过期时刻），`presence:{uid}:meta` 是 HASH（deviceId → replica:socketId）。member score 过期后在线过滤会忽略，但键和 meta 不会自动消失。
3. **定向设备路由可能读到陈旧 meta。** `FilterOnline`/`ReplicaOf` 看 ZSET score；`GetDevices` 会惰性清理过期 member；但 `ReplicaForDevice` 直接 `HGET presence:{uid}:meta deviceID`，**不校验 score**。如果 `Remove` 失败/过期，它仍可能返回旧 replica，把定向下行路由到已死网关，再靠 fallback 兜底。
4. **测试里 99,894 的规模被唯一 deviceId 放大，但缺陷本身真实。** 本轮每条连接用唯一 deviceId，导致同一 userId 的 ZSET/HASH 积累大量 member；生产 deviceId 稳定，member 数会小很多，但“Remove 失败 + 键无 TTL + meta 不校验 score”仍然是真实风险。
5. **修复方向：关闭异步/批量 + 键 TTL + `ReplicaForDevice` 判活 + 可观测。** 关闭时不要把 50k 个 `Remove` 同步塞进 3 s 上下文和 180 Redis 池；`Remove` 与 `NotifyDisconnect` 应拆开上下文/异步化；`ReplicaForDevice` 用 `ZSCORE` 或 pipeline 校验；补 `presence_remove_total{result}` 等指标。

---

## 二、现象与证据

### 2.1 批量关闭失败率

| 跑法 | 关闭连接数 | `Remove` 失败 | 失败率 | Redis 残留 | 备注 |
|---|---:|---:|---:|---|---|
| 50k + 心跳（多级 50k 级） | 49,517 | **44,721** | **90.3%** | 99,894 个 `presence:*` 键，`TTL=-1` | 关闭瞬间 50k 并发 |
| 50k 无心跳（单级） | 49,750 | **49,421** | **99.3%** | 同上（同一批合成用户） | 无心跳仍有 99.3%，独立于心跳 |

> 99,894 是清理前计数；测试结束后已删除 `presence:9*` 合成用户键。原始证据保留在 `data/gateway_multilevel.log.gz`。  
> 50k 单级带心跳的 `Remove` 失败 48,500（见 Presence 文档 §2.2）；不同跑法关闭时机/连接数不同，但失败率都在 90% 以上。

### 2.2 键结构与 TTL

| 键 | 类型 | 内容 | TTL |
|---|---|---|---|
| `presence:{userId}` | ZSET | member=deviceId，score=过期时刻（ms） | **无（-1）**；依赖 member score 过期 + 读时清理 |
| `presence:{userId}:meta` | HASH | field=deviceId，value=`{replica}:{socketId}` | **无（-1）**；`Remove` 成功才 HDEL，否则残留 |

- 键本身没有 TTL，所以即使所有 member 都已过期，键仍占内存，直到被某次读/清理删除；
- `Remove` 的 `TxPipeline` 是 `MULTI / ZREM presence / HDEL meta / EXEC`；失败时两步都没执行；
- 生产 deviceId 稳定意味着每个用户的 member 数量有限（设备数），但**每个 key/meta 的残留和 stale 路由仍然存在**。

### 2.3 读侧行为差异

| 读路径 | 是否看 ZSET score | 过期/残留时的行为 |
|---|---|---|
| `FilterOnline` | 是（`ZRangeByScore(Min=now)`） | 过期 member 不会被选中 → 在线过滤正确 |
| `ReplicaOf` | 是 | 同上，不返回过期设备 |
| `GetDevices` | 是 + 惰性删除过期 member | 读取前清理 score < now 的 member |
| `ReplicaForDevice` | **否**：直接 `HGet presence:{uid}:meta deviceID` | 可能返回旧 replica（死网关），即使 score 已过期 |

> 也就是说：**在线列表看起来会自愈，但定向设备路由不会**；这解释了为什么问题不容易被 `FilterOnline` 测试发现，却会影响定向下行命中率/fallback。

---

## 三、代码路径与为什么会失败

### 3.1 关闭路径

`gateway/internal/hub/conn.go` 的 `close()`（26-12-06 基线）：

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
if err := c.hub.presence.Remove(ctx, ...); err != nil {
    log.Warn(...)
}
if err := c.hub.upstream.NotifyDisconnect(ctx, ...); err != nil {
    log.Warn(...)
}
```

关键点：

1. `Remove` 在**每个连接自己的读循环 goroutine**里同步执行，不是后台队列；
2. `Remove` 和 `NotifyDisconnect` **共用同一个 3 s 上下文**：`Remove` 慢/失败后，`NotifyDisconnect` 可能已经没有时间；
3. 50k 连接同时关闭时，`Remove` + gRPC 通知同时涌入，Redis 写命令和 gRPC 上行都承压；
4. 26-12-06 时 go-redis 默认 `PoolSize=10×GOMAXPROCS=180`、无自定义 timeout；`Remove` 失败后仅 Warn，没有重试/补偿/队列；
5. 无心跳轮 `Remove` 仍 99.3% 失败，说明**关闭风暴本身**就足以打满池/超时，不需要心跳参与。

### 3.2 失败后的状态

- `Remove` 失败 → `presence:{uid}` 的 member 和 `:meta` 都保留；
- member score 会在 TTL（约 60 s）后过期；
- 之后：
  - `FilterOnline`/`ReplicaOf` 不再返回该设备；
  - `ReplicaForDevice` 仍可能返回 `meta` 里的旧 replica；
  - 键/node 本身仍在 Redis，`TTL=-1`，不会自动删除；
- 如果旧网关已下线/连接已关闭，定向下行会打到旧 replica，再触发 fallback；如果 fallback 正常，用户可能只感知延迟；如果 fallback 也失败，则可能丢消息/报错（本轮消息压测中 fallback=0，未直接覆盖该组合）。

```mermaid
sequenceDiagram
  autonumber
  participant G as gateway(50k conns)
  participant H as Conn.close()
  participant R as Redis(pool 180)
  participant B as biz presence

  G->>H: 批量关闭 49,517 条
  H->>R: 50k 个同步 Remove(TxPipeline, 3s ctx)
  R-->>H: 约 90% 失败(deadline/dial)
  H->>H: Warn，不做补偿
  Note over R: presence:* 键保留，TTL=-1；meta 残留
  B->>R: FilterOnline / ReplicaOf 看 score → 过滤过期
  B->>R: ReplicaForDevice 直接 HGET meta → 可能返回旧 replica
  B->>G: 定向下行打到旧网关 → fallback
```

---

## 四、影响

1. **定向下行命中率下降 / fallback 升高**：`ReplicaForDevice` 读到 stale meta，可能把消息发到已死网关，靠 fallback 兜底；本轮消息压测没有在“批量断开后立即定向下行”的窗口验证，属于潜在风险；
2. **Redis 键/内存泄漏**：键无 TTL，批量关闭后残留 99,894 个（测试唯一 deviceId 放大了数量）；生产稳定 deviceId 下规模小，但长期频繁断线/重连仍会积累过期 member/meta；
3. **关闭耗时/资源**：50k 同步 `Remove` 在连接关闭 goroutine 中执行，拖慢关闭、占用 Redis pool，并挤压 `NotifyDisconnect` 的 3 s 预算；
4. **观测困难**：26-12-06 时 gateway 没有 `presence_remove_total{result}` 等指标，失败只能翻日志计数；
5. **容量结论关联**：这是“连接关闭”的缺陷，不是“连接维持容量”的瓶颈；安全连接数 30k 的结论来自心跳续约失败，不来自本问题。

---

## 五、修复方案

> 以下与 [`Presence写路径容量分析.md`](./Presence写路径容量分析.md) §6 一致，但按“批量关闭”单独列出验收点。

| # | 改动 | 目的 | 注意 |
|---|---|---|---|
| 1 | **`Remove` 异步化/批量**：关闭时写入有界队列，后台 worker 批量 `ZREM`/`HDEL` | 不在连接关闭 goroutine 同步打 Redis；50k 关闭不形成 50k 并发命令 | 队列满时要有降级策略（丢弃 + TTL 兜底），并监控丢弃数；不能阻塞 close |
| 2 | **`Remove` 与 `NotifyDisconnect` 分开上下文** | 不再共用一个 3 s 上下文；互不挤占 | gRPC 通知也要异步/批量，否则只是把压力转移 |
| 3 | **给 presence 键加 TTL**：例如 120 s（2×心跳 TTL），写入/续约时 `EXPIRE` | Remove 失败时键/ meta 自动过期，不再 `TTL=-1` | TTL 必须 > 心跳间隔；多设备共享一个键时，任一设备续期会延长整键，但 member score 仍过滤过期设备 |
| 4 | **`ReplicaForDevice` 校验 score**：`ZSCORE` 判活，或在同一 pipeline 里读 ZSET+meta | 不再路由到死网关 | 多一次 Redis 操作；可与 HGet 放同一 pipeline；读路径延迟需 A/B |
| 5 | **补指标**：`presence_remove_total{result}`、`presence_register_total{result}`、`presence_refresh_total{result}`、队列深度/丢弃数、Redis pool wait | 关闭失败可观测、可告警 | 26-12-06 时 gateway 无这些指标 |
| 6 | **按批/按用户清理**：关闭风暴可按用户/设备分片，避免同一 userId 的 ZSET/HASH 竞争 | 降低单键热点 | 批量大小需实测，避免大 pipeline 阻塞 Redis |

### 5.1 修复顺序建议

1. **先拆上下文 + 异步/批量 Remove**（消除关闭风暴对 pool 的同步冲击）；
2. **同时给 presence 键加 TTL**（兜底 Remove 失败）；
3. **修 `ReplicaForDevice` 判活**（消除陈旧路由）；
4. **补指标 + 清理任务**（验证收敛、可运维）。

---

## 六、验收与实验设计

| 场景 | 操作 | 观测 | 验收 |
|---|---|---|---|
| 50k 批量关闭（带心跳） | 50k 连接 hold 60 s 后同时关闭 | `Remove` 失败率、关闭耗时、队列丢弃、残留键数 | `Remove` 失败率 <1%；关闭不长时间阻塞；无 `TTL=-1` 残留或 TTL 到期后归零 |
| 50k 批量关闭（无心跳） | 同上，关闭应用心跳 | 同上 | 证明修复对独立关闭风暴有效，不依赖心跳 |
| 陈旧路由 | 关闭设备后立即（score 过期前/后）调用 `ReplicaForDevice` | 返回空/有效 replica；定向下行 fallback | 不再返回已关闭设备；direct/fallback 不因关闭异常升高 |
| TTL 行为 | 模拟 Remove 失败，等待 2×TTL | `presence:*` 键数量/内存 | 键自动消失；在线过滤不受影响 |
| 重连风暴 | 50k 断开后分批重连 | Redis pool、关闭队列、错误率 | 不丢连接、不雪崩；容量结论另测 |

**正确性校验**：

- 设备关闭后：`FilterOnline`/`ReplicaOf`/`GetDevices`/`ReplicaForDevice` 对已关闭设备均不应返回在线/有效路由；
- 多设备同用户：一个设备断开不能影响其他设备在线；
- Remove 失败时用户最终仍应离线（靠 score/TTL），不能永久在线。

---

## 七、边界与未覆盖

1. 本轮连接扫描使用**每条连接唯一 deviceId**，99,894 个键的规模被放大；生产 deviceId 稳定，残留数量会小很多，但键无 TTL、meta stale 的缺陷不变；
2. 本轮消息压测未在“批量关闭后立即定向投递”的窗口做专门测试；stale 路由导致 fallback/丢消息的概率没有量化；
3. 未覆盖多 gateway 副本、多 biz 副本、真实网络断线、移动端重连风暴；
4. 异步 Remove 的队列容量/丢弃策略需要产品与运维确认；不能在队列满时静默丢数据，至少要有 TTL 兜底与监控；
5. 本文是 26-12-06 基线分析；后续代码变更需重新核对行号/实现。

---

## 八、证据文件

| 文件 | 内容 |
|---|---|
| `data/gateway_multilevel.log.gz` | 多级连接扫描网关日志（presence 失败原始计数） |
| `data/s8_conns_multilevel_gateway.json` | 50k 多级扫描 summary（关闭、残留） |
| `data/s8_conns50k_ip_gateway.json` / `data/s8_conns50k_nohb_gateway.json` | 50k 带/无心跳关闭失败对照 |
| `Presence写路径容量分析.md` §2.5、§3.5、§3.6、§6 | 键结构、关闭路径、读侧差异、修复方案 |
| `最大并发容量压测报告.md` §3.4、§6 | 批量断开汇总与清理记录 |
