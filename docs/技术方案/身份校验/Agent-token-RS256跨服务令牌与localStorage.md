# Agent Token:RS256 跨服务令牌与 localStorage 承载

> 本系列之三(重点篇)。agent token 是"前端三枚凭证"里唯一**跨信任域**的一枚:由 our-chat(biz)签发、
> 给 agent-server(rag/game 两个微服务)验签。它不在 cookie,在 localStorage——这是有意为之,也是本文要讲透的决策。
> 基础概念部分假设读者已读系列第一篇(HS256/JWT/cookie 属性),必要时回看。
>
> 代码事实(2026-11):铸造端 `biz/internal/oauth/handlers.go:738-766`、`tokens.go:80-94`;前端 `web/src/views/agentView/agentAuth.ts`、`agentView/api.ts`、`gameView/gameApi.ts`;验签端 `packages/agent-core/src/agent_core/auth.py`、`federated.py`。

---

## 1. 基础概念

### 1.1 微服务的信任问题:两个服务不认识对方

rag/game 是独立进程、独立数据库,与 our-chat 不同源(web :5173 / biz :3007 / agent :3101/:3102)。当 web 面板要调 agent 接口时,agent 需要回答"当前是哪个用户"。

三条路:
- agent 自己再登录一次 → 双账号体系,体验割裂;
- 把用户 id 放请求参数 → 完全可伪造,零安全;
- **由 biz 签一枚"agent 专用的令牌"**,agent 验签后信它 → 本文方案。

### 1.2 RS256 与 JWKS(一句话回顾)

RS256 = RSA 私钥签名 + 公钥验签。公钥经 `/.well-known/jwks.json` 公开分发,agent 服务本地验签,**biz 不参与每次验证**。密钥对与 JWKS 的完整链路见《OAuth密钥对与JWKS-签发验签链路与完整格式》。

### 1.3 为什么 cookie 跨不过去:SameSite 与跨源直连

web 请求 agent 属于**跨源**。会话 cookie 带 `SameSite=Strict`,跨站/跨源场景浏览器不会附加它;就算放宽成 None,agent 与 web 不同域也配不了 cookie 的 Domain。而 agent 接口是 **CORS 直连**(fetch + 手动 `Authorization` 头),不是同源代理。于是:

> 跨源 + 手动加头 → 凭证必须**前端可读可写** → 只能落在 localStorage(或内存),cookie 出局。

### 1.4 BFF 令牌交换模式

"拿已登录会话换一枚下游专用令牌"叫 token exchange(令牌交换)。我们的实现是 **BFF 式**:web 自己的后端(biz)充当首方,前端带着会话 cookie 调 biz 的 `/oauth/agent-token`,biz 验会话后签出 agent 令牌。对比标准 OAuth 授权码(要跳转、要 consent 页),BFF 模式因为"首方自家人"而免掉重定向与用户确认。

---

## 2. 项目具体实现

### 2.1 铸造(前端发起,biz 签发)

`agentAuth.ts:34-55` 的 `mint()`:

1. `POST {SERVER_ORIGIN}/oauth/agent-token`,带会话 cookie(`credentials: include`)+ `X-CSRF-Token`(csrfToken cookie 回填);
2. biz(`handlers.go:738-766`)先 HS256 验会话 cookie 得 `userID`,再 `SignAccessToken`(`tokens.go:80-94`)用 **RS256 私钥**签出(claims 每个字段的来源见《OAuth密钥对》文档 §3.3):

```
{ iss: "http://localhost:3007", sub: "10345",
  aud: ["agent-server"], scope: "agent-server",
  client_id: "our-chat-web", iat/exp: 7200s, jti: "at-..." }
```

3. 响应 `{ access_token, token_type, expires_in }`。

### 2.2 存储:localStorage + 内存失效时刻

`api.ts` 的 `setToken` 写 `localStorage['agentServer.token']`;`agentAuth.ts:23,53` 把失效时刻 `expiresAtMs` 存**内存变量**(不进 JWT 解析,免引依赖;刷新丢失会触发一次无害重铸)。rag 与 game **共用同一枚 token**(同信任域,gameApi 直接复用 `getToken`)。

### 2.3 携带与特殊通道

- 常规:`Authorization: Bearer <token>`(`api.ts` request 包装);
- **SSE/EventSource**(run 事件流)设不了自定义头 → token 走 query `?access_token=`(`gameApi.ts` streamGameRun、rag 的 streamRun);
- **iframe 试玩**同理带 query(仅本人页面内使用,严禁外传——这是 game 分享功能引入 share_token 的动机)。

### 2.4 验签与身份落地(agent 侧)

`auth.py:71-94`:`alg` 显式分派 → RS256 走 JWKS 公钥验签并强校 `aud=agent-server`、`iss`、`exp`(±30s)→ 输出 `TokenClaims`;`deps.py:get_current_user` 见 `iss` 非空 → `FederatedIdentity` 按 `(iss, sub)` 在 agent 自己的 users 表零接触建/取本地用户 id(如 `oc_10345`)→ 业务全按该 id 做多租户过滤。

### 2.5 过期与静默重铸

`ensureAgentToken`(`agentAuth.ts:58-68`):缓存未过期直接返回;过期前 30s(`EXPIRY_SKEW_MS`)或业务收到 401 时 `refreshAgentToken` **重铸一枚全新 token**(再走一次 BFF 交换),而不是"刷新"——access_token 无状态,没有可刷新的后端实体。并发请求共享同一 in-flight,避免打爆 `/oauth/agent-token`。

---

## 3. 决策理由

| 决策 | 理由 |
|---|---|
| 用 **RS256 + JWKS** 而非共享 HS256 secret | secret 要分发给 rag/game 两个服务,分发面大、单点泄密全盘皆输;非对称让"公钥公开、私钥不出 biz",agent 无秘密材料 |
| 用 **BFF 交换**而非标准 OAuth 授权码 | 首方自家前端,免重定向与 consent;复用会话 cookie 的 CSRF 防护,一条 POST 完成 |
| 存 **localStorage** 而非 cookie | 跨源直连 + 手动加头,cookie 跨不过去(SameSite/域名);EventSource/iframe 需从 JS 读 token 拼 query |
| **2 小时短 TTL** | 无状态 token 不可撤销;localStorage 又对 XSS 无防护 → 用短 TTL 把窃取窗口压到 2 小时 |
| 到期**重铸**而非 refresh token | access_token 无状态,无"刷新"实体;再走一次 BFF 交换成本极低且天然强制"会话仍有效"(biz 会重新验 cookie) |
| rag/game **共用一枚** | 同信任域(同一 IdP、同一 aud 前缀语义),免去双份存储与双份续期 |

---

## 4. 利弊分析

**利:**
1. 跨源可用:手动 Bearer,不受 cookie 同源/域名约束;
2. 无状态验签:agent 服务不存会话,biz 宕机后凭缓存公钥仍可验(10 分钟窗口);
3. 解耦:agent 不感知 our-chat 的密码/会话细节,只认标准 claims;
4. 信任集中:谁有权用 agent = biz 说了算(scope/aud),agent 侧零配置改权限。

**弊与缓解:**
1. **XSS 可窃取**(localStorage 无 HttpOnly)。缓解:2h TTL + 到期重铸;窃取窗口有限,且攻击者仍需维持 XSS 才能利用新 token(非持久提权);
2. **不可撤销**(JWT 通病,本篇比会话 token 更突出:它活在外域)。缓解:短 TTL 是唯一闸门;要即时踢出需引入 token 黑名单/JTI 校验(未来可做,biz 已有 jti 字段);
3. **`?access_token=` 泄漏面**:SSE/iframe 走 query,会进日志/Referer。缓解:服务端 access log 已约定不落 query;`Referrer-Policy: no-referrer`;game 分享功能进一步用 share_token 把"对外链接"与"身份 token"彻底隔离;
4. **依赖 JWKS 网络**:biz 长期宕机 + 公钥缓存过期 = 新 token 全部验不了。缓解:缓存 + 预发布 kid;
5. **重铸依赖会话有效**:our-chat 登出后,agent token 到期即断(这正是设计意图,但意味着"agent 面板"的寿命被捆绑在 our-chat 会话上——若未来想独立授权需引入 refresh token 与 consent)。

---

## 5. 关键理解点(四维)

- ★ **核心机制**:agent token 的信任链 = **biz 私钥签名(谁能用)→ aud/scope 收窄(能用在哪)→ agent 公钥验签(如何信任)→ (iss,sub) 映射(对应到谁)**。四环缺一:少签名则可伪造、少 aud 则令牌可跨服务滥用、少映射则外部 id 直当主键撞号。
- ★ **反向理解**:它防不住什么——① XSS(同一页面内脚本直接读 localStorage,签名对它无效);② 2 小时内的滥用(不可撤销);③ 拿到 token 的人就是"那个用户"(token 即身份,与 IP/设备无关)。这三点决定了它只能用于"低敏感、短时效"的面板访问,不能用于支付等强场景。
- ★ **边界与失效条件**:JS 能读 = 必须假设它可能被偷,一切设计(短 TTL、静默重铸、query 泄漏防护)都是围绕这个假设做减害;它的生命周期被捆绑在 our-chat 会话上——会话死、重铸即失败。
- ★ **对比性理解**:
  - 会话 token vs agent token:HS256 vs RS256、HttpOnly cookie vs localStorage、1h 滑动续签 vs 2h 到期重铸——前者的威胁模型是"跨站借刀"(CSRF),后者是"同页窃取"(XSS),防护策略因此完全不同;
  - 标准 OAuth 授权码 vs BFF 交换:前者给**第三方**用(要 consent、要 refresh token),后者给**自家人**用(会话即授权);两者签的是同一把私钥、同一套 JWKS,差别只在"授权入口";
  - share_token(游戏分享)vs agent token:一个匿名、可撤销、限流、只读产物;一个实名、不可撤销、短时效、全 API——把"对外分享"从"身份 token"里拆出来,是避免 AT 进 URL 的正确解法。
