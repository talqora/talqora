# 03 · 业务层：biz 无状态多副本与发布

> 结论：**biz 的“数据状态”已经基本外置，但“进程内状态”和“启动期副作用”还带着明显的单机假设。**
> 多副本不是把 `docker compose up --scale biz=3` 就完事：连接池会先撞 PG 上限，进程内限流会变成 N 倍，定时器会重复执行，发布时 gRPC 流会断。
> 本文给出 biz 从“单副本模块化单体”到“可水平复制、可滚动发布”的完整改造。

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 单容器 `our-chat-biz`，HTTP :3007 + gRPC edge :3008 | `docker/docker-compose.prod.yml:57-115` |
| `REPLICA_ID` 默认取主机名；compose 固定为 `biz-1` | `biz/internal/config/config.go:125`、`docker-compose.prod.yml:79` |
| 写池 32 + 读池 16，全预热；单副本占 48 条 PG 连接 | `biz/internal/db/db.go:99-136` |
| PG `max_connections=100`，2 副本 96 条已接近上限 | `docker/docker-compose.prod.yml:19-38`、`db.go:118-120` |
| 业务状态外置：seq/幂等/限流/presence/通话/会议/邮箱都在 Redis | `biz/internal/service/seq.go:50-51`、`presence.go:21`、`call.go:44-45`、`conference.go:70-74`、`mailbox.go:29-39` |
| gRPC edge 每帧 1 条 goroutine，无 worker pool | `biz/internal/realtime/edge.go:136-140` |
| 定向下行：`replicaStreams` 本地 map，按副本轮询流；每副本一把互斥锁 | `biz/internal/realtime/directdownlink.go:15-21,57-70` |
| 进程内缓存：`seqInitialized`、`idemLocal`、`knownConvs`、`convExistsCache`、`ucExistsCache`、`pendingDownlinks` | `seq.go:98,117-134,410-428`、`message.go:75-79`、`downlink.go:69-85` |
| 登录/注册限流是进程内 `ipLimiter`（map + mutex） | `biz/internal/api/middleware.go:127-204` |
| 启动即跑迁移、seq checkpoint、管理员 seed、OAuth 清理 | `biz/cmd/biz/main.go:97-135` |
| 迁移用 embed + golang-migrate，启动时 `m.Up()` | `biz/internal/migrate/migrate.go:24-63` |
| 管理员 seed 用 bcrypt cost 12 | `biz/internal/service/auth.go:91`、`main.go:118` |
| 呼叫 ringing 超时用进程内 `time.Sleep` goroutine | `biz/internal/realtime/callRelay.go:60-90` |
| 断连 grace 12s 同样用进程内定时器，靠 Redis `GraceEpoch` 校验跨副本失效 | `callRelay.go:231-270`、`service/call.go:22` |
| HTTP Server 只设 `ReadHeaderTimeout`，无 `WriteTimeout`/`IdleTimeout` | `biz/cmd/biz/main.go:137-141` |
| 群改名/加人先查两次 `Info`，再逐成员 `EmitToUser` | `biz/internal/service/group.go:73-98,100-148` |
| 优雅关闭顺序：HTTP → gRPC → 终检 checkpoint → Redis | `biz/cmd/biz/main.go:173-184` |
| 已接全链路 Trace：HTTP middleware + WS 帧 traceparent + PG/Redis client span（2026-12-11） | `biz/internal/observability/tracing.go`、`biz/internal/metrics/metrics.go:14` |

### 1.1 单副本下的“隐形单点”

```mermaid
flowchart TD
    subgraph P["biz 进程"]
        H["HTTP 路由"]
        E["gRPC edge"]
        C1["进程内限流器"]
        C2["seq checkpoint loop"]
        C3["OAuth 清理 loop"]
        C4["ringing / grace 定时器"]
        C5["pendingDownlinks / replicaStreams"]
    end
    H --> C1
    E --> C5
    C2 --> PG[("PG")]
    C4 --> RD[("Redis 状态")]
    C5 --> GW["gateway 流"]
```

这些组件在单副本时“工作正常”，多副本后会变成：**限流放大 N 倍、checkpoint 重复 N 份、定时器各跑各的、下行 pending 只留在原副本**。

---

## 2. 多副本化必须解决的七类问题

| # | 问题 | 现状 | 多副本后果 |
|---|---|---|---|
| B1 | PG 连接预算 | 48/副本，上限 100 | 第 3 个副本直接越界；扩容前必须上 PgBouncer（见 07） |
| B2 | 进程内限流 | 每副本独立计数 | 实际阈值 = 配置值 × 副本数；登录爆破防护失效 |
| B3 | 启动期副作用 | 迁移、seed、清理都在 main | 多副本并发迁移/seed；bcrypt 同时打满 CPU |
| B4 | 定时器 | ringing/grace 在进程内 | 处理呼叫的副本一死，超时永不触发，通话卡在 ringing |
| B5 | checkpoint | 每副本各自 `knownConvs` | 重复写、覆盖范围分裂；无全局进度 |
| B6 | 下行 pending | `pendingDownlinks` 本地 5s | 副本死亡后 NACK 无法补投（最终靠 `/sync` 兜底） |
| B7 | 发布 | 停进程即断所有 gRPC 流 | 网关流重建期间上行快速失败，客户端重试 |

> 关键理解：**B1 是硬阻塞，必须先解决；B2/B3/B4 是正确性问题，多副本后会“静默变错”；B5/B6/B7 是可用性问题，决定能不能做到无感发布。**

---

## 3. 目标架构：先复制，不拆服务

```mermaid
flowchart TD
    subgraph EDGE["入口"]
        N["nginx / LB"]
        G1["gateway-1"]
        G2["gateway-2"]
    end
    subgraph API["biz-api 副本组（REST）"]
        A1["biz-api-1"]
        A2["biz-api-2"]
    end
    subgraph RT["biz-realtime 副本组（gRPC edge）"]
        R1["biz-rt-1"]
        R2["biz-rt-2"]
    end
    subgraph POOL["连接池"]
        PB["PgBouncer<br/>transaction pooling"]
    end
    subgraph DATA["数据"]
        PG[("PG 主库 + 只读副本")]
        RD[("Redis 关键态")]
    end
    N --> A1
    N --> A2
    G1 --> R1
    G1 --> R2
    G2 --> R1
    G2 --> R2
    A1 --> PB
    A2 --> PB
    R1 --> PB
    R2 --> PB
    PB --> PG
    A1 --> RD
    R1 --> RD
```

### 3.1 为什么“同一镜像、两种角色”，而不是拆微服务

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **A. 同镜像、按角色部署（biz-api / biz-realtime）** | 代码零改动；REST 与长连接故障隔离；可分别扩缩 | 两个 Deployment 共享镜像与配置，需角色开关 | **推荐 P1** |
| B. 完全单 Deployment 多副本 | 最简单 | REST 慢查询与 gRPC 帧共享 CPU/连接池，互相拖累 | 过渡可用，不推荐长期 |
| C. 拆成 user/chat/group/call 微服务 | 独立扩缩、技术异构 | 破坏现有事务（建群 4 表）、跨服务延迟、运维复杂度暴涨 | **暂不做** |
| D. 拆出“消息服务”单独部署 | 写路径独立扩 | 与 biz 共享 PG/Redis，收益有限；先做 04 的组提交更划算 | P3 后再评估 |

角色开关建议：

```
BIZ_ROLE=api        # 只开 HTTP；EDGE_GRPC_ENABLED=false
BIZ_ROLE=realtime   # 开 HTTP(health/metrics) + gRPC edge
BIZ_ROLE=all        # 兼容现状
```

> 不要为了“分布式”而拆微服务。当前 biz 是模块化单体，模块边界（api/service/repo）已经清晰；先水平复制拿到容量与可用性，等某模块的扩缩特征真的不同（如 AI 回调、管理后台）再拆。
>
> **P1 的边界**：`biz-api` 可以多副本；`biz-realtime` 先保持 **1 个 owner**。原因是消息写路径的“同会话顺序”尚未按会话归属（见 04）。在归属路由完成前扩多个写副本，会把 seq 乱序窗口从毫秒放大到跨进程。
>
> **副本标识**：多副本必须为每个副本注入唯一的 `REPLICA_ID`（K8s 用 Pod 名，如 `biz-api-7d9f-abc`）。compose 里固定的 `biz-1` 只适用于单副本；否则日志、`server_replica_info`、排障都分不清副本。gateway 同理（`GATEWAY_REPLICA_ID` 默认 `gw-<hostname>`，K8s 下天然唯一）。

### 3.2 服务发现

| 消费方 | 需要发现什么 | 方案 |
|---|---|---|
| nginx → biz-api | 一组 HTTP 地址 | 静态 upstream 列表 / K8s Service / DNS |
| gateway → biz-realtime | 一组 gRPC edge 地址 | `EDGE_GRPC_ADDR` 逗号列表（已支持，`multi.go`）/ DNS SRV / Redis registry |
| biz → gateway | 已在 presence/registry 中 | 见 02 |

P1 阶段建议：
- 非 K8s：用配置文件 + 部署脚本渲染 `EDGE_GRPC_ADDR=biz-rt-1:3008,biz-rt-2:3008,...`；nginx upstream 同理。
- K8s：用 headless Service + DNS SRV，或直接 Service ClusterIP（gRPC 长连接会固定到一个 pod，需要客户端侧负载均衡；`MultiGrpc` 的哈希分片正好需要“知道所有后端”，所以用 headless + 地址列表更合适）。

### 3.3 启动期副作用收敛

| 副作用 | 现状 | 目标 |
|---|---|---|
| Schema 迁移 | 每个副本启动都 `m.Up()` | 独立 `migrate` Job/Pod，成功后才滚动应用；应用启动只校验版本 |
| 管理员 seed | 每个副本 bcrypt cost 12 | 迁移 Job 或一次性脚本；应用启动只读 |
| OAuth 默认 client seed | 每个副本 upsert | 同上；或幂等 UPSERT + 唯一约束 |
| OAuth 清理 loop | 每个副本每 5min/1h | 单实例 Job / leader 选举；或按 replica 分片时间窗 |
| seq checkpoint | 每个副本 60s | leader 或按会话哈希分片（见 3.4） |

> golang-migrate 的 postgres 驱动会拿 advisory lock，多个副本并发迁移通常不会同时执行；但本项目还有“dirty 自动 force 回退一版”的逻辑（`migrate.go:36-42`），并发下可能互相踩。**迁移不要放在应用启动路径**。

### 3.4 分布式定时器与后台任务

当前三类进程内定时器：

| 定时器 | 位置 | 目标 |
|---|---|---|
| ringing 超时（30s） | `callRelay.go:68-87` | Redis ZSET `sched:call_timeout`，score=deadline；单个 scheduler worker 轮询到期项 |
| 断连 grace（12s） | `callRelay.go:251-271` | 同上；处理器校验 `GraceEpoch`，过期事件幂等丢弃 |
| seq checkpoint（60s） | `seq.go:351-386` | leader 租约（`SET sched:checkpoint:leader replica NX EX 90`）或按 `hash(conv)%N` 分片 |

调度器设计（不引入新中间件，先用 Redis）：

```
ZADD sched:jobs {deadline} "{type}:{id}:{version}"
worker: ZRANGEBYSCORE sched:jobs -inf now LIMIT 0 100
        → 逐条执行 handler（幂等：检查 state/version）
        → ZREM
```

- 多副本时只有一个 worker 抢到 `SET NX` 租约；租约过期自动接管。
- handler 必须幂等：例如 ringing 超时只处理 `state=ringing && version=N` 的会话。
- 事件量小（通话/会议），Redis ZSET 足够；AI 长任务用 Pulsar 延迟消息（见 11）。

### 3.5 全局限流

把登录/注册的 `ipLimiter` 改为 Redis 固定窗口或令牌桶：

```
key = rl:login:{ip}
INCR + EXPIRE（Lua 原子）
阈值 = 配置值（全局，不再乘副本数）
```

- 失败 fail-open 还是 fail-closed？登录接口建议 **fail-open 但记录指标**，避免 Redis 故障导致全站无法登录；管理端接口可 fail-closed。
- 用户级/接口级限流复用同一套 Lua；与消息限流分开 key 前缀，避免互相影响。

### 3.6 发布：滚动 + 摘流 + 流重建

```mermaid
sequenceDiagram
    participant O as 编排/LB
    participant B as biz-rt 旧副本
    participant G as gateway
    participant B2 as biz-rt 新副本
    O->>B: SIGTERM
    B->>B: readiness=503
    O->>B: 从 Service/upstream 摘除
    G->>B: 现有 gRPC 流仍可用（不立即断）
    B->>B: 停收新 HTTP；等待在途请求
    B->>G: 关闭 gRPC 流（或等 GracefulStop）
    G->>B2: 重连并重新分片
    B->>B: FinalCheckpoint
    B->>O: 退出
```

要点：
- **先 readiness 503，再等 5–10s**，让 LB/网关感知；不要立刻 `GracefulStop`。
- gateway 的 `MultiGrpc` 已支持健康降级；流断后会自动重连到其它副本（`grpc.go:230-244`）。
- 在途上行帧会收到“上行流中断”，客户端按 `clientMsgId` 重发；幂等保证不重复落库。
- HTTP 长请求（上传、导出）需要 `WriteTimeout` 与排空预算；当前只设了 `ReadHeaderTimeout`，建议加 `ReadTimeout=30s`、`WriteTimeout=60s`、`IdleTimeout=120s`。

### 3.7 进程内缓存的多副本语义

| 缓存 | 多副本是否安全 | 说明 |
|---|---|---|
| `seqInitialized` | 安全 | 只是“键已装载”提示；Redis 是权威；清空只回慢路径 |
| `idemLocal` | 安全 | 本地快速去重；Redis `SETNX` 是跨副本权威 |
| `knownConvs` | 安全但重复 | 只影响 checkpoint 覆盖；建议分片 |
| `convExistsCache` / `ucExistsCache` | 安全 | 依赖“无删除路径”；若未来支持删会话，需要失效机制 |
| `pendingDownlinks` | **不安全** | 副本死亡即丢；只能靠 `/sync` 兜底；不要把它当可靠队列 |
| `replicaStreams` | 安全 | 每个副本各自持有到 gateway 的流；流断了会重建 |
| `ipLimiter` | **语义错误** | 进程内计数，多副本放大 N 倍；必须换 Redis |

---

## 4. 容量与资源

| 指标 | 当前 | 目标 |
|---|---|---|
| 单副本 PG 连接 | 48（32 写 + 16 读） | 经 PgBouncer 后每副本 8–16 条到代理 |
| 单副本吞吐 | 2800 msg/s（瓶颈在 PG 往返） | 组提交后 1.2–2 万 msg/s（见 04） |
| 副本数 | 1 | API 2–4；realtime 按网关数与消息量 2–10 |
| CPU | 1.89/18 核 @2800 msg/s | 按 0.675 核/1000 msg/s 估算，留 30% 余量 |
| 发布中断 | 有 | 0（滚动 + 摘流） |

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 引入 PgBouncer，应用连代理 | 07 | 3 副本 × 48 不再撞 100 |
| 2 | 迁移/seed/清理移出启动路径 | 无 | 多副本同时启动无冲突 |
| 3 | 登录限流改 Redis 全局 | 06 | 阈值不随副本数放大 |
| 4 | 定时器改 Redis 调度器 | 06 | 杀处理副本，ringing 仍按时收场 |
| 5 | 角色开关 + 部署 biz-api / biz-rt | 1/2 | 两角色独立扩缩 |
| 6 | readiness + 滚动发布 | 5 | 发布期间消息 0 丢失、WS 不断 |
| 7 | HTTP 超时、请求 ID、结构化日志 | 无 | 慢请求可定位 |

### 5.1 验收口径

- 双副本吞吐 ≥ 1.8× 单副本（线性度 ≥ 0.9）。
- 杀任一 biz 副本：在途消息由客户端重发后全部落库（重号 = 0、重复 = 0）。
- 滚动发布：`message.ack` 错误率 < 0.1%，无 5xx 尖峰。
- 定时器：ringing 超时误差 ≤ 2s；副本故障后由新 owner 接管。
- 限流：N 副本下登录失败次数阈值与单副本一致。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| 单容器与端口 | `docker/docker-compose.prod.yml:57-115` |
| 写池 32 / 读池 16 / 全预热 | `biz/internal/db/db.go:99-136` |
| PG 连接预算注释 | `biz/internal/db/db.go:118-120` |
| 每帧一 goroutine | `biz/internal/realtime/edge.go:136-140` |
| 定向下行本地流表与锁 | `biz/internal/realtime/directdownlink.go:15-21,57-70` |
| 进程内缓存 | `biz/internal/service/seq.go:98,117-134,410-428`、`message.go:75-79`、`downlink.go:69-85` |
| 进程内 IP 限流 | `biz/internal/api/middleware.go:127-204` |
| 启动期迁移/seed/清理 | `biz/cmd/biz/main.go:97-135` |
| 迁移 dirty force | `biz/internal/migrate/migrate.go:36-42` |
| bcrypt cost 12 | `biz/internal/service/auth.go:91` |
| ringing/grace 进程内定时器 | `biz/internal/realtime/callRelay.go:60-90,231-270` |
| HTTP 超时缺失 | `biz/cmd/biz/main.go:137-141` |
| 优雅关闭顺序 | `biz/cmd/biz/main.go:173-184` |
| OTel 初始化 | `biz/internal/observability/tracing.go:30-60` |

> 未验证项：PgBouncer 与 pgx 的 prepared statement 兼容性需按所选模式实测（transaction pooling 下需关闭 statement cache 或启用 PgBouncer 的 prepared statement 支持）；本文只给方案，不假设默认配置可用。
