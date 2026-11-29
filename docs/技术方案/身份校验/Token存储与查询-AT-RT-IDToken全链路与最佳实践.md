# Token 存储与查询:六枚凭证的落点、验证路径与最佳实践

> 本文版本:代码事实基于 2026-11 的 `biz`(Go)、`web`(React)、`mobile-swift`(iOS)、`agent-server`(Python)。
> 本文目标:读完能回答三个问题——① 每枚 token 由谁签发、存在服务端还是客户端、活多久、靠什么失效;② 一次普通请求 / 一次刷新 / 一次 agent 调用,分别打了几次数据库、几次网络;③ 为什么 refresh token 必须落 Postgres、access token 反而不该进 Redis,什么时候才该加缓存。
> 本文定位:本目录五篇专题各自讲一条链路的协议细节,本篇是横向切片,只回答"存储位置与查询路径",并补齐背后的通用原理。
> 与相邻章节的关系:[会话 token](会话token-HS256与HttpOnly-Cookie-主登录态.md) 讲主登录态、[CSRF](CSRF防护-token双提交与SameSite.md) 讲伴随凭证、[Agent token](Agent-token-RS256跨服务令牌与localStorage.md) 讲跨源凭证、[OAuth 一键登录](OAuth一键登录-第三方应用复用会话与联合身份.md) 讲授权入口、[JWKS](OAuth密钥对与JWKS-签发验签链路与完整格式.md) 讲密钥分发。

---

## 1. 一页速览

用一句大白话说清这套体系:

> **系统里同时存在六枚"凭证字符串",但真正需要长期保存的状态只有两处——Postgres 里的 `oauth_refresh_tokens` 行,和客户端手里的那个令牌字符串。其余全部是"当场签名、当场验证、签完就丢"的一次性产物。**

六枚凭证一览(默认值取自代码,部署可用环境变量覆盖):

| 凭证 | 谁签发 | 服务端存哪 | 客户端存哪 | 默认 TTL | 谁验证 | 每个请求查 DB? |
|---|---|---|---|---|---|---|
| **会话 token**(HS256 JWT) | biz `/api/login` | 不存,只有内存里的 `JWTSecret` | Web:HttpOnly cookie `token`;iOS:Keychain | 1h(勾"记住我"7d) | biz 中间件、gateway 握手 | **1 次** `users` 主键查询(仅 biz HTTP) |
| **csrfToken** | biz(登录/续签时) | 不存 | cookie `csrfToken`(JS 可读)+ 请求头 | 与 session 同寿命 | biz 双提交比对 | 0 |
| **OAuth access token**(RS256 JWT) | biz `/oauth/token`、`/oauth/agent-token` | 不存,签完即丢 | 第三方客户端;Web 的 agent token 在 `localStorage['agentServer.token']` | 900s | agent-server(本地 JWKS)、biz 的 `/oauth/userinfo`、`/oauth/introspect` | 0 |
| **OAuth refresh token**(RS256 JWT + DB 登记) | biz `/oauth/token` | **Postgres `oauth_refresh_tokens`(主键 jti)** | 第三方客户端;Web/iOS 首方路径不持有 | 30d | biz `/oauth/token` | 刷新时 4 条 SQL(client 1 + RT 1 + 事务 2) |
| **ID Token**(RS256 JWT) | biz `/oauth/token`(scope 含 openid) | 不存 | 第三方客户端 | 900s | 客户端 / RP | 0 |
| **authorization code**(不透明随机串) | biz `/oauth/authorize` | **Postgres `oauth_codes`** | 浏览器地址栏重定向 | 60s | biz `/oauth/token` | 1 条 UPDATE + 1 条 SELECT |

三条反直觉但正确的结论,后文逐一展开:

1. **access token 本来就不该"存"**:它是自包含的签名断言,存进 Redis 再逐请求回查,等于把无状态改成有状态,只增加延迟和故障域,不增加任何安全性。
2. **refresh token 反而必须"存"**:轮换(rotation)与重用检测(reuse detection)要求"旧 token 是否已被用过"是一个强一致、可持久、可原子比较的状态。存储介质可以是 Postgres,也可以是**按主存储配置**的 Redis(noeviction + AOF + 原子脚本);但绝不能是"允许淘汰、重启即丢"的缓存。
3. **当前唯一被放大的数据库成本不是 AT/RT,而是 biz 中间件里每请求一次的 `FindActiveUser`**(`biz/internal/api/middleware_auth.go:88` → `biz/internal/service/auth.go:133-138`)。

---

## 2. 为什么需要六枚,而不是一枚打通

一枚 JWT 打天下会坏在四个"信任断层"上,每一个断层都逼出一种不同的凭证形态:

| 断层 | 具体冲突 | 逼出的设计 |
|---|---|---|
| **同源 vs 跨源** | cookie 受域名作用域与 `SameSite` 约束,web(:5173)调 agent(:3101)时不可依赖 cookie | 跨源改用 `Authorization: Bearer` + localStorage,于是有了 agent token |
| **同服务 vs 跨服务** | HS256 的 secret 一旦分发给 rag/game,任一服务泄露即可伪造任意用户 | 跨服务升级为 RS256:私钥只在 biz,公钥经 JWKS 公开 |
| **短会话 vs 长会话** | 短 TTL 才能限制被盗窗口,但让用户每 15 分钟重登不可接受 | 引入 refresh token:短 AT + 长 RT,RT 可轮换、可撤销 |
| **身份 vs 授权** | "你是谁"(认证)与"你能干什么"(授权)混在一个字符串里,权限变化就得重签 | 用 `aud`/`scope` 把令牌收窄到具体资源服务,并单独引入授权码承载"用户同意"这一步 |

★ 关键理解点:**"存哪里"不是风格问题,而是威胁模型问题**。同源场景的威胁是 CSRF(别人的页面借你的 cookie),所以放 HttpOnly cookie + SameSite + 双提交;跨源场景的威胁是 XSS(同页脚本读得到),所以只能放 localStorage 并用短 TTL 减害;服务端场景的威胁是伪造与重放,所以 RT 必须落库做原子 CAS。三套设计对应三种攻击面,不能互换。

**一处需要精确化的常见说法**:同目录 [Agent token 篇](Agent-token-RS256跨服务令牌与localStorage.md) 写"跨源 → cookie 带不过去",结论对,但理由常被误述成"跨源就不带 cookie"。按规范:

- Cookie 的作用域是 **域名 + 路径,不含端口**;`SameSite` 判断的是 **site**(scheme + 可注册域名),也不是 origin。所以"跨源"本身不必然导致 cookie 丢失——`localhost:5173` 调 `localhost:3101` 仍是 same-site,浏览器会带 cookie。
- 真正让 cookie 不可依赖的是三件事叠加:① 生产环境 agent 在**另一个域名**,host-only cookie 不会发给别的 host(要共享得显式设 `Domain`,且服务间会共享登录态);② 跨**站**请求下 `SameSite=Strict` 直接不发送,放宽到 `None` 又强制 `Secure`;③ SSE / iframe 场景要求前端能**读出 token 拼进 URL 或请求头**,HttpOnly cookie 根本读不到。

所以选 Bearer + localStorage 的本质不是"cookie 一定带不过去",而是"跨域部署下无法对 cookie 的发送条件做可靠假设,而 bearer 头是确定性的"。

---

## 3. 术语表(后文按此语义使用)

| 术语 | 一句话解释 | 在本项目的位置 |
|---|---|---|
| **JWT** | 三段式字符串 `base64url(头).base64url(载荷).签名`,载荷明文可读、签名防篡改 | 除 authorization code 外全部是 JWT |
| **claims** | JWT 中间那段 JSON 里的字段集合,如 `sub`/`aud`/`exp` | `tokens.go:80-111` |
| **HS256** | HMAC-SHA256 对称签名,签与验共用一把 secret | 会话 token(`service/auth.go:61-76`) |
| **RS256** | RSA 私钥签名、公钥验签的非对称算法 | OAuth AT/RT/ID Token(`oauth/tokens.go`) |
| **JWKS** | JSON Web Key Set,公开分发公钥的 JSON 端点,按 `kid` 选钥匙 | `/.well-known/jwks.json`,`Cache-Control: max-age=600` |
| **`kid`** | Key ID,多把钥匙并存时的选择索引,也是平滑换钥的支点 | 头里 `kid=dev/prod` |
| **`jti`** | JWT ID,令牌唯一编号;RT 靠它在库里定位一行 | `oauth_refresh_tokens.jti` 主键 |
| **`aud`** | audience,令牌的"收件人";不匹配即拒收 | AT 的 `aud` 由 scope 映射;RT 的 `aud` 锁死为 `/oauth/token` |
| **`scope`** | 授权范围,决定令牌能调哪些能力 | `agent-server` / `openid profile email` |
| **rotation** | 每次刷新都作废旧 RT、发新 RT,新旧用 `rotated_to` 串成链 | `storage.go:133-141` |
| **reuse detection** | 检测"已轮换的旧 RT 又被使用",判定为被盗,撤销整个 family | `handlers.go:443-457` |
| **family_id** | 一条轮换链的编号,撤销以家族为单位 | `oauth_refresh_tokens.family_id` |
| **PKCE** | 授权码流的防截获扩展:客户端先发 `code_challenge`,兑换时交 `code_verifier` | 强制 `S256`,`oauth/pkce.go` |
| **opaque token** | 不带自解释信息、必须回查存储才能用的随机串 | authorization code 就是这一类 |
| **HttpOnly / SameSite / Secure** | cookie 的三个安全属性:禁 JS 读 / 限制跨站携带 / 只走 HTTPS | `cookies.go:30-50` |
| **Keychain** | iOS 系统级加密凭据存储,按 service+account 索引,可设解锁后可读 | `mobile-swift/Sources/Core/Keychain/KeychainStore.swift` |

---

## 4. 逐枚解剖:存哪、谁读、怎么用

### 4.1 会话 token:唯一"每请求都验、且验完还要查一次库"的凭证

**签发**。登录成功后,biz 用内部 `JWTSecret` 做 HS256 签名(`biz/internal/service/auth.go:30-45`),载荷只有四个字段:

```
{ "id": 10345, "username": "jay", "iat": 1795910400, "exp": 1795914000 }
```

随后 `SetAuthCookies` 一次写两个 cookie(`cookies.go:31-50`):

```
Set-Cookie: token=<HS256 JWT>; Path=/; Max-Age=3600; HttpOnly; SameSite=Strict; [Secure]
Set-Cookie: csrfToken=<24字节随机hex>; Path=/; Max-Age=3600; SameSite=Strict; [Secure]
```

`Secure` 只在生产打开(`authCfg.IsProduction`);`Max-Age` 在"记住我"时是 604800(7 天),JWT 自身 `exp` 也同步用 `JWT_EXPIRES_IN`(默认 `7d`)。

**它的使用落点有三处**,但都不是"服务端会话存储":

| 位置 | 形态 | 生命周期 | 代码 |
|---|---|---|---|
| 浏览器 | HttpOnly cookie | 随 `Max-Age`,登出即清 | `cookies.go:31-40` |
| iOS | Keychain `kSecClassGenericPassword`,service=`com.ourchat.ios.tokens`,account=`accessToken`/`refreshToken` | 登出时显式删除;Keychain 项可能跨 App 卸载残留(系统行为) | `KeychainStore.swift:31-76` |
| WS 握手 | cookie 优先,回落到 `?token=` query(原生端/CLI 无 cookie) | 单次握手 | `gateway/internal/ws/server.go:71-91` |

> iOS 端特别注意:`AuthService.swift:37-40` 把**同一个**会话 JWT 同时写进 `accessToken` 和 `refreshToken` 两个 Keychain 项,注释写明"服务端为单 JWT 模型(刷新即重签),无独立 refresh token"。也就是说 **首方 Web/iOS 根本没有 RT**,RT 只属于 OAuth 第三方客户端那条链路。

**每请求的查询链路(原子步骤)**:

1. `extractToken`:优先读 `Authorization: Bearer`,没有则读 cookie `token`(`middleware_auth.go:24-35`);
2. 若走 cookie(非 Bearer)且是变更类方法,先做 CSRF 双提交比对,失败直接 403(`:38-52`);
3. `VerifySessionToken`:本地 HMAC 验签 + 校验 `exp`,**无网络、无 DB**(`service/auth.go:61-76`);
4. `FindActiveUser`:按 `id` 查 `users` 表,**这一次是 DB I/O**,走只读池 `db.RO()`(`service/auth.go:133-138`);
5. 查不到 → 401"用户不存在";查库报错 → 500;
6. 查到 → `c.Set("user", profile)`,后续 handler 直接取,不再查(`middleware_auth.go:103-104`);
7. 业务 handler 用 `user.ID` 做后续查询。

**一次真实请求的 SQL 账**:用户 10345 打开会话列表 → `GET /user/userConversations` → 鉴权 1 条 `SELECT ... FROM users WHERE id=10345 AND status <> 'deleted'` + 业务若干条。鉴权这条是主键等值查询、只投影 7 列,是 OLTP 里最便宜的查询形态;但它确实是"每请求一次",而且全站所有受保护路由都逃不掉。

**gateway 侧的差别**:WS 只在**握手时**验一次签名,验完把身份放进连接上下文,后续每条上行帧走内部通道带 `X-User-Id`(或 gRPC `user_id`),不再验 JWT、也不查 `users`(`gateway/internal/ws/server.go:86`;`biz/internal/api/internal_routes.go:35-43`)。所以长连接**不会**放大鉴权 DB 压力,但也意味着"握手后用户被禁用"不会即时断开这条连接。

**失效方式**:
- `exp` 到期(1h 或 7d);
- 登出只清 cookie(`auth_routes.go:404-407`),**已签发的 token 在 exp 前仍然有效**;
- 用户被删:因为每请求都查 `status <> 'deleted'`,软删标记会立刻生效(这是那次查询换来的唯一收益)。注意 `users.status` 的枚举是 `online/offline/busy/away/deleted`(`migrations/0001_initial.up.sql:5`),它是**在线状态**而不是账号状态:系统目前没有 `banned/disabled`,所以"封禁某个用户"这条查询无能为力——要即时生效必须新增独立的状态位。

**两个容易被忽略的时序细节**:
1. **双时钟**:JWT 的 `exp` 与 cookie 的 `Max-Age` 是两个独立计时器,改一个忘了另一个,就会出现"cookie 还在但 token 已过期"或反之。当前 `csrfToken` 与 `token` 同 `Max-Age`,是为避免续签时 CSRF 校验误杀(见 [CSRF 篇](CSRF防护-token双提交与SameSite.md))。
2. **"记住我"会被续签降级**:登录时 7d,但 `/api/refresh` 固定用 `"1h"` 重签并写 `SessionMaxAge=3600`(`auth_routes.go:389-394`)。因此勾选"记住我"的用户在第一次自动续签后,窗口就回落到 1 小时滑动——不是 bug,但和"7 天免登录"的直觉不一致,属于产品语义与实现语义的偏差。

### 4.2 csrfToken:不是身份凭证,是"证明请求来自本站页面"的伴随凭证

它不参与"你是谁"的判断,只在**变更类请求**上做一次字符串比对:

```
cookie: csrfToken=ab12...   ──┐
header: X-CSRF-Token: ab12... ─┴─ 相等才放行(`middleware_auth.go:38-52`)
```

**存储**:只在客户端 cookie 里,服务端不存。因为它是"双提交"模式——服务端不需要记住发过什么,只需要确认"请求头里的值等于 cookie 里的值";攻击者的页面读不到目标站的 cookie,也就无法伪造这个头。

**为什么它可以被 JS 读**(没有 HttpOnly):因为前端必须把它从 cookie 读出来填进请求头(`web/src/utils/http.ts:106-109`)。它的安全性不依赖保密,而依赖"跨站读不到"。

**豁免**:`/api/refresh` 对 cookie 路径只记日志不拦截,因为续签是幂等操作且新 token 只写 HttpOnly cookie(`auth_routes.go:349-357`)。

### 4.3 OAuth access token:签完即丢,验证方本地算

**两条签发入口,同一套签名代码**:

| 入口 | 调用方 | scope / aud | TTL |
|---|---|---|---|
| `POST /oauth/token`(授权码兑换 / 刷新) | 第三方 OAuth 客户端 | 客户端申请的 scope,`aud` 由 scope 映射 | `OAUTH_AT_TTL_SEC`,默认 900s |
| `POST /oauth/agent-token` | our-chat 自家 Web(BFF 交换) | 固定 `agent-server` | 同上 |

以 agent-token 为例的 claims 结构(`biz/internal/oauth/tokens.go:80-94`):

```
{ iss: "http://localhost:3007", sub: "10345", aud: ["agent-server"],
  scope: "agent-server", client_id: "our-chat-web",
  iat: 1795910400, exp: 1795911300, jti: "at-<uuid>" }
```

**存储:服务端零存储**。`SignAccessToken` 只做两件事——填 map、签名,返回字符串;没有任何 INSERT。这一点可以直接用反证确认:全仓 grep `INSERT INTO oauth_` 只命中三处——`oauth_codes`(授权码)、`oauth_refresh_tokens`(RT)、以及启动时 seed 的 `oauth_clients`(客户端注册表),**没有任何一张 access token 表**。

> TTL 口径提醒:代码默认 `OAUTH_AT_TTL_SEC=900`(`config.go:138`),`/oauth/agent-token` 直接回 `env.Issuer.ATTtlSec`(`handlers.go:760-764`)。[Agent token 篇](Agent-token-RS256跨服务令牌与localStorage.md) 里写的 7200s 对应"部署把该变量调成 7200"的情形;实际值以环境变量为准,不要按文档硬编码预期。

客户端侧:
- 第三方 OAuth 客户端按 RFC 6749 自行保存(内存/cookie/安全存储,由客户端决定);
- our-chat Web 存在 `localStorage['agentServer.token']`(`web/src/views/agentView/api.ts:33-44`),失效时刻 `expiresAtMs` 只记在内存变量里,页面刷新丢失后触发一次无害重铸(`agentAuth.ts:21-25`)。

**验证路径(agent-server 侧,原子步骤)**:

1. 读 JWT 头 `alg`,显式分派:RS256 走 JWKS,HS256 走本地兜底 secret,其它一律拒绝(`agent_core/auth.py:71-84`)——这一步防 `alg` 混淆攻击;
2. `PyJWKClient(jwks_uri, cache_keys=True)` 按 `kid` 取公钥,**命中进程内缓存则不访问网络**(`auth.py:69,96-100`);
3. `jwt.decode` 同时校验签名、`aud=agent-server`、`iss`、`exp`(容差 30s);
4. 载荷包装成 `TokenClaims`;
5. `(iss, sub)` → 本地用户 id:进程内 dict 缓存,首次未命中才查 agent 自己的 `users` 表,并发首见靠唯一约束冲突回查收敛(`agent_core/federated.py:40-67`)。

第 5 步是一个正面的缓存范例:**映射关系一旦建立就不会变**,所以进程内永久缓存是安全的,不需要 Redis、也不需要 TTL。这与"用户资料会变"形成对照——后者才是需要 TTL 或主动失效的场景。

**失效边界**:签名只回答"这枚 token 是不是 biz 签的、内容有没有被改",不回答"此刻还作不作数"。所以登出/封禁对已签发的 AT 无效,唯一闸门是 900s 的 `exp`。

### 4.4 OAuth refresh token:全系统唯一需要强一致的令牌状态

**存储位置有两份**:

| 位置 | 内容 | 说明 |
|---|---|---|
| **Postgres `oauth_refresh_tokens`** | 一行 = 一枚 RT 的登记信息 | 主键 `jti`;字段 `family_id/client_id/user_id/scope/issued_at/expires_at/revoked/rotated_to/rotated_at/revoke_reason` |
| 客户端 | RT 字符串本身(JWT) | 第三方客户端持有;Web/iOS 首方路径不持有 |

表结构与索引(`biz/migrations/0001_initial.up.sql:229-243,291-297`):

```
PRIMARY KEY (jti)                       -- 刷新时按 jti 精确命中
idx_oauth_rt_family (family_id)         -- 家族撤销:一次 UPDATE 扫一条链
idx_oauth_rt_user_active (user_id, revoked, expires_at)  -- 按用户查活跃 RT
idx_oauth_rt_expires (expires_at)       -- 过期清理
```

**为什么 JWT 还要落库**:RT 本身是自包含 JWT,签名与 `exp` 都能离线验;落库不是为了"验它是不是真的",而是为了记住"它有没有被用过"。轮换后旧 RT 会被标 `rotated_to`,一旦旧 RT 再次出现,系统必须能**立刻发现**——这是纯粹的状态查询,自包含令牌给不了。

**一次刷新的原子流程**(`handlers.go:404-534`):

0. `RequireActiveClient` 先按 `client_id` 查一次 `oauth_clients`(`clients.go:55-70`,1 次 SQL,**无进程内缓存**);
1. `VerifyRefreshToken`:RS256 验签 + 校验 `aud=/oauth/token` + `exp`(0 次 SQL);
2. 校验 `claims.client_id == 请求方 client_id`,防止 A 客户端的 RT 被 B 客户端用(0 次 SQL);
3. `FindRefreshToken(jti)`:1 次主键 SELECT(`storage.go:108-120`);
4. 若 `revoked=true` 或 `rotated_to IS NOT NULL` → 判定重用 → `InvalidateFamily` 撤销整族 + 审计 `rt_reuse_detected`(`handlers.go:443-457`);
5. 校验 `expires_at`;
6. scope 只允许收窄,不允许扩;
7. 开事务:先 `INSERT` 新 RT,再 `UPDATE 旧 RT SET rotated_to=新jti WHERE jti=旧 AND rotated_to IS NULL AND revoked=false`;影响行数 ≠ 1 说明并发被抢 → 回滚 + 撤销整族(`handlers.go:537-561`);
8. 提交后签新 AT + 新 RT 返回。

**并发语义**:两个请求同时拿同一个 RT 刷新,只有一个能把 `rotated_to` 从 NULL 改成新值,另一个影响 0 行 → 被判定为重用 → 整族撤销。这是**有意的安全设计**,但它要求客户端必须串行刷新(见 §7.1)。

**清理语义**(`storage.go:172-180`):未撤销且已过期的行直接删;已撤销的行按 `issued_at < now-7d` 删。注意判据是 `issued_at` 而不是 `revoked_at`,所以一条 30 天前签发、今天才被撤销的 RT,下一轮清理就会被删——审计窗口实际取决于签发时间。

### 4.5 ID Token:给客户端读的"身份小票",服务端不存

只在授权码兑换且 scope 含 `openid` 时签发(`handlers.go:382-390`),`aud=client_id`,可选带 `name/preferred_username/email/picture`(按 scope 裁剪)。它不用于调用资源服务(那是 AT 的职责),服务端也不保存——每次兑换现签,客户端拿到后自行校验或直接读取展示。

### 4.6 Authorization code:最短命、最不透明、必须原子消费

它是不透明随机串(48 字节随机数 → base64url 编码后 64 个字符),存 `oauth_codes` 表,TTL 60s。兑换时用一条 `UPDATE ... SET used=true WHERE code=$1 AND used=false` 做原子消费,影响 0 行即视为重放/已用(`storage.go:85-105`)。后台每 5 分钟清理一轮过期码(`storage.go:161-169`)。

它是"授权码 + PKCE"流程的防截获设计:code 只走一次浏览器重定向,即使被截获,没有 `code_verifier` 也换不出 token。

### 4.7 按路径汇总的 SQL 账单

把"验签"和"查状态"分开记,才能看清成本到底在哪。下表的"SQL 条数"包含该请求链路上所有同步数据库访问(不含业务查询):

| 请求路径 | 验签 | SQL 条数 | 查询用途 |
|---|---|---|---|
| biz 受保护 HTTP(会话 cookie/Bearer) | 本地 HS256 | **1** | `users` 主键(存在性 + 资料) |
| biz `/api/refresh` | 本地 HS256 | **1** | 同上 |
| `POST /oauth/token`(refresh grant) | 本地 RS256 | **4** | client 1 + RT 1 + 事务内 2 |
| `POST /oauth/token`(authorization_code) | 本地 RS256 | **5** | client 1 + 授权码 2 + 用户资料 1 + 插 RT 1 |
| `GET /oauth/userinfo` | 本地 RS256 | **1** | 查用户资料填 claims(验签本身 0) |
| `POST /oauth/introspect` | 本地 RS256 | **1**(AT)/ 2(RT) | client 1;RT 另加一次登记行查询 |
| agent-server 业务请求 | 本地 RS256 + 缓存 JWKS | **0** | 首次 `(iss,sub)` 映射才查 1 次,之后进程内缓存 |
| gateway WS 握手 | 本地 HS256 | **0** | 只验签,不查库 |
| WS 上行帧 | 不验签(内部通道) | **0** | 身份由网关透传 |

---

## 5. 四条流程,画清"查询发生在哪一步"

### 5.1 全局凭证地图

```mermaid
flowchart TD
    subgraph Client["客户端"]
        CK["HttpOnly cookie token"]
        CS["cookie csrfToken"]
        LS["localStorage agentServer.token"]
        KC["iOS Keychain"]
        RT["第三方持有的 refresh_token"]
    end

    subgraph Biz["biz :3007"]
        MW["AuthenticateToken 中间件"]
        SEC["JWTSecret 内存"]
        PEM["RSA 私钥 PEM"]
        IDP["/oauth/token 与 /oauth/agent-token"]
    end

    subgraph Store["Postgres"]
        U["users"]
        RTT["oauth_refresh_tokens"]
        COD["oauth_codes"]
    end

    subgraph Agent["agent-server :3101/:3102"]
        JV["JwtVerifier 内存 JWKS"]
        FED["(iss,sub) 进程内缓存"]
    end

    CK -->|每请求| MW
    CS -->|变更类请求| MW
    KC -->|Bearer| MW
    MW -->|验签| SEC
    MW -->|1 次查询| U
    LS -->|Bearer| JV
    JV -->|首次映射| FED
    RT -->|刷新| IDP
    IDP -->|SELECT 与事务| RTT
    IDP -->|签名| PEM
    IDP -->|消费授权码| COD
```

### 5.2 一次受保护 HTTP 请求(含 401 与续签分支)

```mermaid
flowchart TD
    A["请求 /user/*"] --> B{"有 Bearer 头?"}
    B -->|是| D["本地 HS256 验签"]
    B -->|否| C{"CSRF 头等于 cookie?"}
    C -->|否| C403["403 拒绝"]
    C -->|是| D
    D -->|签名错| E401["401 TOKEN_INVALID"]
    D -->|exp 过期| F401["401 TOKEN_EXPIRED"]
    D -->|通过| G["查 users 一次"]
    G -->|查不到| H401["401 用户不存在"]
    G -->|DB 报错| I500["500"]
    G -->|命中| J["挂 user 上下文"]
    J --> K["业务处理"]
    F401 --> L["前端 POST /api/refresh"]
    L --> M["重签 1h 并写回 cookie"]
    M --> N["排队请求重放"]
```

### 5.3 刷新与重用检测(RT 轮换)

```mermaid
sequenceDiagram
    participant C as 客户端
    participant B as biz /oauth/token
    participant P as Postgres
    C->>B: refresh_token 与 client_id
    B->>B: RS256 验签 校验 aud 与 exp
    B->>P: SELECT 按 jti 查登记行
    P-->>B: 行状态
    alt 已轮换或已撤销
        B->>P: UPDATE 整族撤销
        B-->>C: invalid_grant 重用被拒
    else 正常
        B->>P: BEGIN 插入新行
        B->>P: UPDATE 旧行 rotated_to 条件为 NULL
        alt 影响 1 行
            P-->>B: COMMIT
            B-->>C: 新 AT 与新 RT
        else 影响 0 行
            B->>P: ROLLBACK 并撤销整族
            B-->>C: invalid_grant 并发被拒
        end
    end
```

### 5.4 agent token 的铸造与验签

```mermaid
sequenceDiagram
    participant W as Web
    participant B as biz
    participant A as agent-server
    W->>B: 会话 cookie 与 CSRF 换 token
    B->>B: HS256 验会话 再 RSA 签名
    B-->>W: access_token 900s
    W->>W: 存 localStorage 与内存过期时刻
    W->>A: Bearer token
    A->>A: 缓存公钥验签 校验 aud 与 iss
    A->>A: (iss,sub) 命中进程内缓存
    A-->>W: 业务数据
```

注意铸造那一步本身也走 `AuthenticateToken`(端点挂在受保护路由上),所以**换一次 token 会附带 1 次 `users` 查询**;而之后每打一次 agent 接口,鉴权侧是 0 次 SQL。

---

## 6. 合理性与最佳实践

### 6.1 每请求一次 `FindActiveUser`:先量化,再决定是否优化

先算压力。假设 1000 QPS 的受保护 HTTP 请求,那就是 **1000 次/秒的主键等值查询**。PostgreSQL 单实例对"单表主键等值 + 7 列投影"的吞吐通常在数万 QPS 量级(这是量级判断,不是本项目实测;可用已有的 `db_query_duration_seconds` 埋点与 `pg_stat_statements` 验证)。真正压 DB 的是 `messages`、`user_conversations` 这些宽表与范围扫描,不是这里。

再看代价结构:这条查询走 `db.RO()`,只读池默认 16 条连接(`PG_RO_MAX_CONNS` 可配,`db/db.go:121-127`);若未配置 `PG_READONLY_URL`,它是"同库不同池"而不是真副本(`config.go:104`、`db/db.go:44-52`),隔离的是连接排队,不是 CPU/IO。

所以优化阶梯应该是:

| 级别 | 做法 | 收益 | 代价 |
|---|---|---|---|
| 0 | 不动 | 0 | 每请求 1 次 PK 查询 |
| 1 | 进程内 LRU + 10~30s TTL + `singleflight` | 去掉 95%+ 查询,零额外 RTT | 封禁/改名最多延迟一个 TTL;需处理缓存穿透(空值也要短暂缓存) |
| 2 | Redis `user:profile:{id}` + 5~10min TTL + 更新时 DEL + Pub/Sub 广播失效 | 多实例一致、TTL 更长 | 每请求 1 次 Redis RTT;多一套失效链路要维护 |
| 3 | 只缓存 `user:alive:{id}` 布尔,资料按需查 | 保留"删除即时生效",成本最小 | profile 仍要查,收益有限 |

什么时候该动:**单实例鉴权 QPS 上千,或 users 表大到影响 shared buffers 命中率**。在那之前,上缓存是拿"封禁延迟 + 失效复杂度"换一个并不存在的瓶颈。

### 6.2 RT 需要什么样的存储:为什么这里是 Postgres,而 Redis 并非不能用

先把要求说准:RT 需要的是**一个持久、可原子 CAS、不可被淘汰的状态存储**,而不是"必须是关系库"。**Redis 在配置正确时可以实现同样的语义**,前提是四条同时成立:

1. **禁止淘汰**:`maxmemory-policy noeviction`,并监控内存水位(否则撤销标记可能被 LRU 掉);
2. **持久化到位**:AOF `appendfsync everysec`(可接受约 1 秒丢失)或 `always`(每次写 fsync,与 PG 提交同量级成本),不能只开 RDB;
3. **原子性**:单命令 CAS(`SET rt:<jti> <new> NX`)或 Lua 脚本把"标记旧 RT + 插入新 RT + 记家族"合成一次原子执行;Redis Cluster 下用 `{family_id}` 作 hash tag,保证同族 key 落同一 slot;
4. **复制与故障转移**:主从/哨兵,且知道异步复制切换可能丢最近写入。

在这个前提下,本项目仍选 Postgres,理由按权重排:

1. **数据形状不适合内存**:RT 的行数不是"一个用户一行",而是 `活跃设备数 × 每日刷新次数 × RT 天数`。按 1 万设备、每天 32 次刷新、30 天有效期算,约 **960 万行**;这些行 99.9% 的时间只写不读(只在刷新那一刻读一次)。PG 用磁盘存几 GB 无所谓,Redis 是内存,千万级 key 加上 hash/expire 元数据就是 **GB 级内存**,等于用最贵的介质存最冷的审计数据;
2. **写路径的性能优势消失**:要做到"和 DB 一样不丢",Redis 必须 fsync,每次刷新至少 2 次写 + AOF 追加,成本与 PG 的 WAL 提交同级;真正快的是读,而 RT 的读是低频(见第 4 点)。"Redis 性能更好"在这里买不到任何可感知收益;
3. **事务与审计是现成的**:一次 `BEGIN` 就能让"插新行 + 标记旧行"同生共死,`revoke_reason`/`rotated_to`/`family_id` 可直接 SQL 复盘、备份恢复走既有流程;Redis 要自己补 Lua 正确性、槽位设计与审计导出;
4. **量级根本不需要 Redis**:按 1 万活跃用户 × 2 设备 × 每 900s 刷新一次满负荷估算,约 **22 次/秒**——每天 190 万次。这个量级对 Postgres 是噪声。

反过来,**什么时候该选 Redis**:RT 是不透明随机串、校验 QPS 到十万级以上、数据量小到可以全内存(例如纯白名单/黑名单模型),或者团队已有 Redis 集群且不想再引 SQL 依赖。那时的 Redis 是正确选择,不是妥协。

**"RT 过期后才去 DB"是误解题**:RT 的状态访问本来就只在刷新时发生,不存在"每请求查 RT";而"过期后才查"意味着平时不做状态校验,重用检测就失效了——这一步不能省,但落点可以是 PG、Redis 或任何满足上述四条的存储。

### 6.3 为什么 AT 不该进 Redis

把 access token 存 Redis 并在每请求回查,会同时损失三样东西:

1. **延迟**:本地 HS256 验签是微秒级纯 CPU,Redis 回查是 0.2~1ms 网络 RTT,还要加上连接池排队;
2. **可用性**:多一个强依赖。Redis 抖动 = 全站鉴权失败;而现在是"biz 活着就能验签";
3. **水平扩展的简洁性**:无状态验签让任意副本都能处理任意请求,不需要会话黏滞。

只有在需要**即时撤销**时才引入 Redis,而且引入的是"黑名单"而不是"令牌副本":

```
登出/封禁 → SET auth:blacklist:<jti> 1 EX <exp-now>
中间件  → if EXISTS auth:blacklist:<jti> { 401 }
```

代价是每请求一次 Redis 读。对本项目,更划算的折中是:会话 token 保持 1h 短 TTL(现状),AT 保持 900s(现状),不做黑名单;真要做"立即踢人",优先用"用户维度 token version"——一个 `user:token_version:{id}` 整数,签发时写进 claims,校验时比对一次,同样是一次 Redis 读但语义更清晰。

### 6.4 客户端存储的选择:三种介质,三种威胁

| 介质 | 能否被 JS 读 | 跨源携带 | 主要威胁 | 本项目用途 |
|---|---|---|---|---|
| HttpOnly cookie | 否 | 受 `SameSite` 约束 | CSRF | 会话 token |
| 普通 cookie | 是 | 同上 | XSS 可读,但需配合 CSRF | csrfToken(故意可读) |
| localStorage | 是 | 否,需手动加头 | XSS 直接窃取,且持久 | agent token |
| iOS Keychain | 不适用(JS 无关) | 不适用 | 设备解锁后的本地攻击;App 进程可读 | 会话 token |

Keychain 的实现细节值得记一笔:本项目用 `kSecClassGenericPassword` + `kSecAttrAccessibleAfterFirstUnlock`(`KeychainStore.swift:23-44`),含义是"设备首次解锁后即可读,锁屏也能读"——这是为了支持后台刷新;更严格的场景可换成 `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`,代价是锁屏时后台任务读不到。

### 6.5 业界对比(每条标注来源性质)

| 系统 / 方案 | AT 形态与验证 | RT / 会话状态 | 与本项目的关系 |
|---|---|---|---|
| Keycloak / Spring Authorization Server | AT 为 JWT,资源服务本地验签 | 授权码、会话、离线 token 存关系库 | 同构:AT 无状态、RT 有状态(来源:官方文档,待复核具体版本行为) |
| Auth0 | AT 为 JWT,可配短 TTL | RT 轮换 + reuse detection,服务端记录 | 同构:轮换与重用检测是行业标准(来源:官方文档,待复核) |
| NextAuth(Auth.js) | JWT session 或 DB session 二选一 | DB session 模式每请求查一次 session 表 | 对照:DB session 就是"每请求一次查询"的合法形态,说明这并非缺陷(来源:官方文档) |
| Spring Session / Rails session store | 不透明 session id | Redis/DB 存会话,每请求查 | 对照:凡是不透明凭证,必然每请求回查;与 JWT 是两条正交路线(来源:官方文档) |
| 本项目 | 会话 JWT 本地验签 + 每请求查用户;OAuth AT 纯本地验签 | RT 落 Postgres,轮换 + 家族撤销 | 混合体:JWT 的无状态 + 一次"用户有效性"查询 |

一句话总结这个对比:**要么令牌自包含(不查),要么令牌不透明(必查),不存在"既自包含又每请求查一遍"的最优解**——那只是把两种路线的成本叠加。

---

## 7. 踩坑:这套设计最容易坏在哪

### 7.1 并发刷新 → 整族撤销 → 用户被踢下线

**触发**:同一枚 RT 被两个请求同时拿去刷新(例如两个标签页同时 401,或移动端重试逻辑并发)。

**机制**:`UPDATE ... WHERE rotated_to IS NULL` 只有一个能改到 1 行;另一个影响 0 行,被判定为"重用攻击",触发 `InvalidateFamily`——把**刚签发的那枚新 RT 也一起撤销**(`handlers.go:491-505`)。

**后果**:用户所有设备上的这条授权链全部失效,必须重新授权。

**正确做法**:客户端必须做刷新单飞。Web 侧已有 `isRefreshing` + 失败队列(`web/src/utils/http.ts:36-40,159-176`)与 agent token 的 `inflight` 去重(`agentAuth.ts:24-25,63-66`);**iOS 的 `AuthService.refresh` 目前没有并发去重**(`AuthService.swift:43-57`),多个 401 同时触发时会各自 POST `/api/refresh`。好在首方路径的 refresh 是"重签同一会话",没有轮换链,不会触发家族撤销——但这是"因为没 RT 而幸免",不是"做对了"。

### 7.2 "记住我 7 天"在第一次续签后变成 1 小时

见 §4.1 的时序细节。用户体感是"勾了记住我,过两天还是要重新登录"。要修就是在 refresh 时沿用登录时的有效期策略(比如把 `remember` 也放进 claims 或 cookie),而不是固定 `1h`。

### 7.3 把 AT 放进 URL 查询参数

SSE / iframe 场景带不了自定义头,只能 `?access_token=`(见 [Agent token 篇](Agent-token-RS256跨服务令牌与localStorage.md))。URL 会进浏览器历史、Referer、Nginx access log、CDN 日志。缓解手段是三层:服务端日志脱敏 query、`Referrer-Policy: no-referrer`、对外分享改用独立的 `share_token`(匿名、只读、可撤销)。**只要 token 进过 URL,就必须假设它已泄漏**,所以这类 token 的 TTL 要更短。

### 7.4 内部共享令牌沿用默认值

会话密钥本身是 fail-fast 的:`JWT_SECRET` 缺失直接启动失败(`config.go:86-89`),agent-server 在生产还会拒绝 `<32` 字符或 `dev-secret` 这类弱值(`agent_core/settings.py:50-66`)。**真正危险的是内部共享令牌有默认值**:

- `GATEWAY_INTERNAL_TOKEN` 默认 `dev-internal-token`(`config.go:101`);
- `BILLING_INTERNAL_TOKEN` 默认 `dev-billing-token`(`config.go:157`)。

`/internal/gateway/uplink` 只校验 `X-Gateway-Token` 再看 `X-User-Id`(`internal_routes.go:26-43`)。也就是说,只要生产沿用了默认值且该端口网络可达,攻击者不需要任何 token,直接 `POST /internal/gateway/uplink` 带 `X-User-Id: 1` 就能以任意用户身份发消息。**默认值 + 网络暴露 = 认证完全失效**。部署检查清单里应有"内部令牌非默认、内部端点不对外"两条硬校验。

### 7.5 只改 JWT TTL,不改 cookie Max-Age

两个计时器分离(§4.1)。把 `JWT_EXPIRES_IN` 调大而忘了 `SessionMaxAge`,用户会看到"cookie 还在,但请求一直 401";反过来则是"token 还能用,cookie 先没了"。改任何一个都要成对改。

---

## 8. 关键理解点(四维)

- ★ **核心机制**:整套体系的成本模型是"**一次本地验签 + 一次主键查询**"。本地验签解决"这枚 token 是不是我签的、有没有过期";主键查询解决"这个人此刻还在不在"。AT/RT 的所有存储决策都围绕这两件事分工:自包含的断言不落库,需要强一致的状态才落库。
- ★ **反向理解**:什么时候等于没有防护——① 生产忘开 `Secure`,cookie 走明文 HTTP 可被链路窃听;② 内部共享令牌沿用 `dev-internal-token` 且内部端口可达,攻击者直接冒充任意 `X-User-Id`;③ RT 放 Redis 且允许淘汰,重用检测失效;④ 客户端带病并发刷新,安全机制反而把正常用户踢下线;⑤ 长连接握手后不再复查,封禁对已建立的 WS 无效。
- ★ **边界与失效条件**:JWT 无状态 → 无法即时撤销(会话 1h、AT 900s、agent token 同);`FindActiveUser` 让"删除用户"即时生效,但代价是每请求一次查询,而且它对"封禁"无能为力(数据库里没有 banned 状态位);`/oauth/refresh` 的重用检测假设"客户端串行刷新",这个假设不成立时会误伤;JWKS 缓存 10 分钟,紧急换钥有最长 10 分钟的滞后窗口。
- ★ **对比性理解**:
  - 会话 token vs OAuth AT:都是 JWT,前者 HS256 + HttpOnly cookie + 每请求查用户,后者 RS256 + Bearer + 完全不查库——差异不在算法,而在"信任边界"与"是否需要即时感知用户状态";
  - RT vs AT:RT 是"状态机的一行记录"(可轮换、可撤销、可追责),AT 是"一张短期通行证"(签完即丢);把 RT 当 AT 用(只验签不查库)会丢掉重用检测,把 AT 当 RT 用(落库轮换)会白白增加写压力;
  - localStorage vs HttpOnly cookie:前者解决"跨源能不能带",后者解决"XSS 能不能偷";同一段字符串换个容器就是不同的威胁模型。

---

## 9. 自检:不查资料能答上来才算过

**概念题**

1. 为什么 access token 落库不会更安全,反而更慢?
2. RT 已经是签名过的 JWT,为什么每次刷新还要查一次 `oauth_refresh_tokens`?
3. `FindActiveUser` 换成 Redis 缓存后,哪些行为会变"不即时"?TTL 设 10s 与 10min 分别适合什么场景?

**手撕题**

给 `/user/profile` 加一层 10 秒的进程内用户缓存,要求:① 并发未命中只回源一次;② 用户被删除后最多 10 秒内不可再访问;③ 缓存空结果防穿透。写出关键结构(可用伪代码),并说明为什么不能用 `sync.Map` 裸存。

**通关标准**:能不看代码画出 §5.2 的分支图,并准确说出"一次请求、一次刷新、一次 agent 调用"各自的 SQL 条数(1 / 4 / 0)。

---

## 10. 一页结论

- **存储**:只有 `oauth_refresh_tokens` 与 `oauth_codes` 落库;AT/ID Token 签完即丢;会话 token 只在客户端(cookie/Keychain);csrfToken 只在客户端 cookie。
- **查询**:普通 HTTP 请求 = 本地验签 + 1 次 `users` 主键查询;RT 刷新 = 4 条 SQL(client 查询 + RT 主键 SELECT + 事务内 INSERT/UPDATE);agent 业务请求 = 0 次鉴权 SQL(JWKS 与身份映射都在进程内缓存,只有铸造 agent token 那一次要验会话、含 1 次 `users` 查询);WS 上行 = 0 次鉴权 SQL。
- **合理性**:RT 需要"持久 + 原子 CAS + 不可淘汰"的状态存储;本项目选 Postgres 是数据形状(千万级行、只写不读)、审计与低频(约 22 QPS)共同决定的,Redis 在 `noeviction` + AOF + Lua/单命令原子 的前提下同样可行。AT 不进 Redis 依然成立(自包含验签本就无需回查)。
- **该优化的点**:`FindActiveUser` 的每请求查询,按"进程内短 TTL → Redis 两级缓存 → 只缓存存活位"的阶梯推进,并在动手前用 `db_query_duration_seconds` 确认它真的是瓶颈。
- **该补的点**:登出/封禁的即时性(Redis 黑名单或 token version)、iOS 刷新并发去重、"记住我"续签后的有效期回落。
