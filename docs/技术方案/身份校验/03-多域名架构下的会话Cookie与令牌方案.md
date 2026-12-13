# 多域名架构下的会话 Cookie 与令牌方案

> 本章版本：RFC 6265bis 的 `SameSite` 与 cookie 前缀、CORS 凭据模式、OAuth 2.0 / OIDC + PKCE、浏览器第三方 cookie 策略；项目侧 nginx 1.27、Vite 7、React 19。
> 本章目标：读完能回答 ① 「HttpOnly cookie 只在同源自动携带」这句话错在哪、cookie 到底按什么规则带；② 前端、网关、服务端分处不同域名时，真实开发有哪几类拓扑、每类最佳实践是什么；③ 本项目 dev/prod 两套链路分别属于哪一类、边界在哪。
> 本章定位：技术细节系列第三篇，讨论「多域名拓扑下身份凭据怎么送、怎么验」。
> 与相邻章节的关系：dev/prod 代理链路与服务端 `Origin` 白名单的分层见 [本地代理链路与后端 CORS 机制](./01-本地代理链路与后端CORS机制.md)；长连接场景的凭据载体见 [浏览器 SSE 请求认证方案与业界实践](./02-浏览器SSE请求认证方案与业界实践.md)；RS256 agent token 的签发与验签见 [Agent Token：RS256 跨服务令牌与 localStorage 承载](../身份校验/Agent-token-RS256跨服务令牌与localStorage.md)。本篇不重复 CORS 中间件与 SSE 载体，只讨论「域名关系如何决定凭据方案」。

一个浏览器要不要给某个请求自动带上 cookie，跟 `HttpOnly` 没有关系：`HttpOnly` 只管「JS 能不能读到这枚 cookie」。真正决定携带的是浏览器的 cookie 匹配规则——请求的域名是否匹配 `Domain`、路径是否匹配 `Path`、是否 HTTPS（`Secure`）、这次请求在浏览器看来是同站还是跨站（`SameSite`）、以及这次 `fetch` 有没有开凭据模式。所以「前端、网关、服务端都在不同域名」不是一个问题，而是**三种完全不同的问题**：`app.example.com` 与 `api.example.com` 是同站跨源，`app.foo.com` 与 `api.bar.com` 是跨站，`localhost:5173` 与 `localhost:3007` 是跨源但 cookie 根本不区分端口。三者的解法分别是「共享 cookie + 精确 CORS 白名单」、「不要依赖第三方 cookie，改用 BFF 或 OIDC 换令牌」、「用同源代理把浏览器视角统一成一个源」。本文把这三类连同单体同源、跨站 SSO、第三方嵌入共六种真实拓扑逐一展开，给出每种的最佳实践、失效条件和可复现故障。

---

## 1. 概念扫盲：先把「同源」这件事拆开

> 常见误区：「HttpOnly 保证 cookie 只在同源自动携带，所以不同域名就一定带不上」。错在两处。第一，`HttpOnly` 只禁止 `document.cookie` 读取，既不控制携带，也不防 CSRF（跨站请求伪造，浏览器自动带凭据导致的冒用）。第二，cookie 的携带判定用的是 **同站（same-site）与 Domain 匹配**，不是同源（same-origin）；跨站子请求才真正带不上。把这两个维度混在一起，就会在子域架构里误判为「必须上 Bearer」，在跨站架构里又误以为配个 `SameSite=None` 就能解决。

**四个必须分清的粒度**：

| 粒度 | 判定 | 例子 | 影响 |
|---|---|---|---|
| 同源 same-origin | scheme + host + port 全同 | `https://app.example.com/a` 与 `/b` | CORS 不触发，cookie 正常带 |
| 同站跨源 same-site | eTLD+1 相同，host 或 port 不同 | `app.example.com` 与 `api.example.com` | CORS 触发；`SameSite=Lax/Strict` 仍视为同站，cookie 可带 |
| 跨站 cross-site | eTLD+1 不同 | `app.foo.com` 与 `api.bar.com` | `Lax/Strict` 的跨站子请求不带 cookie；第三方 cookie 策略另有限制 |
| 同域不同端口 | host 同、port 不同 | `localhost:5173` 与 `localhost:3007` | 跨源但 **cookie 不区分端口**，能带；要处理的是 CORS 与混合内容 |

**术语表**（正文首次出现时仍会给提醒式解释）：

| 术语 | 大白话 |
|---|---|
| `Domain` / `Path` | cookie 的适用范围；`Domain=.example.com` 让所有子域共享 |
| `Secure` | 只允许 HTTPS 发送该 cookie |
| `SameSite` | 控制跨站请求是否携带；`Strict` / `Lax` / `None` 三档 |
| `HttpOnly` | 禁止 JS 读取，浏览器仍会自动携带 |
| `__Host-` / `__Secure-` | cookie 名前缀，浏览器强制校验属性，防子域覆盖 |
| CORS 凭据模式 | `fetch` 的 `credentials: 'include'` 与 `Access-Control-Allow-Credentials` 配合 |
| BFF | Backend For Frontend，前端专属后端，把外部调用收口到同源 |
| 第三方 cookie | 跨站上下文里的 cookie，受浏览器隐私策略限制 |
| CHIPS | 分区 cookie，把第三方 cookie 按顶层站点隔离 |
| OIDC / PKCE | 基于 OAuth2 的身份层；PKCE 用一次性校验值防授权码被截获 |
| first-party session | 站点自己域名下的会话 cookie，不受第三方 cookie 策略影响 |

**分层定位表**：

| 层 | 组件 | 职责 | 与域名关系 |
|---|---|---|---|
| 浏览器 | cookie jar、CORS、SameSite 判定 | 决定带不带、让不让读 | 所有判定的发生地 |
| 边缘 | nginx / Vite proxy / BFF | 把多后端收口成一个源 | 决定浏览器看到几个「域名」 |
| 身份 | IdP / 会话服务 | 签发会话或令牌 | 决定凭据是第一方还是跨站 |
| 资源 | biz / gateway / rag-http / game-http | 校验凭据 | 决定信任 cookie、Bearer 还是内部凭据 |
| 状态 | Redis / JWKS 缓存 | 会话、公钥、票据 | 缓存命中影响换钥与故障表现 |

**一句话边界**：本篇只讨论「凭据怎么从浏览器到服务端」，不讨论令牌内部格式与 SSE 载体（分别见相邻章节）。

---

## 2. 为什么必须按拓扑分类

**反事实**：假设把单体同源的写法直接搬到跨域架构——

```js
// 前端 https://app.foo.com，后端 https://api.bar.com
fetch('https://api.bar.com/api/me', { credentials: 'include' });
// 服务端若答：Access-Control-Allow-Origin: *  + Access-Control-Allow-Credentials: true
// 浏览器：拒绝。「带凭据的响应不允许通配符 Origin」。
```

即使把 `*` 改成精确值，还有第二道墙：`SameSite=Lax` 的 cookie 在跨站 `fetch` 里根本不会带；改成 `None; Secure` 又要面对浏览器对第三方 cookie 的拦截。于是线上表现为「登录成功了，但每个接口都 401」。这类问题不是补一个响应头能解决的，它要求换架构。

| 痛点 | 具体表现 |
|---|---|
| 携带判定复杂 | Domain、Path、Secure、SameSite、credentials 五者共同决定 |
| CORS 与 cookie 是两套机制 | 代理让浏览器同源，不代表后端 `Origin` 白名单放行（见 [01](./01-本地代理链路与后端CORS机制.md)） |
| 浏览器策略变化 | 第三方 cookie 被限制，`None` 不再是可靠解 |
| 凭据形态分裂 | 同源用 cookie、跨源用 Bearer、内部用服务凭据，三套并存易串味 |
| CSRF | cookie 自动带 = 跨站请求也会带，必须配 `SameSite` + CSRF 双提交 |

**本文要覆盖的全部环节**（先系统枚举，避免读者把某一张粗图当成全貌）：

| 环节 | 内容 | 展开位置 |
|---|---|---|
| ① 登录写凭据 | `Set-Cookie` 属性、令牌铸造 | §1、§4、§8 |
| ② 请求携带 | 浏览器 cookie 匹配、SameSite、credentials | §1、§5 |
| ③ 跨源协商 | 预检、`Allow-Origin`、`Allow-Credentials` | §4、§5 |
| ④ 边缘转发 | 同源反代、BFF、容器内网 | §4、§8 |
| ⑤ 后端校验 | 会话、JWT、`Origin`、CSRF | §4、§5 |
| ⑥ 缓存 | IdP 会话、JWKS 公钥、BFF 换票、预检结果 | §3、§9 |
| ⑦ 异常 | 401、CORS 拒绝、跨站回调丢会话、换钥滞后 | §9 |
| ⑧ 未展开 | TLS 证书链、HTTP/2 连接复用、各浏览器隐私策略的版本差异 | 本文只做定性说明 |

---

## 3. 核心机制：一张图看全链路与分支

```mermaid
flowchart TD
    START["浏览器发起请求"] --> REL{"目标与页面什么关系?"}
    REL -->|"同源"| A1["cookie 直接带"]
    REL -->|"同站跨源"| A2["Domain 匹配后带"]
    REL -->|"跨站"| A3{"SameSite 允许?"}
    REL -->|"同域不同端口"| A4["cookie 能带"]
    A3 -->|"否"| B1["改走 BFF 或换令牌"]
    A3 -->|"是 None"| B2["受第三方策略拦截"]
    A1 --> GW["边缘网关或 BFF"]
    A2 --> GW
    A4 --> GW
    B1 --> GW
    B2 --> GW
    GW --> CORS{"跨源要预检?"}
    CORS -->|"是"| PRE["校验 Allow-Origin 精确值"]
    CORS -->|"否"| AUTH["后端校验凭据"]
    PRE --> AUTH
    AUTH --> OK{"校验通过?"}
    OK -->|"否"| FAIL["401 或 CORS 拒绝"]
    OK -->|"是"| CACHE["读会话或 JWKS 缓存"]
    CACHE --> DATA["返回业务数据"]
    DATA --> EXP{"凭据过期或换钥?"}
    EXP -->|"是"| RE["重铸凭据并重建请求"]
    RE --> AUTH
    FAIL --> RE
    GW -.->|"纵深防御"| ORIGIN["后端 Origin 白名单"]
```

图中「缓存」包含四类：IdP 的第一方会话 cookie、下游的 JWKS 公钥缓存、BFF 的服务端令牌缓存、浏览器对 CORS 预检结果的缓存。任一缓存陈旧都会表现为「明明登录了却 401」，排查时不能只看 `Set-Cookie`。

---

## 4. 真实开发的六种架构与各自最佳实践

### 4.1 单体同源反代（一个域名，nginx 分发全部上游）

**拓扑**：浏览器只认识 `https://example.com`；`/api`、`/oauth`、`/user` → biz，`/ws` → gateway，`/agent/` → rag-http，`/game/` → game-http，`/livekit/` → LiveKit。上游分处不同容器、不同端口，但浏览器视角只有一个源。

**最佳实践**：`Set-Cookie: __Host-token=...; HttpOnly; Secure; Path=/; SameSite=Lax`（`__Host-` 前缀要求不设 `Domain`、必须 `Secure`、必须 `Path=/`，来源：RFC 6265bis / MDN，具体条目待复核）；配 CSRF 双提交；服务端保留 `Origin` 白名单做纵深防御，因为代理会原样透传 `Origin`（原因见 [01](./01-本地代理链路与后端CORS机制.md)）。**不需要 CORS，也不需要 Bearer**。

**代价**：所有流量过一层 nginx；边缘配置成了单点，改动要谨慎。本项目生产形态就是这一类。

### 4.2 同站跨源：子域拆分（`app` / `api` / `gw` 分属子域）

**拓扑**：`https://app.example.com` 前端，`https://api.example.com` 业务，`wss://gw.example.com` 长连接。

**cookie 能不能带**：能。eTLD+1 都是 `example.com`，`SameSite=Lax/Strict` 判定为同站；只要登录时写的是 `Domain=.example.com; Path=/; Secure`，三个子域都能收到。**注意**：`__Host-` 前缀因为禁止 `Domain`，不能用于跨子域共享，此时改用普通名或 `__Secure-` 前缀（来源：MDN cookie 前缀说明，待复核）。

**最佳实践**：CORS 精确白名单 + `Access-Control-Allow-Credentials: true` + `Vary: Origin`；`fetch` 用 `credentials: 'include'`；`EventSource` 用 `withCredentials: true`；WS 握手同样带 cookie（浏览器不区分端口但会做 Origin 校验）；CSRF 仍要做，因为 cookie 自动带。若不想维护三套 CORS，更省事的做法是**加一层同源边缘**（退回 4.1）。

**选错的故障**：只配 `Access-Control-Allow-Origin: *` → 浏览器直接拒绝带凭据的响应；漏配 `Allow-Credentials` → 请求发出去了但 JS 读不到响应；`Domain` 写成 `app.example.com` → `api` 收不到 cookie，全站 401。

### 4.3 完全跨站：不同注册域（`app.foo.com` → `api.bar.com`）

**cookie 能不能带**：`SameSite=Lax/Strict` 的跨站子请求不带；`SameSite=None; Secure` 理论可带，但第三方 cookie 受浏览器隐私策略限制，Safari ITP、Firefox ETP、Chrome 第三方 cookie 淘汰都会让链路不可靠（来源：各浏览器厂商隐私文档，具体策略与时间表待复核）。**结论：不要把生产身份链路建立在第三方 cookie 上。**

**最佳实践：BFF 收口**——浏览器只与自己同源的 `app.foo.com` 后端有第一方会话；BFF 用服务端凭据（mTLS、OAuth client credentials、内部服务令牌）调用 `api.bar.com`，凭据永不下发到浏览器。

```mermaid
sequenceDiagram
    autonumber
    participant W as 浏览器 app.foo.com
    participant B as 同源 BFF
    participant A as 外部服务 api.bar.com
    W->>B: 同源请求带第一方 cookie
    B->>B: 校验会话与 CSRF
    B->>A: 服务端凭据调用
    A-->>B: 业务数据
    B-->>W: 结果
    Note over W,A: 浏览器从不接触 api.bar.com 凭据
```

**替代**：前后端彻底分离且必须浏览器直连时，用 OIDC 授权码 + PKCE 换到 Bearer token，放 `Authorization` 头（跨域可用，但要承担 XSS 面与 token 存储问题，见相邻章节）。**不推荐**：把长期 access_token 放 URL（见 [02](./02-浏览器SSE请求认证方案与业界实践.md)）。

### 4.4 同域不同端口 / 本地开发

**拓扑**：`https://localhost:5173` 前端，`http://127.0.0.1:3007` 业务，`ws://127.0.0.1:8090` 网关，`http://localhost:3101` AI 服务。

**关键反直觉**：cookie 的匹配不包含端口，所以 `5173 → 3007` 直连也能带同一枚 cookie；真正的问题是**跨源 CORS**、**HTTPS 页面不能请求 HTTP 的混合内容**、以及服务端 `Origin` 白名单（[01](./01-本地代理链路与后端CORS机制.md) 已实证 `changeOrigin` 只改 `Host` 不改 `Origin`）。

**最佳实践**：用 dev proxy 把浏览器视角统一成同源（`web/vite.config.ts` 的 `/api`、`/oauth`、`/user`、`/group`、`/call` → `3007`，`/ws` → `8090`，`/livekit` → `7880`），cookie 链路零改动；对于用 Bearer 鉴权、没有 cookie 约束的服务，保留跨源直连 + 精确 CORS 白名单（`VITE_AGENT_API_BASE=http://localhost:3101/api`、`VITE_GAME_API_BASE=http://localhost:3102/api`，见 `web/.env.example`）。生产再用 nginx 把所有路径收口到同一域名（`docker/docker-compose.prod.yml` 构建期把 `VITE_AGENT_API_BASE` 派生为 `{origin}/agent/api`）。

### 4.5 多站点 SSO：多个 RP 共享一个 IdP

**拓扑**：`https://app.foo.com`、`https://billing.bar.com` 都信任 `https://login.idp.com`。

**关键**：跨站不共享 cookie。做法是 IdP 持有自己的第一方会话 cookie，每个 RP 各自持有自己的第一方会话 cookie；站点间靠**重定向链 + 授权码**传递登录事实，不靠跨站 cookie。

```mermaid
sequenceDiagram
    autonumber
    participant W as 浏览器
    participant A as app.foo.com
    participant I as login.idp.com
    participant B as billing.bar.com
    W->>A: 访问受保护页面
    A->>I: 重定向授权码加 PKCE
    I->>I: 读 IdP 第一方会话
    I-->>W: 带 code 回跳 A
    A->>A: 换 token 并写自己 cookie
    W->>B: 访问另一个站点
    B->>I: 重定向授权码加 PKCE
    I-->>W: IdP 已有会话直接发码
    B->>B: 换 token 并写自己 cookie
```

**最佳实践**：授权码 + PKCE S256、`state`、回调域精确白名单；IdP 会话 cookie 用 `SameSite=Lax`（`Strict` 会让跨站顶级导航回跳时不带会话，导致每次 SSO 都重新登录）；RP 会话用 `Lax` + CSRF 防护。本项目 IdP 的授权码端点、`nonce`、PKCE 校验见 `biz/internal/oauth/handlers.go`。

### 4.6 第三方嵌入：iframe / 嵌入式 SDK

**拓扑**：`https://widget.vendor.com` 被嵌进 `https://host.example.com` 的 iframe。

**cookie 能不能带**：默认受第三方 cookie 策略限制，且跨站 `Lax/Strict` 不带。可选路径：CHIPS 分区 cookie（按顶层站点隔离）、Storage Access API（用户授权后放行）、或**彻底改用 token / 一次性票据**（iframe 不能设请求头，换票方案见 [02](./02-浏览器SSE请求认证方案与业界实践.md)）。来源：Chrome Privacy Sandbox CHIPS 文档与 W3C Storage Access API，具体兼容性与策略待复核。

**最佳实践**：优先设计成「不需要第三方会话」——宿主页面用自己同源 BFF 换一张短命票据给 iframe，或用 postMessage 传递一次性能力；不要押注第三方 cookie 长期可用。

---

## 5. 关键概念与配置对照

**`SameSite` × 请求类型矩阵**（cookie 是否携带）：

| 请求类型 | `Strict` | `Lax` | `None` |
|---|---|---|---|
| 同站导航 GET | 带 | 带 | 带 |
| 同站 `fetch` / XHR | 带 | 带 | 带 |
| 跨站顶级导航 GET | 不带 | 带 | 带 |
| 跨站 `fetch` / iframe / EventSource | 不带 | 不带 | 带，但受第三方策略拦截 |
| 前置条件 | 无 | 无 | 必须 `Secure` |

**CORS 凭据组合**：

| `credentials` | `Allow-Origin` | `Allow-Credentials` | 结果 |
|---|---|---|---|
| `include` | `*` | `true` | 浏览器拒绝，带凭据不允许通配符 |
| `include` | 精确值 | `true` | 成功 |
| `include` | 精确值 | 缺失 | 请求发出，JS 读不到响应 |
| `omit` | `*` | 无 | 成功但不带 cookie |
| 任意 | 精确值 | `true` | 建议同时 `Vary: Origin` |

**cookie 前缀对照**：

| 前缀 | 浏览器强制要求 | 能否跨子域共享 |
|---|---|---|
| `__Host-` | `Secure`、`Path=/`、不设 `Domain`、来自 host-only | 不能 |
| `__Secure-` | 只需 `Secure`，可设 `Domain` | 能 |
| 普通名 | 无强制 | 能 |

**配置项的联动**：`SameSite` 调严（Strict）换来更强 CSRF 防护，代价是跨站回跳丢会话；调松（None）换来跨站携带，代价是依赖浏览器政策且必须全站 HTTPS。`Domain` 从 host-only 放宽到 `.example.com` 换来子域共享，代价是任一子域被攻破都能影响共享 cookie，且 `__Host-` 不可用。`Secure` 关掉能让本地 http 带上 cookie，代价是明文链路泄露凭据——本地开发应改用 dev proxy 而不是关 `Secure`。

---

## 6. 取舍分析与选型

```mermaid
flowchart TD
    Q1{"浏览器看到几个源?"} -->|"一个"| A1["同源 cookie 加 CSRF"]
    Q1 -->|"多个"| Q2{"这些域名同站吗?"}
    Q2 -->|"是子域"| A2["共享 Domain 加精确 CORS"]
    Q2 -->|"否跨站"| Q3{"能否加同源 BFF?"}
    Q3 -->|"能"| A3["BFF 换服务端凭据"]
    Q3 -->|"不能"| Q4{"是否多站点 SSO?"}
    Q4 -->|"是"| A4["OIDC 授权码加 PKCE"]
    Q4 -->|"否"| A5["Bearer 直连加安全存储"]
```

| 方案 | 理由 | 代价 | 选错的具体故障 |
|---|---|---|---|
| 同源 cookie | 浏览器自动带、JS 读不到、无 CORS | 要边缘收口、要做 CSRF | 漏 `Origin` 白名单时，代理透传的非法 Origin 被拒（见 [01](./01-本地代理链路与后端CORS机制.md)） |
| 共享 Domain + CORS | 子域拆分天然支持 | 多一套 CORS 维护、`__Host-` 不可用 | `Allow-Origin: *` 配 `credentials: include` → 全站接口读不到响应 |
| BFF 换票 | 跨站也只剩第一方会话，凭据不下发 | 多一跳、BFF 成为新单点 | BFF 会话缓存未失效 → 用户登出后旧请求仍可用 |
| OIDC / PKCE | 多站点共享身份、各站第一方会话 | 重定向链复杂、IdP 可用性关键 | IdP 会话误设 `Strict` → 每次 SSO 重新登录 |
| Bearer 直连 | 前后端彻底解耦、原生端复用同一套 | XSS 面、token 存储与吊销 | token 存 localStorage 且无短 TTL → XSS 直接窃取长期凭据 |
| `SameSite=None` 硬扛 | 改动最小 | 依赖浏览器第三方 cookie 政策 | 浏览器策略收紧后，某天开始所有跨站请求 401 |

**选型口诀**：能让浏览器只看到一个源，就别让 cookie 跨源；必须跨子域，就共享 `Domain` 配精确 CORS；一旦跨站，改用 BFF 或 OIDC，别指望第三方 cookie。

---

## 7. 业界对比（含来源）

| 出处 | 结论 | 适用性 |
|---|---|---|
| 来源：RFC 6265bis / MDN《Set-Cookie》（前缀与 `SameSite` 条目待复核） | `SameSite` 三档语义、`__Host-`/`__Secure-` 前缀的浏览器强制校验 | 全部 cookie 方案的基础 |
| 来源：MDN Web Docs《CORS》《Using server-sent events》 | 带凭据响应必须精确 `Allow-Origin`；`credentials` 决定是否发送 cookie | §4.2、§5 |
| 来源：OWASP Session Management / CSRF Cheat Sheet（具体条目待复核） | HttpOnly + Secure + SameSite + CSRF token 的组合防护 | §4.1、§4.2 |
| 来源：RFC 6749 / RFC 7636 / OIDC Core（rfc-editor.org 与 openid.net） | 授权码 + PKCE S256、state、回调域白名单 | §4.5 |
| 来源：Chrome Privacy Sandbox 第三方 cookie 与 CHIPS 文档、WebKit 跟踪防护说明（策略细节待复核） | 第三方 cookie 不可靠，分区 cookie 与 Storage Access API 是替代 | §4.3、§4.6 |
| 来源：业界 BFF 模式（Backend For Frontend，微服务架构实践；具体出处待复核） | 前端只与专属后端会话，外部调用由服务端凭据完成 | §4.3 |
| 来源：RFC 6750 §2.3（rfc-editor.org） | Bearer token 放 URI query 为 SHOULD NOT | 与 [02](./02-浏览器SSE请求认证方案与业界实践.md) 共用的判定 |

横向看两类生态：**服务端渲染 / 单体 Web 栈**（Rails、Django、Spring MVC）默认同源，会话 cookie 是唯一解，跨域只在少数子域场景出现；**前后端分离 + 微服务栈**（SPA + 独立网关 + 多个资源服务）则普遍采用「边缘同源反代 + 内部 Bearer/服务凭据」的混合形态——本项目正是后者：浏览器侧尽量收口成同源，内部服务之间用 JWKS 验签的 RS256 token 与内部令牌，互不共享浏览器 cookie。

---

## 8. 本项目现状：三种形态并存

| 形态 | 链路 | 凭据 | 归属类别 |
|---|---|---|---|
| dev 业务 REST | `https://localhost:5173` 经 Vite proxy `/api`、`/oauth`、`/user`、`/group`、`/call` → `127.0.0.1:3007` | `token` HttpOnly cookie + `csrfToken` + `X-CSRF-Token` 双提交 | §4.4 同域不同端口，用代理统一源 |
| dev AI 服务 | `http://localhost:3101/api` / `3102/api` 直连 | `/oauth/agent-token` 换 RS256 token，localStorage + Bearer + 后端 CORS 白名单 | §4.3 跨源 Bearer（同主机不同端口） |
| prod 全链路 | nginx `:80/:443` 同源分发 `/api`→biz、`/ws`→gateway、`/agent/`→`agent-rag-http:3101`、`/game/`→`agent-game-http:3102`、`/livekit/`、`/monitor/` | 业务 REST 仍用会话 cookie；AI 用 Bearer；内部用 `GATEWAY_INTERNAL_TOKEN` / `BILLING_INTERNAL_TOKEN` | §4.1 单体同源反代 |

关键实现事实：

- `web/vite.config.ts:31-78` 的注释直接给出了选型理由：「our-chat 后端走 HttpOnly cookie 鉴权，浏览器要带 cookie 必须同源，故必须 proxy；agent-server 用 Bearer header 鉴权，无 cookie 同源约束，前端直接打 + 后端 CORS 白名单」。这里「必须同源」是项目语境下的简化表述，精确说法是「让浏览器视角统一成一个源，从而同时避开 CORS 凭据模式、混合内容与 `SameSite` 跨站判定」。
- `web/.env.example` 的 `VITE_AGENT_API_BASE=http://localhost:3101/api`、`VITE_GAME_API_BASE=http://localhost:3102/api` 是 dev 直连；`docker/docker-compose.prod.yml` 构建期把它们派生为 `{WEB_PUBLIC_ORIGIN}/agent/api`、`{WEB_PUBLIC_ORIGIN}/game/api`，即生产重新收口为同源。
- `biz/internal/api/cookies.go` 写 `token`（`HttpOnly`、`SameSite=Strict`、`Secure` 由参数传入）与可读的 `csrfToken`；`biz/internal/api/middleware_auth.go` 的 `extractToken` 优先 `Authorization: Bearer`，回落 cookie，非 Bearer 路径才做 CSRF 双提交。
- `agent-core/auth.py` 与 game 侧同名模块只验 RS256/HS256 token，不读浏览器 cookie；跨服务身份锚点是 `(iss, sub)`（见相邻章节）。

**边界与待留意**：会话 cookie 用 `SameSite=Strict`，对本项目的同源链路是最强选择；但若将来引入跨站 SSO（§4.5），IdP 的会话 cookie 必须改成 `Lax`，否则跨站回跳不带会话，用户每次都要重新登录。`Strict` 还意味着从外部站点点链接跳回本站时，第一个请求不带 cookie，表现为「闪一下未登录」，刷新后恢复——这是取舍而非缺陷。另一个边界是 `biz` 的 `Origin` 白名单与浏览器 CORS 是两层独立机制，[01](./01-本地代理链路与后端CORS机制.md) 已实证；本篇不重复。

---

## 9. 踩坑案例（可复现）

### 9.1 「配了 `credentials: include`，还是全站 401」

触发：`https://app.foo.com` 调 `https://api.bar.com/api/me`：

```js
fetch('https://api.bar.com/api/me', { credentials: 'include' });
// 响应：Access-Control-Allow-Origin: *
//       Access-Control-Allow-Credentials: true
```

根因有两层：浏览器先因「带凭据响应不允许通配符 Origin」拒绝 JS 读响应；即使把 `*` 改成精确值，`app.foo.com` 与 `api.bar.com` 跨站，`SameSite=Lax` 的会话 cookie 根本没进请求头。后果：登录接口 200，业务接口全 401。排查：DevTools Network 看请求头有没有 `Cookie`、Console 看 CORS 报错、Application 看 cookie 的 `SameSite`/`Domain`。修复：按 §4.3 上 BFF 或 OIDC 换 Bearer；不要用 `SameSite=None` 硬扛。

### 9.2 「跨站 SSO 每次都要重新登录」

触发：RP `https://app.foo.com` 重定向到 IdP `https://login.idp.com`，IdP 会话 cookie 为 `sid=...; SameSite=Strict; Secure; HttpOnly`。浏览器判定这是跨站顶级导航，`Strict` 不带 `sid`，IdP 认为未登录，弹登录页；用户刚在另一个 RP 登录过也无效。

排查：在 IdP 域名下抓请求，确认 `Cookie: sid` 是否缺失；对照 `SameSite` 矩阵（§5）。修复：IdP 会话改 `Lax`（跨站顶级导航 GET 会带），同时保留 `state` + PKCE 防 CSRF；RP 自己的会话仍可用 `Strict`。

### 9.3 「`__Host-` cookie 写了却消失」

触发：子域拆分架构里想兼顾安全前缀与共享：

```
Set-Cookie: __Host-token=...; Domain=.example.com; Secure; HttpOnly; Path=/
```

根因：`__Host-` 前缀强制禁止 `Domain`，浏览器直接丢弃这枚 cookie；DevTools Application 里看不到任何报错。后果：`api.example.com` 永远收不到凭据。修复：单域名用 `__Host-` 且不设 `Domain`；跨子域共享改用普通名或 `__Secure-`。同类问题还有 `SameSite=None` 未配 `Secure` 被丢弃、`Secure` cookie 在本地 http 页面不发。

---

## 10. 跨运行时：Web / Native / 服务端

- **浏览器 Web**：cookie 自动携带、CORS、`SameSite`、第三方 cookie 策略全部生效，是本文全部约束的来源。
- **原生客户端（iOS/Android/桌面）**：没有 cookie jar 的自动匹配，也没有 CORS；用 Bearer token 存 Keychain/Keystore，可自由设置请求头；跨域只是普通网络请求。反向要求是证书校验与 token 安全存储。
- **WebView**：cookie 隔离策略依平台而异，第三方 cookie 限制更严；嵌入式登录页优先用系统浏览器或 OIDC 的 AppAuth 模式，不要在 WebView 里依赖第三方会话（具体平台行为待复核）。
- **服务端到服务端**：无浏览器策略，用 mTLS、OAuth client credentials、内部令牌；BFF 与资源服务之间就是这一类。
- **SSE / WebSocket**：浏览器长连接同样受本文约束，`EventSource` 不能设头时按 [02](./02-浏览器SSE请求认证方案与业界实践.md) 选 cookie 或一次性票据；WS 握手可带 cookie，但跨站时仍受 `SameSite` 与 `Origin` 校验限制。

---

## 11. ★ 关键理解点

- **核心机制**：cookie 自动携带 = 浏览器按 `Domain` / `Path` / `Secure` / `SameSite` 匹配后自动附加，与 `HttpOnly` 无关。六种架构的解法归根到底是两句话——要么**让浏览器只看到一个源**（同源反代 / BFF / dev proxy），要么**不依赖浏览器 cookie**（Bearer / OIDC / 服务凭据）。
- **反向理解（什么时候带不上）**：跨站子请求遇 `Lax/Strict`；`SameSite=None` 被第三方 cookie 策略拦；`Secure` cookie 走 http；`Domain` 写成 host-only 却要跨子域；跨源 `fetch` 漏 `credentials: 'include'`；CORS 用了通配符 `Allow-Origin`；`__Host-` 前缀配了 `Domain`。反过来，**同域不同端口 cookie 反而能带**（cookie 不区分端口），这点最容易误判。
- **边界与失效条件**：`HttpOnly` 防不住 CSRF（浏览器照样自动带），必须配 `SameSite` + CSRF 双提交；`Strict` 防跨站但破坏跨站 SSO 回跳；`None` 依赖浏览器政策不可靠；CORS 只约束浏览器，服务端的 `Origin` 白名单是另一层纵深防御（[01](./01-本地代理链路与后端CORS机制.md) 实证过代理透传 `Origin`）；JWT 自包含能跨源但无法即时吊销，且 XSS 面更大。
- **对比性理解**：同源（CORS 不触发、cookie 自动带）vs 同站跨源（cookie 可带、要精确 CORS）vs 跨站（cookie 带不上、要 BFF/OIDC）vs 同域不同端口（cookie 能带、要处理 CORS 与混合内容）——四种「不同域名」不是一回事。`HttpOnly`、`SameSite`、`Secure` 也各管一件事：前者防 JS 读，中者防跨站带，后者防明文发。

**按对象类型覆盖的理解维度**：本篇对象混合了五类——概念/术语（同源、同站、跨站、HttpOnly、SameSite、第三方 cookie：定义、反事实、怎么用、何时不用、底层实现、相似对比，见 §1）、协议/API（`Set-Cookie`、CORS 凭据模式、OIDC 授权码：契约、时序、异常、版本，见 §4、§5）、配置项（`Domain`/`Path`/`Secure`/`SameSite`/前缀/`credentials`：默认值、调严调松后果、与谁联动，见 §5）、业务流程（登录写凭据 → 携带 → 预检 → 网关 → 校验 → 异常：原子步骤链、分支、角色、同步异步，见 §2 环节表与 §3 全景图）、系统/组件（浏览器、nginx/Vite 代理、BFF、IdP、资源服务：职责边界、对外接口、依赖、生命周期、故障模式，见 §4、§8）。五类维度均已展开。

---

## 12. 自检

**概念题**（不查资料能答上来才算过）：

1. `HttpOnly` 到底防什么？它会影响浏览器自动携带 cookie 吗？
2. `app.example.com` → `api.example.com` 属于同源、同站跨源还是跨站？`SameSite=Lax` 的 cookie 会带吗？
3. `localhost:5173` → `localhost:3007`，cookie 能带吗？真正要处理的是什么？
4. 为什么 `Access-Control-Allow-Origin: *` 与 `credentials: 'include'` 不能共存？
5. 跨站 SSO 为什么不共享 cookie？IdP 会话该用 `Strict` 还是 `Lax`？
6. `__Host-` 前缀为什么不能设 `Domain`？跨子域共享时改用什么？
7. `SameSite=None; Secure` 解决什么问题，又为什么仍不可靠？
8. 本项目 dev 为什么对 biz 用代理、对 agent/game 用直连？

**手撕题**：给定三域名架构——前端 `https://app.foo.com`、API `https://api.bar.com`、IdP `https://login.idp.com`——设计完整的登录与调用方案：写出每个域的 `Set-Cookie` 属性；画出授权码 + PKCE 的跨站 SSO 时序（含 `state`、`nonce`、回调域白名单）；说明 `app.foo.com` 的 BFF 如何用服务端凭据调 `api.bar.com`；列出 CORS 响应头组合；再画出三条异常分支（跨站回跳丢会话、CORS 通配符被拒、IdP 换 `kid` 后下游 JWKS 缓存滞后导致 401）及其修复。

**通关标准**：能准确判断任意两个 URL 属于哪种域名关系，能说出对应的 cookie 携带结果与 CORS 要求，能在不依赖第三方 cookie 的前提下给出一套完整可落地的跨站认证架构，并能指出本项目三种并存形态各自的边界。
