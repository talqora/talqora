# CSRF 防护:csrfToken 双提交与 SameSite 的纵深组合

> 本系列之二。csrfToken 不是"身份 token"(它不证明你是谁),它是**伴随身份凭证的防护凭证**——
> 没它,前面那枚会话 token 可以被别人的网页"借刀"使用。
> 结构:先讲 CSRF 攻击原理与主流防线,再落到项目实现,最后决策理由与利弊。
>
> 代码事实(2026-11):`biz/internal/api/cookies.go`(GenerateCsrfToken / SetAuthCookies)、`biz/internal/api/middleware_auth.go`(verifyCsrf)、`biz/internal/api/auth_routes.go:349-353`(refresh 豁免);前端 `web/src/utils/http.ts:25-33,106-109`、`web/src/views/agentView/agentAuth.ts:27-38`。

---

## 1. 基础概念

### 1.1 CSRF 攻击原理:借你的手,花你的钱

CSRF(Cross-Site Request Forgery,跨站请求伪造)的成立需要两个前提:

1. **浏览器自动携带凭据**:你登录了 a.com,浏览器存着 a.com 的 cookie;
2. **攻击者的页面能触发指向 a.com 的请求**:浏览器在渲染任何网页时,页面里凡是"要去加载外部资源"的标签,都会主动向**任意网站**发出请求。

前提 2 最反直觉,拆开讲:

**① 为什么 evil.com 的页面能"命令"浏览器请求 a.com?**

因为同源策略拦"**读**"、不拦"**发**"。网页里放一张别的网站的图片,是 web 开放性的基础(你的博客可以引用任意站的图)。浏览器渲染 evil.com 页面时看到 `<img src="http://a.com/...">`,就会老老实实向 a.com 发起加载请求——**发请求本身不被禁止**,被禁止的只是"evil.com 的 JS 读 a.com 的响应"。

**② 攻击者要的恰恰不是"读",是"发"这一下**

转账的副作用在服务器收到请求时就发生了,攻击者根本不需要看到响应。所以同源策略这道"读"的墙,对这类攻击形同虚设。

**③ 一个逐步走完的完整例子(银行转账)**

1. 你登录了银行 a.com,登录 cookie 存在浏览器里;
2. 你打开一封邮件里的链接,来到攻击者的页面 evil.com(或者只是打开一个嵌了广告的网页);
3. evil.com 的 HTML 里藏着这样一行:

   ```html
   <img src="http://a.com/api/transfer?to=hacker&amount=9999">
   ```

4. 浏览器渲染页面,发现要"加载这张图片" → 向 a.com 发出 GET 请求;
5. 因为请求目标是 a.com,浏览器按规则**自动附上 a.com 的 cookie**(前提 1 的"自动携带"在这里生效);
6. a.com 服务器收到一个"带着你合法 cookie 的转账请求",以为是你本人操作 → 执行转账;
7. 攻击者全程:没读你的 cookie、没看到响应、甚至不需要你点击任何东西——你只是"打开过页面",钱就转了。

**④ 载体不止 img**:`<img>` 只能发 GET;自动提交的 `<form>` 可以发 POST(能改数据,危害更大);`<script src>`、`<link>`、`<iframe>` 同样能触发出站请求。受害者需要的动作从"打开页面"到"点一下",取决于载体。

服务器看到"带着合法 cookie 的转账请求",分不清这是你本人操作还是 evil.com 借刀。注意:**攻击者全程读不到你的 cookie**(同源策略),他只是"让浏览器替他发请求"——这就是 CSRF 与 XSS 的本质区别:XSS 是偷你的数据,CSRF 是借你的身份做动作。也正因如此,防线要分别对准两个前提:SameSite 掐断前提 1("跨站不带 cookie"),双提交掐断前提 2("带上的请求头对不上")。

### 1.2 同源策略:拦"读"不拦"发"

CSRF 攻击原理的地基是同源策略(Same-Origin Policy,SOP),而它的精确含义经常被误解成"某域的 JS 只能访问自己域的服务器"。**正确的说法是:SOP 管"读",不管"发"。**

| 动作 | 允许吗 | 说明 |
|---|---|---|
| evil.com 的 JS **发**请求到 a.com | 允许 | img/script/form 随便指,连 fetch 都能发出去 |
| evil.com 的 JS **读** a.com 的响应 | 禁止 | 响应被浏览器扣下,JS 拿不到 |
| evil.com 的 JS **读** a.com 的 cookie/localStorage/页面内容 | 禁止 | 本地存储按"当前页面源"隔离 |

三个容易混的点,逐个说清:

**① "读 cookie"读的是浏览器本地,不是去服务器读。** cookie 存在浏览器本地,JS 读它用的 `document.cookie` 是一个**本地 API**,浏览器按"当前页面属于哪个域"决定给哪一份:evil.com 页面的 JS 调 `document.cookie`,只拿到"evil.com 名下"的那袋 cookie;它没有任何 API 能说"把 a.com 的那袋也给我"。

**② "请求自动带 cookie"是另一个独立机制。** 浏览器把请求发往 a.com 时,自动在请求头里附上"a.com 名下"的 cookie。这个动作不需要 JS 参与(所以 img 标签也行)、JS 也看不到带了什么(所以攻击者"带得上、读不到")。**"自动携带" ≠ "可以读取"**——前者是浏览器替请求附头,后者受 SOP 约束。

**③ 正因为"能发不能读"的不对称,CSRF 才有空间,也才有 CORS。** 寄信比喻:SOP 像邮局,允许你给任何地址寄信(发),但不许你拆别人的回信(读);攻击者寄了封"信封被浏览器自动盖上你 cookie 章"的信给 a.com,服务器把事办了(转账),回信被扣下——但伤害已经发生。CORS 的存在意义也因此明确:**CORS 不是"允许跨源发请求"(发从来都允许),而是服务器声明"我允许某个跨源读我的响应"的授权机制**。

### 1.3 谁有资格加请求头:HTML 标签 vs JS

顺着 1.1 的转账例子,自然的问题:那张 `<img>` 标签在 evil.com 的页面里(不是 a.com 的页面,它只是"指向"a.com),可攻击者为什么不干脆写段 JS 把 `X-CSRF-Token` 头也填上?

**① 自定义请求头只有 JS 能加,HTML 标签请求根本不经过 JS。** 两类请求的"出生方式"完全不同:

| | 你页面里的正常请求 | evil.com 里的 img 请求 |
|---|---|---|
| 谁发起 | 你的 axios JS 代码 | 浏览器**渲染引擎**(文档解析流程) |
| 经过你的 axios 拦截器吗 | 经过(拦截器读 csrfToken cookie、写 `X-CSRF-Token` 头) | 不经过——你的代码根本没运行 |
| 最终带的头 | Cookie(自动)+ `X-CSRF-Token`(你的 JS 加的) | 只有 Cookie(浏览器自动带的) |

回填 csrf 头的是**我们自己页面里运行的那段 axios 拦截器**;evil.com 页面里没有我们的 JS,没人替 img 请求填头。HTML 语法里也压根没有"给 img 加个自定义头"的能力。

**② 攻击者想用 evil.com 的 JS 补头,两条路都被堵死:**

- 路 1(知道值才能填):读不到——SOP 让 evil.com 的 JS 拿不到 a.com 的 csrfToken(见 1.2);
- 路 2(瞎猜一个值):也发不出去——JS 跨源请求**带自定义头**会先触发 CORS 预检(OPTIONS),a.com 的 CORS 白名单不放行 evil.com,浏览器在预检阶段就把请求掐了,根本到不了服务器。

**③ 服务器怎么"区分"两类请求?其实分不清,也不需要分。** HTTP 请求就是一段字节流,没有"发起者"字段;服务器只能靠特征推断(自定义头有无、`Content-Type`、`Sec-Fetch-Dest` 等)。其中 `Sec-Fetch-*` 是浏览器**出厂自动标注**的用途标签(`image`/`script`/`document` vs fetch 的 `empty`),属于 JS 无法伪造的浏览器保留头——可作辅助信号。但本项目的选择更简单:**不区分身份,只验证凭证**(门卫比喻:不查身份证、不分业主访客,只看有没有刷脸)。"带对 `X-CSRF-Token`"这个出示,只有自己页面的 JS 拿得出来,天然完成了区分。

### 1.4 主流防线对比

| 防线 | 原理 | 代价/局限 |
|---|---|---|
| 同步器模式 | 服务端 session 存一个随机 token,表单隐藏域回传,服务端比对 | 需要服务端状态;SPA 里要维护传递 |
| **双提交 Cookie** | 服务端发一个随机值,同时写进 cookie 和前端可读位置;请求时前端把它放回请求头,服务端比对"头里的值 == cookie 里的值" | 无状态,实现最简;理论上有依赖(见 1.5) |
| SameSite 属性 | 浏览器层面:跨站请求**干脆不带** cookie,CSRF 前提 1 直接消失 | 旧浏览器不支持;Strict 会牺牲跨站跳转体验 |
| Origin/Referer 校验 | 服务端校验请求来源头 | 部分环境丢头、需维护白名单 |

### 1.5 双提交模式的安全性前提(关键)

双提交的信任逻辑是:**攻击者的页面读不到你的 cookie 值,所以他也拼不出和 cookie 一致的请求头**。所以这条防线依赖"跨站读不到 cookie"成立:

- 若 cookie 未加 SameSite,旧浏览器允许 evil.com 的**子域注入/覆盖**同名 cookie(domain 攻击),或通过 CORS 配置失误读值,双提交即被绕过;
- 因此工程界公认姿势:**SameSite 打底 + 双提交纵深**,两者互为备份。本项目正是这套组合。

**csrfToken 为什么不设 HttpOnly(常见疑问):** HttpOnly 防的是**另一个战场**——XSS。两场战争的差异:

| 战场 | 攻击者脚本在哪 | 读得到你的 cookie 吗 | 防线 |
|---|---|---|---|
| CSRF | 别的域(evil.com) | 读不到(SOP,见 1.2) | SameSite + 双提交 |
| XSS | 你的域内(注入进 a.com 页面) | 读得到(已经同源) | HttpOnly(护会话 token) |

csrfToken 不设 HttpOnly 是**功能需要**:前端 JS 必须读它才能回填头,设了 HttpOnly 双提交就废了。它的安全不靠保密,靠"跨站读不到 + 服务端比对"。反过来看:XSS 若真发生,攻击者已同源,能自己读 csrfToken 自己发请求——**XSS 发生时 CSRF 防护本来就没意义**,所以"HttpOnly 防 XSS 窃身份"与"双提交防 CSRF 借刀"各管各的,两个威胁模型正交。

---

## 2. 项目具体实现

### 2.1 生成与写入

`GenerateCsrfToken`(`cookies.go:22-28`):`crypto/rand` 取 24 字节随机数转 hex(48 字符,192 bit 熵)。登录/注册/续签成功后与 token **同一次** `SetAuthCookies` 写入:

```
Set-Cookie: csrfToken=<48字符hex>; Path=/; Max-Age=3600; SameSite=Strict; [Secure]
```

注意它与 token cookie 的三点差异:`HttpOnly` **不设**(前端必须读得到才能回填)、`SameSite=Strict`、Max-Age 与 token 完全相同(同时过期,见下)。

### 2.2 前端回填(双提交的"提交"侧)

`http.ts:100-110` 请求拦截器:非安全方法(POST/PUT/DELETE/PATCH 等)一律把可读 cookie 的值回填进请求头:

```ts
if (!SAFE_METHODS.has(method) && config.headers) {
  const csrf = readCookie('csrfToken');
  if (csrf) config.headers['X-CSRF-Token'] = csrf;
}
```

`agentAuth.ts:34-38` 铸造 agent token 时同样带 `X-CSRF-Token`(这个请求也改变状态:签发新 token)。

### 2.3 服务端校验(双提交的"比对"侧)

`middleware_auth.go:37-45` 的 `verifyCsrf`:变更类请求必须满足 `X-CSRF-Token` 头 == `csrfToken` cookie 值,否则 403。全站中间件挂载,业务代码零感知。

### 2.4 一个刻意的豁免:续签端点

`auth_routes.go:349-353`:refresh 端点豁免 CSRF 的"常规校验路径",理由是配套设计——csrfToken 与 token **同 MaxAge 必然同时过期**,若 token 过期时严格校验 csrf,两个都过期 = 永远续不了签 = 死锁。豁免的安全论证:**refresh 是幂等续签,不改变任何业务状态**(它只把新 token 写回 cookie),所以即便被 CSRF 触发,攻击者也只是替用户续了个期,拿不到 token(HttpOnly)也改不了数据。

---

## 3. 决策理由

| 决策 | 理由 |
|---|---|
| 选**双提交**而非同步器模式 | 项目没有服务端 session,双提交无状态、与 JWT 架构天然契合;前端拦截器一处回填、后端中间件一处比对,零业务侵入 |
| 双提交之上再加 `SameSite=Strict` | 双提交依赖"攻击者读不到 cookie",该前提在旧浏览器/边缘场景会破;SameSite 从浏览器层直接掐断"跨站携带",双提交作纵深 |
| csrfToken **不设 HttpOnly** | 双提交要求前端可读;它的安全不靠保密,靠"攻击者读不到 + 服务端比对",与 token(HttpOnly)定位相反 |
| 与 token **同 MaxAge** | 避免"token 还在、csrf 已死"导致正常请求 403,或反之留出 CSRF 空窗(26-9-21 线上修复的教训) |
| refresh 豁免 | 打破"双双过期"死锁;用"幂等无副作用"论证换取续签可用性 |

---

## 4. 利弊分析

**利:**
1. 无状态、无额外存储,多副本部署零同步成本;
2. 前端一处拦截器、后端一处中间件,全站统一覆盖,新接口默认受保护;
3. 双层(SameSite + 双提交),单层被绕过仍有兜底;
4. csrfToken 本身无敏感信息(随机 hex),泄露只影响 CSRF 防护、不影响登录态本身。

**弊与缓解:**
1. **双提交依赖"跨站读不到 cookie"**:纯双提交在无 SameSite 的旧浏览器上理论可被子域 cookie 注入绕过。缓解:已叠 SameSite=Strict;若未来引入多子域共享登录,需要重新评估(可能改同步器模式);
2. **Strict 的副作用**:从站外点链接进来(如邮件里的链接)首次访问不带 cookie,会显示未登录态——当前靠"跳登录页"兜底,属于已知体验取舍;
3. **刷新/重放逻辑要小心**:前端 401 重放必须复用同一 csrf 头,若续签后 csrf 更新(我们同 MaxAge 不变,续签时重写)需保证重放请求拿到新值,否则二次 403——这是最容易踩的联动 bug;
4. **豁免面是攻击面**:refresh 豁免 CSRF,若未来有人在 refresh 里加业务副作用,豁免论证即失效。纪律:refresh 必须保持"只写 cookie、零业务状态变更"。

---

## 5. 关键理解点(四维)

- ★ **核心机制**:CSRF 防的不是"读",是"借"——攻击者读不到 cookie,却能让浏览器替他发请求。双提交通过"头里的随机值必须等于 cookie 里的随机值"识别出这种"不是页面自己发的"请求。
- ★ **反向理解**:什么时候防不住——① 双提交而 cookie 值被跨站读/写(无 SameSite 的旧浏览器、CORS 失误);② 忘把某类请求纳入校验(如 GET 有副作用);③ 前端回填头时值过期不同步。防不住的表现:攻击者页面触发的"合法请求"被服务端当本人执行。
- ★ **边界与失效条件**:SameSite=Strict 在旧浏览器(2017 前)无效,那里只剩双提交裸奔;csrfToken 与 token 同生同死是续签链路成立的前提,改 Max-Age 必须成对改;CSRF 只防"跨站借刀",防不了"同站内的恶意脚本"(那是 XSS 的战场,靠 HttpOnly + CSP)。
- ★ **对比性理解**:csrfToken vs 会话 token——一个必须可读(回填用)、一个必须不可读(HttpOnly);一个泄露只伤防护、一个泄露直接丢身份。同步器模式 vs 双提交:一个有状态防得更死(值不在 cookie,子域注入无效),一个无状态换工程简单——本项目的"SameSite+双提交"组合是把两条路的优点各取一半。
