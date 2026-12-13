# 16 · 鉴权与身份：多副本下的 JWT、密钥与限流

> 结论：**身份体系本身已经是“集中签发、分散验签”的分布式友好形态，但三个细节还带着单机假设：**
> ① 会话 token 用 HS256 共享密钥，网关与 biz 必须拿到同一份 secret；② 网关只在握手验一次 token，长连接可以永久存活；③ 每个受保护请求都查一次 `users` 表。
> 改造方向：**统一非对称签名 + JWKS → 短 access token + 可撤销 → 用户状态短缓存 → 全局限流。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 主登录态：HS256 JWT + HttpOnly cookie + CSRF 双提交 | `biz/internal/api/cookies.go`、`middleware_auth.go`、`README.md` §5 |
| refresh token 幂等接口，豁免 CSRF | `biz/internal/api/auth_routes.go:331-350` |
| gateway 握手时 `auth.Verify`，强制 HMAC（HS256 家族） | `gateway/internal/auth/jwt.go:20-44`、`gateway/internal/ws/server.go:90` |
| 网关只在握手验一次；连接生命周期内无二次鉴权、无 token 过期回收 | `gateway/internal/ws/server.go:77-100`、`hub/conn.go:157-180` |
| 受保护请求每个都查一次活跃用户 | `biz/internal/api/middleware_auth.go:88`、`service/auth.go:133-146` |
| 登录/注册限流是进程内 `ipLimiter` | `biz/internal/api/middleware.go:127-204` |
| bcrypt cost 12（登录、注册、管理员 seed） | `service/auth.go:91` |
| OAuth IdP：RS256 agent token，JWKS 公钥验签 | `internal/oauth/keys.go:43-92`、`api/oauth_mount.go:21` |
| OAuth 私钥每进程从磁盘装载；`OAUTH_ACTIVE_KID` / `OAUTH_RETIRED_KIDS` | `internal/config/config.go`、`cmd/biz/main.go:97-135` |
| OAuth 清理循环每副本跑（code 5min / RT 1h） | `internal/oauth/storage.go:169-208` |
| agent 侧 JWKS 缓存 `PyJWKClient(cache_keys=True)` | `agent-core/auth.py:69` |
| 管理员独立登录态 + `requireAdmin` | `README.md` §5、`api/admin_routes.go` |
| 登录签发 token 默认 7d；`/auth/refresh` 先验签，仅过期时退化为不验签解析 payload 并**续签 1h** | `docker/docker-compose.prod.yml:82`、`api/auth_routes.go:331-389` |
| OAuth agent refresh token 是独立体系（30d），与会话 refresh 不是一回事 | `docker/docker-compose.prod.yml:86`、`internal/oauth/storage.go` |
| 注册已不校验/消费邀请码（2026-12 移除，字段仅兼容旧客户端） | `biz/internal/api/auth_routes.go:47,139` |

### 1.1 三条验签路径

```mermaid
flowchart TD
    U["用户登录"] --> B["biz 签发 HS256 会话 JWT<br/>HttpOnly cookie"]
    B --> R["REST /api /user /group /call"]
    R --> M["biz 中间件验 HS256<br/>+ 查 users 表"]
    B --> W["WS /ws"]
    W --> G["gateway 握手验 HS256<br/>之后不再验"]
    U --> O["POST /oauth/agent-token"]
    O --> AT["biz 签 RS256 agent token"]
    AT --> A["rag/game 用 JWKS 验签"]
```

---

## 2. 多副本后的四个问题

| # | 问题 | 后果 |
|---|---|---|
| AU1 | HS256 共享 secret | 多集群/多地域分发与轮换困难；任一服务泄露即全站可伪造 |
| AU2 | 网关只握手验一次 | token 过期/被撤销后，长连接仍可发消息；无强制重连 |
| AU3 | 每请求查 `users` | 高频接口把鉴权变成 DB QPS；多副本后放大 |
| AU4 | 进程内登录限流 | 阈值 = 配置 × 副本数；爆破防护失效 |
| AU5 | OAuth 清理/seed 每副本跑 | 重复删除/并发 seed；bcrypt 同时打满 CPU |
| AU6 | 私钥每进程磁盘装载 | 轮换要重启所有副本；KID 不一致导致验签失败 |

> 关键理解：**AU1/AU2 是安全与正确性问题，AU3/AU4 是性能问题，AU5/AU6 是运维问题。** 多副本不会让它们变好，只会放大。

---

## 3. 目标架构

```mermaid
flowchart TD
    U["用户"] -->|"登录 / refresh"| B["biz IdP<br/>签发 ES256/RS256"]
    B --> KS[("KMS / Secret Manager<br/>私钥")]
    B --> JWKS["GET /.well-known/jwks.json<br/>active + retired kids"]
    U -->|"REST"| M["biz 中间件<br/>JWKS 验签"]
    U -->|"WS"| G["gateway 握手验签<br/>+ 连接期周期校验"]
    U -->|"agent token"| A["rag/game<br/>JWKS 验签（缓存）"]
    M --> UC[("Redis<br/>user:active:{id}<br/>TTL 60s")]
    G --> RV[("Redis<br/>jwt:deny:{jti}<br/>user:token_version")]
    M --> RV
    M --> DB[("PG users / refresh tokens")]
```

### 3.1 签名算法：HS256 → 非对称

| 方案 | 验签成本 | 密钥分发 | 轮换 | 令牌大小 | 结论 |
|---|---|---|---|---|---|
| HS256（现状） | 最低 | 共享 secret，N 个服务都要有 | 需同时更新所有服务 | 小 | 单集群可接受 |
| **RS256** | 握手/请求一次，可忽略 | 公钥公开，私钥只在 IdP | KID 轮换，旧公钥保留 | 中 | **推荐统一** |
| ES256 | 更低 | 同 RS256 | 同 RS256 | 小 | 推荐（若客户端/SDK 支持） |
| 不透明 token + introspection | 每次查 | 集中 | 简单 | 小 | 延迟高，不适合高频 REST |

**推荐**：会话 token 也改 ES256/RS256，biz 签发，gateway/biz/agent 统一用 JWKS 验签。理由：
- 网关只需在握手验一次，非对称的 CPU 成本可忽略。
- 消除共享 secret 的分发与轮换问题。
- 与现有 agent token 的 JWKS 体系统一，只维护一套密钥生命周期。

迁移：
1. 新旧并存：`kid` 标识算法；验签方按 `kid` 选公钥或 HMAC secret。
2. 新登录签发非对称 token；旧 token 在过期前继续可用。
3. 全部过期后移除 HS256 分支与共享 secret。

### 3.2 短 token + 可撤销

| 项 | 现状 | 目标 |
|---|---|---|
| access token TTL | 登录 7d；`/auth/refresh` 续签 1h | 15–60min |
| 会话 refresh | 无独立 RT：先验签；仅过期时退化为不验签解析 payload + 续签 1h，可无限续 | 独立 refresh token + 轮换 + 家族撤销 |
| OAuth agent RT | 30d（独立体系） | 保持；与会话 RT 分开治理 |
| WS 连接寿命 | 无上限 | 24h 或 token 到期，先发 `auth.expired` 再 4001 关闭 |
| 撤销 | 只能靠用户被禁用/删除 | Redis denylist `jwt:deny:{jti}` + `user:token_version` |
| 登出 | 清 cookie | 同时写 denylist（access 剩余 TTL） |
| 禁用用户 | 下次请求查 DB 发现 | 递增 `user:token_version`，所有 token 立即失效 |

网关周期校验：
- 每 5min（或每次心跳聚合）检查 `user:token_version` 是否与连接建立时一致；不一致则关闭连接。
- 不在每条消息上查 Redis；用本地缓存的版本 + 周期刷新。
- token 过期时间由 gateway 在建立连接时记录；到期前 60s 发 `auth.expiring`，客户端 refresh 后重连。
- Redis 不可用时：token 过期仍按本地 `exp` 关闭；撤销检查 **fail-open**（保持连接）并告警，避免 Redis 抖动引发全量断连。安全与可用性在这里要显式取舍，不能默认 fail-closed。

### 3.3 用户状态缓存

当前每个受保护请求 `FindActiveUser`（`middleware_auth.go:88`）。

目标：

```
key = user:active:{id}
value = {status, tokenVersion, updatedAt}
TTL = 60s
```

- 命中：直接放行；未命中：查 PG 回填。
- 用户被禁用/改密/登出全部设备：写 `user:token_version++` 并删缓存。
- 缓存不可用时回源 DB（fail-open 到 DB，不是放行）。
- 指标：`auth_cache_hit_ratio`；低于 80% 时调 TTL。

> 不要缓存整个用户对象（资料变更频繁）；只缓存鉴权必需的 `status + tokenVersion`。

### 3.4 全局限流与 bcrypt

| 控制 | 位置 | 说明 |
|---|---|---|
| IP 登录/注册限流 | Redis 固定窗口 | 阈值全局，不随副本数放大 |
| 账号级失败计数 | Redis | 连续失败锁定/退避 |
| bcrypt 并发 | 进程内信号量 | 限制同时进行的 hash 数，防 CPU 打满 |
| bcrypt cost | 12 | 保持；若登录 QPS 高再评估 10–11 |
| 管理员登录 | 独立限流 + 可选 MFA | 更严格 |

bcrypt 是 CPU 密集操作；多副本不会降低单次成本，只会把 CPU 打满。**登录 QPS 的容量规划要按“bcrypt 并发 × 单次耗时”算，不要按 CPU 核数拍脑袋。**

### 3.5 密钥生命周期

| 项 | 做法 |
|---|---|
| 私钥存放 | KMS/Secret Manager；不落镜像、不落 `.env` |
| 多副本分发 | 启动时从 Secret 挂载/拉取；同一 KID |
| 轮换 | 新增 KID → 双签发/双验签 → 旧 KID 进 retired → 旧 token 过期后移除 |
| JWKS 缓存 | 验签方缓存 5–15min；支持 `kid` 未命中时强制刷新 |
| 应急 | 泄露时立即 retire 旧 KID + 提升 `token_version`，全量失效 |
| 时钟 | 所有节点 NTP；JWT `nbf/exp` 留 60s skew |

OAuth 清理/seed：
- 改为独立 Job 或 leader 租约；不要每个副本跑。
- `SeedAdminAccount` 的 bcrypt 在启动路径，多副本同时启动会打满 CPU；移到迁移 Job。
- 清理循环幂等，但重复执行浪费连接；单实例执行即可。

### 3.6 跨服务身份

| 场景 | 现状 | 目标 |
|---|---|---|
| biz → agent | RS256 agent token + JWKS | 保持；增加 audience/scope 校验 |
| agent → biz 计费 | 共享 `BILLING_INTERNAL_TOKEN` | mTLS 或短期服务 token；限制来源 |
| gateway → biz | `GATEWAY_INTERNAL_TOKEN` | 短期服务凭据 + 网络策略；不要长期共享 |
| 管理员 | 独立登录态 | 独立 audience + 角色 claim + MFA |
| 多租户 | `(issuer, subject)` | 保持；token 里带 tenant/issuer |

> 注：仓库存在未合并的 `agent` 分支，已实现「服务委托（OBO）」变体——worker 以服务身份 + `actAs` 声明代用户调 biz，替代转发用户 token。本文以 `main` 现状为准；该分支合并后本节需要同步改写。

---

## 4. 登录与验签全流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant B as biz IdP
    participant R as Redis
    participant G as gateway
    participant A as agent
    U->>B: 用户名/密码
    B->>B: bcrypt 校验（信号量限流）
    B->>R: 登录限流 / 失败计数
    B->>B: 签发 access(15min) + refresh(30d)
    B-->>U: HttpOnly cookie + CSRF token
    U->>B: REST 请求
    B->>B: JWKS 验签
    B->>R: user:active:{id} 缓存
    R-->>B: 命中/回源
    B-->>U: 200
    U->>G: WS 握手 + token
    G->>G: JWKS 验签 + 记录 exp/tokenVersion
    G-->>U: 101
    U->>A: /agent/ Bearer agent token
    A->>A: JWKS 验签（缓存）
    A-->>U: 200/SSE
```

异常分支：
- 验签失败 → 401，不透露原因。
- token 过期 → 401 `token_expired`，客户端 refresh 后重试。
- refresh 失败/家族撤销 → 401 `reauth_required`，跳登录。
- 用户禁用 → 403/401，`token_version` 不匹配。
- JWKS 拉取失败 → 用缓存公钥；无缓存则 503（fail-closed），不要跳过验签。
- 网关连接期 token 过期 → `auth.expired` + 4001，客户端 refresh 重连。

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 登录限流改 Redis 全局 | 06 | 阈值不随副本数放大 |
| 2 | 用户状态短缓存 | 06 | 鉴权 DB QPS 下降 ≥ 80% |
| 3 | access token 缩短 + 撤销 | 1/2 | 登出/禁用 5s 内生效 |
| 4 | 网关连接期周期校验 | 3 | 过期/撤销连接 5min 内关闭 |
| 5 | 非对称签名 + JWKS 统一 | 3/4 | 新旧 token 并存；轮换无中断 |
| 6 | 密钥/seed/清理移出启动路径 | 无 | 多副本启动无 bcrypt 峰值 |

### 5.1 验收口径

- 安全：HS256 secret 移除后，伪造 token 全部 401；旧 token 到期后自然淘汰。
- 撤销：登出/禁用后，REST 5s 内 401；WS 5min 内断开。
- 性能：鉴权缓存命中率 ≥ 90%；登录 p99 不因多副本退化。
- 轮换：新增 KID 后，旧 token 仍可验；旧 KID retire 后，新 token 正常。
- 限流：N 副本下登录失败阈值与单副本一致。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| 网关 HMAC 验签 | `gateway/internal/auth/jwt.go:20-44`、`ws/server.go:90` |
| 网关只在握手验一次 | `gateway/internal/ws/server.go:77-100`、`hub/conn.go:157-180` |
| 每请求查活跃用户 | `biz/internal/api/middleware_auth.go:88`、`service/auth.go:133-146` |
| 进程内登录限流 | `biz/internal/api/middleware.go:127-204` |
| bcrypt cost 12 | `service/auth.go:91` |
| OAuth RS256 + JWKS | `internal/oauth/keys.go:43-92`、`api/oauth_mount.go:21` |
| 清理循环每副本 | `internal/oauth/storage.go:169-208` |
| agent JWKS 缓存 | `agent-core/auth.py:69` |
| token TTL 配置 | `docker/docker-compose.prod.yml:82-87` |
| 管理员独立登录态 | `README.md` §5、`api/admin_routes.go` |
| 邀请码已移除 | `biz/internal/api/auth_routes.go:47,139` |

> 未验证项：ES256 在 Web/iOS/网关各端的库支持与 token 大小影响需做兼容性验证；本文给的是算法选型与迁移路径，不假设所有客户端已支持。
