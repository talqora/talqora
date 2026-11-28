# 会话 Token:HS256 与 HttpOnly Cookie 承载的主登录态

> 本文是前端三枚身份凭证系列之一,对应前端盘点里的第 1 枚:our-chat 会话 token。
> 结构约定:先补齐本主题必需的基础概念,再落到项目具体实现,最后给决策理由与利弊分析。
>
> 代码事实(2026-11):签发/写 cookie 在 `biz/internal/api/`(cookies.go、auth_routes.go、middleware_auth.go)与 `biz/internal/service/auth.go`;前端消费在 `web/src/utils/http.ts`、`web/src/hooks/useLogout.ts`。

---

## 1. 基础概念

### 1.1 Cookie 与它的六个安全属性

Cookie 是浏览器按"域名+路径"管理的一小块键值存储,服务器通过 `Set-Cookie` 响应头写入。它值不值得信任,完全取决于写入时挂的属性:

| 属性 | 作用 | 关掉会怎样 |
|---|---|---|
| `HttpOnly` | 禁止 JS 读取该 cookie | 关掉:任何注入页面的脚本(`document.cookie`)都能偷走登录态 |
| `SameSite` | 控制"跨站请求"是否携带该 cookie(Strict/Lax/None) | 关掉:别的站点发起请求也会自动带上它(CSRF 温床) |
| `Secure` | 只在 HTTPS 连接上传输 | 关掉:明文 HTTP 也能带,可被链路窃听 |
| `Path` | cookie 生效的路径范围 | `/` = 全站 |
| `Max-Age` | 存活秒数 | 不设 = 会话级,关浏览器即失效 |
| `Domain` | 生效的域名范围(默认仅当前域) | 设宽了会波及子域 |

★ 关键理解点:**Cookie 的"安全"不是它自带的,而是这些属性组合出来的**。同一个 `token=xxx` 字符串,配上 `HttpOnly+SameSite=Strict+Secure` 是可靠的登录载体,裸写则是攻击者的提款机。

### 1.2 JWT 与 HS256(对称签名)

JWT(JSON Web Token)是三段式字符串:`base64url(头).base64url(载荷).签名`。**载荷是明文的**,任何人解码中间段都能读到;安全性全在第三段签名——它保证"载荷没被篡改"。

- **HS256 = HMAC-SHA256 对称签名**:签名和验证用的是**同一把密钥**(secret)。谁持有 secret,谁就能伪造 token。
- 与之相对的是 RS256(非对称),详见本系列第三篇与《OAuth密钥对与JWKS》文档。
- HS256 的适用边界:**同一个服务自己签、自己验**(secret 不需要分发给别人)。secret 分发面一大,对称签名就失去意义。

### 1.3 存储介质对比:为什么"登录态"首选 HttpOnly Cookie

| 介质 | JS 可读 | 跨站自动携带 | 典型风险 |
|---|---|---|---|
| HttpOnly cookie | 否 | 视 SameSite 而定 | 需配 CSRF 防护(本系列第二篇) |
| localStorage | 是 | 否(手动加头) | XSS 直接窃取,无天然防护 |
| sessionStorage | 是 | 否 | 同上,且关标签页即失 |

结论先行:**"JS 绝不能碰的凭证"放 HttpOnly cookie;"JS 必须手动读写的凭证"才考虑 localStorage**。主登录态属于前者。

---

## 2. 项目具体实现

### 2.1 登录时签发与写 cookie

登录成功后,biz 用内部密钥做 HS256 签发会话 token(`service/auth.go`),随后 `SetAuthCookies` 一次写入两个 cookie(`cookies.go:31-50`):

```
Set-Cookie: token=<HS256 JWT>; Path=/; Max-Age=3600; HttpOnly; SameSite=Strict; [Secure]
Set-Cookie: csrfToken=<24字节随机hex>; Path=/; Max-Age=3600; SameSite=Strict; [Secure]
```

要点:
- 有效期两级:`SessionMaxAge = 3600`(默认 1 小时);勾选"记住我"时 `RememberMaxAge = 7 天`(`cookies.go:15-18`);
- `csrfToken` 与 `token` **同 Max-Age 写入,必然同时过期**(26-9-21 修复:避免 token 还在、csrf 已没,导致续签时 CSRF 校验误杀);
- 生产环境 `Secure=true`,本地开发 false。

### 2.2 每个请求怎么携带

前端不做任何手动操作——cookie 由浏览器按域名自动附加。axios 实例配置 `withCredentials: true`(`http.ts:46`),确保跨端口(Vite 代理)时也带 cookie。biz 中间件 `extractToken` 优先 `Authorization: Bearer`,回落到 cookie(`middleware_auth.go:23-31`)。

### 2.3 过期与续签(滑动过期)

会话 token 只有 1 小时,但用户不会 1 小时被踢一次——靠"滑动过期":

```mermaid
flowchart LR
    A[业务请求 401<br/>code=TOKEN_EXPIRED] --> B[调 /api/refresh<br/>带 CSRF 头]
    B --> C[biz 重签新 token<br/>写回 HttpOnly cookie]
    C --> D[并发请求排队重放]
```

- 前端响应拦截器识别 401 中的过期标记,先 `POST /api/refresh`(带 `X-CSRF-Token`,豁免 CSRF 双提交的全量校验逻辑见 `auth_routes.go:349-353`),成功后新 token 已写回 cookie,排队中的请求原样重放(`http.ts:61-87`),全程无感;
- 续签失败 → 跳 `/auth` 重新登录。

### 2.4 登出

`ClearAuthCookies`(`cookies.go:53-55`)对两个 cookie 写 `Max-Age=-1` 立即过期;前端 `useLogout.ts` 同时清 `persist:root`(Redux 持久化的用户资料等本地缓存)。

---

## 3. 决策理由(为什么是这套组合)

| 决策 | 理由 |
|---|---|
| 用 **JWT** 而非服务端 session | 连接层(:8090 gateway)与业务层(biz)可各自验签,不引入共享会话存储;横向扩容无会话黏滞 |
| 用 **HS256** 而非 RS256 | 会话 token 只在 our-chat 自己签、自己验,secret 不出进程,对称签名是最小实现;跨服务的信任才升级到 RS256(第三篇) |
| 放 **HttpOnly cookie** 而非 localStorage | 主登录态 JS 不应能读:HttpOnly 从机制上挡住 XSS 窃取,浏览器自动携带也免去前端拼头 |
| `SameSite=Strict` | 跨站请求一律不带 token,CSRF 的"自动携带"前提被直接掐断 |
| 双 cookie(token + csrfToken)同时写入 | 配套 CSRF 双提交(第二篇),且同过期避免校验误杀 |
| **1 小时 + 滑动续签** | 短 TTL 缩小被盗窗口;续签端点幂等、只写回 cookie,实现比"前端存 refresh token"简单 |

---

## 4. 利弊分析

**利:**
1. XSS 窃取被 HttpOnly 机制性阻断——脚本注入拿不到主登录态,这是相对 localStorage 的质变;
2. 浏览器自动携带,前端零心智负担,也不怕忘拼请求头;
3. 滑动续签无感,用户体感"永不过期",实际窗口始终 ≤1 小时;
4. 无状态验签,gateway/biz 多副本无共享状态。

**弊与缓解:**
1. **HS256 的 secret 泄露 = 伪造任意会话**。缓解:secret 只进环境变量、不进仓库,泄露后轮换即可全体失效(无状态换钥零成本);
2. **CSRF 面**:cookie 自动携带意味着"别人页面发起的请求也带着你的登录态"。缓解:双层防护——`SameSite=Strict` 掐携带 + csrfToken 双提交兜底(第二篇详述);
3. **HttpOnly 读不到 → 前端无法直接判断"是否已登录"**:需要专门的 `/auth/me` 类接口回传状态,或者用 csrfToken cookie 的**存在性**做粗糙判断;
4. **跨源不可用**:SameSite=Strict 意味着 web(:5173)请求 agent 服务(:3101)时这枚 cookie 不会被带上——这正是第三篇 agent token 存在的直接原因;
5. **不可撤销**(JWT 通病):1 小时内的 token 无法服务端踢出。缓解:短 TTL;要"立即踢人"需引入状态(如 token 版本号/黑名单),当前未做,属于已知取舍。

---

## 5. 关键理解点(四维)

- ★ **核心机制**:主登录态 = HS256 JWT + HttpOnly Cookie + 短 TTL 滑动续签。安全性由"签名防篡改 + HttpOnly 防窃取 + SameSite 防跨站携带"三层叠加,缺一层都会塌。
- ★ **反向理解**:什么情况下等于没有——① 生产忘开 `Secure`,HTTP 链路窃听即得 cookie;② `HttpOnly` 忘了写,任何 XSS 直接偷;③ secret 用默认值,攻击者可自签任意 token。
- ★ **边界与失效条件**:JWT 无状态 → 无法即时撤销(1 小时窗口);续签依赖 `/api/refresh` 可用,biz 挂了窗口到期即全站掉线;`csrfToken` 与 `token` 的"同过期"是续签链路成立的前提,改一个 Max-Age 必须两个一起改。
- ★ **对比性理解**:同一段 token 字符串,挂不同属性就是不同安全等级(1.1 的表格);HS256 vs RS256 的分水岭是"secret 要不要分发给别人"——本系统会话用前者、跨服务用后者,这是有意的分层,不是混用。
