# 浏览器 SSE 请求认证：业界方案与技术分析

> 本章版本：W3C/MDN 原生 `EventSource` API、RFC 6750 §2.3、RFC 9111 缓存语义、HTTP/2；项目侧 nginx 1.27、FastAPI、React 19。
> 本章目标：读完能回答 ① 为什么 SSE 的认证不能照搬普通 REST 请求；② 业界四种方案各自靠什么成立、代价是什么；③ 本项目现状的泄露面在哪、按什么顺序改。
> 本章定位：技术细节系列第二篇，只讨论「浏览器发起 SSE 长连接时如何携带并校验身份」。
> 与相邻章节的关系：dev/prod 链路与 CORS 的分层见 [本地代理链路与后端 CORS 机制](./01-本地代理链路与后端CORS机制.md)；agent token 本身的签发、存储与验签见 [Agent Token：RS256 跨服务令牌与 localStorage 承载](../身份校验/Agent-token-RS256跨服务令牌与localStorage.md)。本篇不重复令牌格式，只讨论它在 SSE 这条通道上怎么送出去。

浏览器打开一条 SSE（Server-Sent Events，服务器单向推送的 HTTP 长连接）时，本质上就是发了一个「一直不结束的 GET 请求」：服务端把水管接上，之后源源不断往里灌 `data:` 事件。问题就出在「这是一个 GET」上——普通 REST 请求把身份放在 `Authorization` 请求头里，而浏览器原生的 `EventSource` 不让你设置任何自定义请求头，只能给一个 URL 和一个 `withCredentials`。于是业界所有 SSE 认证方案，都是在回答同一个问题：**既然不能往头里塞东西，身份该放哪，才既让服务端认得出来，又不把凭据漏到日志、历史和别人的手里**。四种答案分别是：放进 HttpOnly cookie（让浏览器自动带）、不用 `EventSource` 改用 `fetch` 流式读取（重新拿到设置请求头的能力）、先换一张短命的一次性票据放进 URL、以及最省事也最不安全的直接把 access_token 拼进 query。本文把这四条路的完整链路、失效条件和踩坑全部展开，最后落到本项目的现状与改进顺序。

---

## 1. 概念扫盲：SSE 到底特殊在哪

| 层 | 组件 | 职责 | 与认证的关系 |
|---|---|---|---|
| 浏览器 API | `EventSource` / `fetch` | 发起并维持长连接 | 决定「能不能设置请求头」 |
| 传输 | HTTP/1.1 或 HTTP/2 + TLS | 承载 `text/event-stream` 流 | TLS 只保护传输，不保护 URL 被记录 |
| 边缘 | nginx / Vite proxy / BFF | 同源反代、缓冲控制、日志 | 决定 cookie 能不能自动带、URL 会不会进日志 |
| 资源服务 | rag-http / game-http | 校验凭据、推送事件 | 决定验一次还是验全程、断线怎么补 |
| 状态 | Redis / PG 事件表 | 票据状态、事件序号 | 决定重连后能否回放 |

**一句话边界**：本篇讨论的是「身份怎么送到服务端并被验证」，不讨论「事件内容怎么加密」——SSE 事件默认明文，保密性由 HTTPS 负责。

> 常见误区：「SSE 就是简化版 WebSocket，认证照抄 WebSocket 就行」。错。WebSocket 有独立握手，浏览器同样不能自定义头，但可以在连上后的**第一帧**里送 token；SSE 没有「第一帧」，只有一次 HTTP 请求，身份必须在那个请求里就带齐。另一个误区是「用了 HTTPS，URL 里的 token 就安全」：TLS 保护的是链路上不被窃听，挡不住浏览器历史、服务器 access log、`Referer` 头把 URL 当普通文本记下来。

**术语表**（正文首次出现时仍会给提醒式解释）：

| 术语 | 大白话 |
|---|---|
| SSE | 服务器单向推送的 HTTP 长连接，响应体是一串 `data:` 事件 |
| `EventSource` | 浏览器原生 SSE 客户端，只接受 URL 与 `withCredentials`，不能加请求头 |
| Bearer token | 「谁拿着谁可用」的令牌，通常放 `Authorization: Bearer` 头 |
| HttpOnly / SameSite | cookie 属性：前者让 JS 读不到，后者限制跨站携带 |
| BFF | Backend For Frontend，前端专属后端，负责同源收口与凭据转换 |
| capability URL | 把访问权限编码进 URL 本身的链接，如签名下载链接、一次性票据 |
| `Last-Event-ID` | 断线重连时浏览器回带的事件序号，服务端据此补发缺失事件 |
| JWKS | 公钥目录，资源服务用它本地验 RS256 签名 |
| watermark | 客户端记录「已处理到第几条」，用于补发与实时流去重 |

---

## 2. 为什么需要专门的认证设计

**反事实**：假设把普通 REST 的写法直接搬过来——

```js
// 普通请求：可以带头，一切正常
fetch('/api/runs/run-8801', { headers: { Authorization: `Bearer ${token}` } });

// SSE：原生 EventSource 没有 headers 选项，下面这行是无效代码
new EventSource('/api/runs/run-8801/stream', {
  headers: { Authorization: `Bearer ${token}` }, // 被忽略
});
```

结果是连接建立了，但服务端 `_extract_token` 读不到 `Authorization`，返回 401；而 `EventSource` 对非 2xx 响应不会给你一个可读取的状态码，只是触发 `error` 并停止，页面表现为「进度条永远转」。为了让连接能通，最常见的临时做法就是把 token 拼进 URL——风险就是从这一步开始引入的。

| 痛点 | 具体表现 |
|---|---|
| 请求头不可用 | `EventSource` 只能 GET，不能带头、不能带 body |
| 长连接生命周期 | 凭据只在建连时校验一次，连接存活 15 分钟期间 token 可能已过期 |
| 断线重连 | 浏览器自动重连，`Last-Event-ID` 要带回，凭据也要重新有效 |
| 泄露面 | URL 会进 access log、历史、`Referer`、APM、截图、分享 |
| 状态可观测 | 原生 API 拿不到 401/403 状态码，业务层难以区分「没登录」与「服务挂了」 |

**本文要覆盖的全部流程环节**（先系统枚举，再逐节展开，避免读者把某一张粗图当成全貌）：

| 环节 | 内容 | 展开位置 |
|---|---|---|
| ① 凭据获取 | 会话 cookie / 令牌铸造 / 换一次性票据 | §3.1–§3.3 |
| ② 建连与传递 | 请求头、cookie、URL 参数三种载体 | §3、§3.5 |
| ③ 服务端校验 | 验签、`Origin`、`aud`、票据一次消费 | §3.5、§4 |
| ④ 传输中 | 凭据过期、心跳、代理缓冲、事件扇出 | §3.5、§4 |
| ⑤ 断线重连 | 指数退避、`Last-Event-ID`、事件补发、watermark 去重 | §3.5、§4 |
| ⑥ 关闭 | 终态事件、服务端主动关闭、客户端重建 | §3.5 |
| ⑦ 异常 | 401/403/402、缓冲、日志泄露、`Referer` | §7 |
| ⑧ 未展开 | TLS 握手细节、HTTP/2 流控与连接数、浏览器 `EventSource` 内部重试算法的逐版本差异 | 本文只做定性说明，不展开 |

---

## 3. 核心机制：四条链路的完整逻辑

下面是全景总览图，覆盖主流程（建连 → 校验 → 订阅 → 推送 → 终态）、三种方案分支、异常分支（401、断线、凭据过期）与缓存/状态（票据存 Redis、事件序号补发、日志防护）。

```mermaid
flowchart TD
    START["浏览器订阅事件流"] --> CAP{"载体能设请求头?"}
    CAP -->|"能 fetch"| B1["fetch 加 Authorization 头"]
    CAP -->|"不能 EventSource"| C1{"是否同源会话?"}
    C1 -->|"是"| C2["HttpOnly cookie 自动携带"]
    C1 -->|"否"| C3["先换一次性 ticket"]
    C3 --> C4["ticket 存 Redis 短 TTL"]
    C4 --> C5["ticket 拼进 SSE URL"]
    C2 --> GW["nginx 同源反代"]
    B1 --> GW
    C5 --> GW
    GW --> AUTH["服务端校验凭据"]
    AUTH --> OK{"校验通过?"}
    OK -->|"否 401"| REJECT["拒绝并关闭连接"]
    OK -->|"是"| SUB["订阅 Redis 事件频道"]
    SUB --> CACHE["按序号补发历史事件"]
    CACHE --> STREAM["SSE 持续推送"]
    STREAM --> FAIL{"断线或凭据将过期?"}
    FAIL -->|"断线"| RETRY["指数退避重连"]
    RETRY --> LAST["带 Last-Event-ID 补发"]
    LAST --> STREAM
    FAIL -->|"凭据过期"| CLOSE["服务端主动关闭"]
    CLOSE --> REMINT["重铸凭据后重建连接"]
    REMINT --> AUTH
    STREAM --> TERM["终态事件收尾"]
    STREAM -.->|"泄露面"| LOG["日志与 Referer 防护"]
```

### 3.1 方案 A：同源 HttpOnly cookie（BFF 收口）

**动机**：既然浏览器不能加头，就让浏览器「什么都不用加」——cookie 由浏览器按域名自动附带，凭据根本不经过 JS，也不进 URL。

```mermaid
sequenceDiagram
    autonumber
    participant W as 浏览器
    participant N as nginx BFF
    participant A as SSE 服务
    W->>N: GET /stream 同源
    N->>N: 读 HttpOnly cookie
    N->>A: 转发并注入身份
    A->>A: 校验会话与 Origin
    A-->>W: text/event-stream 事件
    W->>N: 断线重连带 Last-Event-ID
    N->>A: 转发事件偏移
    A-->>W: 补发缺失事件
```

原子步骤：

1. 浏览器 `GET https://host/agent/api/runs/run-8801/stream`，同源，浏览器自动附 `Cookie: token=...`（`HttpOnly; Secure; SameSite=Lax`）。
2. nginx 同源反代 `location /agent/` → `agent-rag-http:3101`，`proxy_buffering off`、长 `proxy_read_timeout`。
3. BFF 或网关校验会话（`HS256` 或查会话表），把用户身份以内部可信头或上下文传给 SSE 服务；**上游不直接暴露给浏览器**。
4. SSE 服务校验 `Origin`（防跨站读流），订阅 Redis 频道，按 `Last-Event-ID` 从 PG 事件表补发，再转实时流。
5. 断线时浏览器自动重连并回带 `Last-Event-ID`，cookie 仍在，无需业务参与。

**必须补的防护**：SSE 是 GET，跨站页面也能用 `EventSource` 打开你的 URL 读事件（CSRF 的读形态），所以 `Origin` 白名单校验与 `SameSite` 缺一不可；跨域场景要 `withCredentials: true` 且服务端 `Access-Control-Allow-Origin` 必须是精确值、配 `Access-Control-Allow-Credentials: true`，不能写 `*`。

**代价**：需要同源或 BFF 收口；引入 cookie 的 CSRF 面；跨域直连架构（本项目 dev 就是 `http://localhost:3101/api` 直连）用不了。链路与 CORS 的分层原因见 [本地代理链路与后端 CORS 机制](./01-本地代理链路与后端CORS机制.md)。

### 3.2 方案 B：`fetch` + `ReadableStream`（现代 AI 流式接口主流）

**动机**：`EventSource` 的限制来自那个 API，不来自 HTTP。用 `fetch` 发同一个 GET，读 `response.body.getReader()`，自己解析 `data:` 帧，就能重新拿回设置请求头、读取状态码、`AbortController` 中断的能力。

原子步骤：

1. `fetch('/agent/api/runs/run-8801/stream', { headers: { Authorization: 'Bearer <JWT>' }, signal })`。
2. 检查 `response.status` 与 `Content-Type: text/event-stream`；401 时可显式重铸 token 再重试，而不是静默失败。
3. 用 `TextDecoder` 增量解码 `reader.read()`，按空行切帧，解析 `id:` / `event:` / `data:` / `retry:`。
4. 断线时自己实现指数退避，并在重连请求里手动带 `Last-Event-ID: 42`（`fetch` 不会像 `EventSource` 那样自动带）。
5. 收到终态事件或组件卸载时 `controller.abort()`，关闭流。

**代价**：要自己实现重连、退避、帧解析、UTF-8 边界、心跳超时；社区库 `@microsoft/fetch-event-source` 把这些封装掉，还支持 POST 与请求体（来源：该库 README 与社区实践；其 `Last-Event-ID` 自动处理行为待复核）。**选错的代价**：若只写「一次 fetch」而不做重连与补发，网络抖动后进度条会停在半截，且没有 `Last-Event-ID` 就丢事件。

### 3.3 方案 C：一次性短命 ticket（必须保留 `EventSource`/`iframe` 时）

**动机**：`iframe` 的 `src`、`<img>`、原生 `EventSource` 都设不了头，但又不该把长期有效的 access_token 放进 URL。折中是「先用一次正常带头的请求换一张能力受限的短命票据」。

贯穿全文的具体例子：用户 `userId=10301` 要订阅 `runId=run-8801` 的生成进度，AT 有效期 `900s`，`kid=k1`。

```mermaid
sequenceDiagram
    autonumber
    participant W as 浏览器
    participant A as SSE 服务
    participant R as Redis
    W->>A: POST /tickets 带 Authorization
    A->>A: 验签得到用户 10301
    A->>R: 存 tk_9f3c 绑定 run-8801
    A-->>W: tk_9f3c 有效 30 秒
    W->>A: EventSource URL 带 tk_9f3c
    A->>R: 校验并一次消费
    R-->>A: 返回用户与资源
    A-->>W: SSE 事件流
    A->>A: 30 秒后票据失效
```

原子步骤与契约：

| 步骤 | 输入 | 动作 | 输出 |
|---|---|---|---|
| 换票 | `POST /tickets` + `Authorization: Bearer` | 验 RS256/JWKS、读 `sub=10301`、校验对 `run-8801` 有权 | `{"ticket":"tk_9f3c","expires_in":30}` |
| 存票 | `tk_9f3c` | Redis `SET ticket:tk_9f3c <user,run> EX 30 NX` | 一次性状态 |
| 建连 | `EventSource('/stream?ticket=tk_9f3c&run=run-8801')` | 浏览器拼 URL | 长连接 |
| 消费 | `tk_9f3c` | 服务端 `GETDEL`，校验 `run` 与 URL 一致 | 用户身份 |
| 拒绝 | 票据不存在/过期/资源不匹配 | 401 + 关闭 | 业务层可观测错误 |

**关键**：票据必须绑定具体资源（这里是 `run-8801`）、一次消费、TTL 远小于 AT；即使整条 URL 落进 nginx access log，30 秒后也是一张废票，且拿它调不了别的 API。这就是 capability URL 的思路（来源：AWS S3 presigned URL 等签名链接实践；把它用于 SSE 的类比是本文推论，待复核）。

### 3.4 方案 D：把 access_token 直接拼进 query（规范允许但不推荐）

RFC 6750 §2.3 把 URI query parameter 列为 Bearer token 三种传递方式之一，同时明确 **SHOULD NOT**：只有在无法用 `Authorization` 头或请求体时才允许，并点名「URL 很可能被记录」的安全弱点（来源：rfc-editor.org/rfc/rfc6750#section-2.3）。它成立的前提只有一条：`EventSource` 设不了头，而架构里既没有同源 cookie 也没有换票端点。

泄露面是确定的：URL 会被 nginx 默认 `combined` 日志格式的 `$request` 完整记录、进浏览器历史与地址栏、可能出现在 `Referer`、被 APM/错误上报采集、被用户复制分享。HTTPS 只解决链路窃听，不解决这些。**它唯一的安全优势**是不被浏览器自动携带，因此不引入 CSRF。

### 3.5 SSE 特有的认证生命周期（四种方案共同要处理）

「验一次」不等于「保全程」，这是 SSE 与普通 REST 最大的差别：

| 环节 | 必须回答的问题 | 业界做法 |
|---|---|---|
| 建连时 | 凭据从哪个载体取，优先级如何 | 头 > cookie > query；服务端显式定义优先级 |
| 传输中 | 连接活 15 分钟，token 中途过期怎么办 | 服务端在 `exp` 前发控制事件让客户端重建，或直接关闭连接；客户端重连时重铸凭据 |
| 401/403 | 原生 `EventSource` 拿不到状态码 | 业务层 `onerror` 里主动重铸并重建；或改用方案 B 拿到状态码 |
| 断线重连 | 事件丢了怎么办 | `Last-Event-ID` / `?lastEventId=` 回带，按事件序号从 PG 补发，watermark 去重 |
| 代理 | 事件被缓冲怎么办 | `proxy_buffering off`、`X-Accel-Buffering: no`、`ping` 间隔小于 `proxy_read_timeout` |
| 缓存 | 带凭据的响应被缓存 | `Cache-Control: no-store`、敏感响应 `private` |
| 关闭 | 何时收尾 | 终态事件 `run_completed`/`run_failed` 后关闭；客户端组件卸载 `es.close()` |

### 3.6 关键 API/概念语义对照

| 概念 | 容易混淆的语义 | 实际行为 |
|---|---|---|
| `EventSource.withCredentials` | 以为是「带 token」 | 只控制跨源请求是否带 cookie，不能带任意头 |
| `Authorization: Bearer` | 以为是浏览器自动加 | 必须 fetch/axios 手动设置；`EventSource` 完全用不了 |
| `Last-Event-ID` | 以为是业务字段 | 浏览器重连自动回带的 HTTP 头；`fetch` 方案要手动带 |
| `Cache-Control: no-cache` | 以为等于不缓存 | 允许存储但每次要校验；防凭据落盘应写 `no-store` |
| `SameSite=Lax` | 以为挡住所有跨站 | 跨站顶级导航 GET 仍会带 cookie，所以还要校验 `Origin` |
| `Access-Control-Allow-Credentials` | 以为配 `*` 也行 | 带凭据的跨源响应必须精确 `Origin`，通配符非法 |
| `kid` | 以为是用户 id | JWKS 里公钥的编号；换钥期间下游缓存滞后会导致验签失败 |

---

## 4. 取舍分析与选型

```mermaid
flowchart TD
    Q1{"前端与 SSE 服务同源?"} -->|"是"| A1["同源 HttpOnly cookie"]
    Q1 -->|"否"| Q2{"能改造成 fetch 流?"}
    Q2 -->|"能"| A2["fetch-stream 带头"]
    Q2 -->|"不能"| Q3{"必须保留 EventSource?"}
    Q3 -->|"是"| A3["一次性 ticket"]
    Q3 -->|"否"| A4["改用 WebSocket"]
```

| 方案 | 选它的理由 | 代价 | 选错的具体故障现象 |
|---|---|---|---|
| A cookie | 凭据不进 JS、不进 URL、浏览器自动带、重连天然可用 | 要同源/BFF；引入 CSRF 读风险；跨域直连架构改不动 | 后端没校验 `Origin`，第三方页面用 `EventSource` 静默读取用户事件流 |
| B fetch-stream | 能带 `Authorization`、能读 401、能 POST、能主动中断 | 自己实现重连/解析/退避 | 只发一次 `fetch` 不做 `Last-Event-ID`，网络抖动后进度停在 `sequenceNo=41`，且无报错 |
| C ticket | 兼容 `EventSource`/`iframe`，泄露窗口极小、票据不可复用 | 多一次往返；服务端要存状态；票据与资源绑定要严格 | 票据不绑定 `runId`，拿到 `tk_9f3c` 的人能订阅别人的 `run-9902` |
| D query token | 零改动、任何载体都能用 | 泄露面最大、JWT 无法即时吊销 | nginx access log 出现 `?access_token=eyJ...`，日志平台可检索到 15 分钟内有效的令牌 |
| WebSocket | 双向、可首帧认证 | 协议与运维复杂度高，服务端要换整套连接层 | 为单向进度流引入双向连接，连接数与心跳成本翻倍 |

**选型口诀**：同源优先 cookie，跨域优先 fetch-stream，无法设头才换票，长期令牌永不进 URL。

---

## 5. 业界对比（含来源）

| 出处 | 结论 | 在本主题的适用性 |
|---|---|---|
| 来源：MDN Web Docs《Using server-sent events》 | `EventSource` 只发 GET、不能设自定义头、断线自动重连并回带 `Last-Event-ID` | 全部方案的约束起点 |
| 来源：RFC 6750 §2.3（rfc-editor.org/rfc/rfc6750#section-2.3） | URI query parameter 传 Bearer token 为 SHOULD NOT，理由是 URL 极易被记录 | 判定方案 D 性质的直接依据 |
| 来源：RFC 6750 §2.1 / OWASP 会话管理指南（具体条目待复核） | `Authorization` 头是首选；cookie 需 HttpOnly/Secure/SameSite 与 CSRF 防护 | 方案 A、B 的规范依据 |
| 来源：`@microsoft/fetch-event-source` 项目 README 与社区实践文章（库行为待复核） | 用 `fetch` 实现 SSE，支持 POST、自定义头、状态码与 `AbortController` | 方案 B 的代表实现；AI 流式接口常见选择 |
| 来源：AWS S3 presigned URL 等签名链接实践（类比推论，待复核） | 把权限编码进短命、绑定资源的 URL | 方案 C 的设计原型 |
| 来源：RFC 9113 / MDN HTTP/2（定性结论，量化数字待复核） | HTTP/2 多路复用缓解同域连接数限制，SSE 长连接不再独占一条 TCP | 说明为何 SSE 长连接在现代栈可用；具体并发数字本文不展开 |
| 来源：RFC 9111（缓存语义） | `no-store` 才禁止存储，`no-cache` 只是每次校验 | 带凭据响应头的正确写法 |

横向看两类生态：**传统 Web 会话栈**（Rails/Django/Spring Session + 同源反代）天然选方案 A，因为会话 cookie 已经在，SSE 只是又一个同源 GET；**前后端分离 + JWT 栈**（跨域 SPA、移动端同接口、AI 流式接口）更常选方案 B，因为凭据体系本来就是 Bearer，`fetch` 流可以复用同一套拦截器。方案 C 是这两类栈在遇到 `iframe`/原生 `EventSource` 时的共同补丁，方案 D 则是没做前三者时的兜底。

---

## 6. 本项目现状与差距

**链路事实**（`agent token` 的签发与存储见 [Agent Token：RS256 跨服务令牌与 localStorage 承载](../身份校验/Agent-token-RS256跨服务令牌与localStorage.md)）：

- 前端：`web/src/views/agentView/api.ts:225-235` 的 `streamRun`、`web/src/views/gameView/gameApi.ts:185-194` 的 `streamGameRun` 用 `new EventSource(url, { withCredentials: false })`，把 `access_token` 拼进 URL；`gameApi.ts:128-137` 的 iframe 试玩 URL 同理。
- 服务端：`apps/rag-server/src/rag_server/deps.py:44-52` 与 game 侧同名文件的 `_extract_token` 优先读 `Authorization: Bearer`，回落 `?access_token=`，再交给 `JwtVerifier` 验 RS256/JWKS。
- 反代：生产 nginx `/agent/`、`/game/` 同源反代并 `proxy_buffering off`；dev 是 `http://localhost:3101/api` / `3102` 跨源直连 + CORS（链路分层见 [本地代理链路与后端 CORS 机制](./01-本地代理链路与后端CORS机制.md)）。
- 流语义：`apps/rag-server/src/rag_server/modules/runs/router.py` 支持 `Last-Event-ID`（或 `?lastEventId=`）补发、先订阅后补发、watermark 去重、终态收尾；响应头 `X-Accel-Buffering: no`、`Cache-Control: no-cache`、`ping=15`。
- 凭据：AT 默认 `OAUTH_AT_TTL_SEC=900`，前端提前 30s 重铸。

**已有缓解**：短 TTL + 提前重铸；iframe URL 注释明确「仅限本人页面内使用，严禁直接分享」；对外分享走不带任何凭据的公开链接（服务端高熵令牌、免登录、IP 限流、可撤销）；生产 CORS 留空拒绝跨源；SSE 关闭代理缓冲。

**未覆盖的差距**：

| 差距 | 证据 | 影响 |
|---|---|---|
| 日志未脱敏 | `docker/` 内无自定义 `log_format` / `access_log`，nginx 默认 `combined` 记录完整 `$request` | 带 token 的 URL 明文进日志 |
| 无 `Referrer-Policy` / CSP | `docker/` 内无相关配置 | 外链跳转或资源加载可能带出来源 URL |
| 响应缓存头偏弱 | `Cache-Control: no-cache` 而非 `no-store` | 敏感流响应有被存储的可能 |
| token 在 localStorage | 相邻章节已说明是跨源直连的有意取舍 | XSS 可直接读出并拼出带 token 的 URL |
| 401 语义不可观测 | 原生 `EventSource` 不暴露状态码 | 换钥缓存滞后或 token 过期时表现为「一直转」 |

按第 4 节的口诀，本项目属于「跨域 + 已有 Bearer 体系」，最贴合的是方案 B；保留原生 `EventSource` 的场景则应升级到方案 C。

---

## 7. 踩坑案例（可复现）

### 7.1 「日志平台里能搜到明文 JWT」

触发：一次正常的进度订阅。

```
GET /agent/api/runs/run-8801/stream?access_token=eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0...
Host: tujiang.tech
```

根因：nginx 默认 `combined` 日志格式的 `$request` 含完整 query；仓库内没有自定义 `log_format` 去掉 `$args`，也没有对该路径关日志。后果：任何能读日志的人都能拿到 `kid=k1` 签发的、`exp` 内有效的 Bearer token，直接调 `/api/chat` 等接口。

排查：`grep -n 'access_token' /var/log/nginx/access.log`；同时检查日志采集链路是否把 URL 作为字段上报。修复：自定义 `log_format` 剔除/打码 `$args`，或对 `/agent/`、`/game/` 的流路径 `access_log off`；再加 `Referrer-Policy: no-referrer`。

### 7.2 「换钥后进度条永远转」

触发：IdP 换 `OAUTH_ACTIVE_KID`，下游 `PyJWKClient(cache_keys=True)` 仍缓存旧公钥（服务端 JWKS `max-age=600` 又放大了窗口），SSE 连接带着新 `kid` 的 token 重连被判 401。

根因：原生 `EventSource` 对非 2xx 只触发 `error`，业务代码 `onError` 里没有「重铸 token + 重建连接」逻辑，也没有状态码可判断是 401 还是 500。后果：前端停在最后一个事件，不报错也不结束。

排查：Network 面板看该流的状态码与 `Content-Type`；对照 `Downlink`/鉴权失败指标。修复：`onerror` 里 `refreshAgentToken()` 后 `es.close()` 并重建；或改方案 B 直接读状态码重试；同时补上「未知 kid 时强制刷新 JWKS」。

### 7.3 「iframe 链接被转发出去，别人免登录看到了作品」

触发：用户从开发者工具复制 `gamePlayUrl(8801)` 生成的 `.../sessions/8801/play?access_token=...` 发给同事。

根因：把长期凭据编码进可被复制的 URL；`gameApi.ts:130` 的注释只是约定，不能阻止复制。后果：对方在 900 秒内拥有该用户的完整 agent 权限（不止看这一个作品）。

排查：检查分享按钮是否复制了带 `access_token` 的地址；检查 `createGameShare` 返回的 `shareUrl` 是否含凭据。修复（项目已采用的思路）：分享只发不带凭据的公开链接，服务端用独立的高熵 share token + IP 限流 + 撤销；把试玩 URL 再升级为方案 C 的 30 秒一次性票据，把「复制泄露」彻底变成废票。

---

## 8. 改进路线与验收

| 优先级 | 动作 | 解决的问题 |
|---|---|---|
| 必做（配置） | nginx `log_format` 剔除 `$args`；`Referrer-Policy: no-referrer`；带凭据响应改 `Cache-Control: no-store`；确认 APM 不采 query | 堵住日志、Referer、缓存三条泄露 |
| 必做（客户端） | `onerror` 中重铸凭据并重建连接；换钥时强制刷新 JWKS | 解决 401 静默失败 |
| 中期 | 新增 `POST /tickets` 换票端点：绑定 `runId`/`sessionId`、TTL 30s、Redis `GETDEL` 一次消费；`EventSource`/iframe 改带 `ticket` | 让 URL 里只剩废票 |
| 彻底 | `streamRun`/`streamGameRun` 改 `fetch` + `ReadableStream`（可带头、可读 401、可 `AbortController`、手动 `Last-Event-ID`）；或 prod 走同源 HttpOnly cookie + `Origin` 校验 | 凭据彻底离开 URL |

**验收清单**：抓一次完整订阅，确认 access log 无 token 字段；断网重连后事件序号连续无重复；换钥窗口内不出现「一直转」；分享链接不含任何凭据；`curl -I` 确认 `Cache-Control: no-store` 与 `Referrer-Policy` 生效。

**跨运行时差异**（本节适用）：原生客户端（iOS/Android/CLI）可以直接设置请求头，没有浏览器历史、`Referer`、同源策略，方案 B 是默认解；服务端到服务端用 mTLS 或服务端凭据，不涉及 URL；浏览器 Web 独有的问题是 cookie 自动携带、CORS 预检、HTTP/1.1 同域连接数、`EventSource` 不能设头。移动端 WebView 还要额外处理后台切前台时连接被系统挂起，重连必须依赖 `Last-Event-ID` 补发。

---

## 9. ★ 关键理解点

- **核心机制**：所有方案都在解决同一个能力缺口——`EventSource` 不能设请求头。cookie 靠浏览器自动带，fetch-stream 靠换一个能设头的 API，ticket 靠把「长期凭据」换成「短期能力」，query token 靠直接放弃这个约束。判断一个方案好不好，先看它有没有让凭据离开 URL。
- **反向理解（怎样会失效）**：cookie 方案在跨域直连架构里根本带不上，且没有 `Origin` 校验时会被跨站读流；fetch-stream 不做重连与 `Last-Event-ID` 就丢事件；ticket 不绑定资源、不一次消费就退化成「换个名字的长期 token」；query token 即使有 HTTPS、即使 TTL 只有 15 分钟，也挡不住日志与复制。反过来，query token 不引入 CSRF，这是它唯一的安全优势。
- **边界与失效条件**：SSE 只在建连时验一次凭据，连接存活期间过期不会自动断开，必须靠控制事件或主动关闭；JWT 无法即时吊销，缩短 TTL 是最有效的兜底；`Cache-Control: no-cache` 不等于不存储；`SameSite=Lax` 不等于挡住所有跨站；JWKS 缓存与 `kid` 轮换会造成窗口期 401。
- **对比性理解**：同样是「URL 里带东西」，方案 C 带的是绑定资源、30 秒、一次消费的票据，方案 D 带的是能调用全部 API、900 秒有效的 Bearer token——前者泄露是一张废票，后者泄露是完整身份。同样是「不进 URL」，cookie 由浏览器自动带（有 CSRF 面、JS 读不到），`Authorization` 头由业务代码手动加（无 CSRF 面、JS 能读）——两者不是一回事。

**按对象类型覆盖的理解维度**：本篇对象混合了四类——协议/API（SSE、`EventSource`、RFC 6750：契约字段、时序、异常、版本演进，见 §1、§3.6）、机制（四种认证方案：输入输出、原子步骤、动机、边界、性能特征，见 §3、§4）、业务流程（建连到终态的生命周期：原子步骤链、分支、异常、重试、参与角色、同步异步，见 §2 的环节表与 §3.5）、配置项（cookie 属性、`Cache-Control`、`Referrer-Policy`、TTL、`proxy_*`：含义、默认值、调大调小的后果、与谁联动，见 §3.6、§8）。四类维度均已展开。

---

## 10. 自检

**概念题**（不查资料能答上来才算过）：

1. 为什么 `EventSource` 不能像 `fetch` 一样加 `Authorization` 头？`withCredentials` 到底控制什么？
2. 四种方案里哪几种让凭据进了 URL？进了 URL 之后，HTTPS 能挡住哪些泄露、挡不住哪些？
3. 一次性 ticket 必须同时满足哪三个条件才不会退化成长期 token？
4. 连接建立时验签通过，为什么 15 分钟后仍可能出问题？该怎么处理？
5. `Cache-Control: no-cache` 与 `no-store` 的区别是什么？SSE 响应该用哪个？
6. 断线重连时 `Last-Event-ID` 由谁带回？换成 `fetch` 方案后谁负责？
7. 同源 cookie 方案为什么仍要校验 `Origin`？

**手撕题**：设计一个 `POST /tickets` 的契约与服务端实现，要求：Bearer 验签得到 `userId=10301`；票据绑定 `runId=run-8801`；Redis 存储结构、TTL、一次消费的原子命令；SSE 端点如何校验票据与 URL 资源一致；票据过期后浏览器自动重连会发生什么、客户端该怎么处理；nginx 日志与 `Referrer-Policy` 怎么配。画出包含 401、票据复用、断线补发三条异常分支的时序图。

**通关标准**：能说清「为什么 SSL 不能救 URL 里的 token」，能在不引入长期凭据进 URL 的前提下给出一条完整可落地的 SSE 认证链路，并能指出项目现状里至少三处未覆盖的泄露面及对应修复。
