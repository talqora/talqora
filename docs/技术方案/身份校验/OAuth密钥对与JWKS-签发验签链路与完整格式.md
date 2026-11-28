# OAuth 密钥对与 JWKS:签发-验签链路与完整格式

> 上一篇《OAuth 一键登录:第三方应用复用 our-chat 会话与联合身份》讲了"为什么复用会话"与信任模型选型,
> 本文回答剩下的三个问题:**这对 RSA 密钥对具体在链路里干什么、JWKS 是什么/怎么来/怎么用、JWKS 的完整格式长什么样**。
>
> 代码现状(2026-11):签发端 `biz/internal/oauth/`(keys.go / tokens.go / handlers.go),
> 验签端 `packages/agent-core/src/agent_core/auth.py` 与 `federated.py`,前端 `web/src/views/agentView/agentAuth.ts`。
> 本文基于实际代码,关键处给出文件引用。

---

## 1. 一页速览

- `keys/oauth-private-dev.pem` / `oauth-private-prod.pem` 是 **our-chat(biz)自己的 OAuth IdP 的 RSA 签名私钥**(PKCS#8,2048 bit),dev/prod 两套;`usr00-deploy*` 是无关的 SSH 部署密钥对。
- 私钥**只待在 biz**:biz 用它给下游服务签 RS256 令牌(包括 agent 面板用的 agent-server 作用域 token);agent 服务(rag-server/game-server)**从不持有私钥**,只经 `/.well-known/jwks.json` 拉公钥本地验签。
- **JWKS 是全局一份、所有用户共用**;用户差异写在 token 的 `sub` 里,不在钥匙上。签发一万个用户用的是同一把私钥。
- **验证发生在微服务本地**,biz 不参与每个请求的验证;公钥被缓存(服务端 `max-age=600` + 客户端 `cache_keys=True`)。
- 私钥泄密 = 伪造任意用户身份,故私钥 gitignore、公钥公开无害(公钥本就经 JWKS 端点公开)。

---

## 2. 为什么是非对称:两把钥匙的分工

我们的系统里同时存在两种签名算法,边界清晰(容易混,先摆明):

| | our-chat 会话 cookie | agent token |
|---|---|---|
| 算法 | HS256(对称,HMAC) | RS256(非对称,RSA+SHA-256) |
| 密钥 | 内部 `JWTSecret`,自己签自己验(`biz/internal/service/auth.go` VerifySessionToken) | `oauth-private-*.pem` 私钥签、JWKS 公钥验 |
| 分发 | secret 不出 biz 进程 | 公钥公开分发,私钥不出 biz |
| 场景 | 单服务内部会话 | 跨服务信任(agent 面板专用) |

如果跨服务也用共享密钥:密钥要分发给 rag、game 两个服务,分发面越大越容易泄;任何一边泄密,攻击者就能伪造 biz 签任意用户。非对称的收益就是一句话:**信任建立在"签名"上,不建立在"共享秘密"上**——验证方拿到的公钥可以完全公开。

---

## 3. 完整链路:从铸造到验签再到建号

```mermaid
sequenceDiagram
    participant W as 浏览器 agentView
    participant B as biz our-chat IdP
    participant A as agent-server
    W->>B: 会话 cookie + CSRF 请求 agent-token
    B->>B: HS256 验会话 cookie 得 userID
    B->>B: RSA 私钥签 agent token
    B-->>W: access_token(scope=agent-server)
    W->>A: 业务请求带 Bearer token
    A->>B: 拉 /.well-known/jwks.json
    A->>A: 公钥验签,校验 aud/iss/exp
    A->>A: (iss,sub) 零接触建本地号
    A-->>W: 按本地 user id 隔离的数据
```

### 3.1 钥匙装载与公钥派生(biz 启动时,一次性)

- 文件命名 `oauth-private-{kid}.pem`,`kid` 即钥匙编号(dev/prod);biz 按 `OAUTH_ACTIVE_KID` + `OAUTH_KEY_DIR`/`OAUTH_PRIVATE_KEY_FILE` 装载(`keys.go:94-102`),校验 PKCS#8 + RSA + 模数 ≥2048 位(实测 2048 bit)。
- 装载时从私钥**派生**公钥 JWK:只保留 `{kty, n, e, alg, use, kid}` 六个字段,丢弃一切私钥成分(`keys.go:59-90` 的 loadOne)。
- `OAUTH_RETIRED_KIDS` 支持多把钥匙并存:新签只用 active,旧的仍能验——这是平滑换钥的基础。

### 3.2 铸造 agent token(每个用户每次)

- 前端 `agentAuth.ts:34-55`:带 our-chat 会话 cookie(HttpOnly)+ `X-CSRF-Token` 调 `POST /oauth/agent-token`;凭据是 cookie,**密钥只在 biz 服务端手里**。
- biz(`handlers.go:738-766`):先 HS256 验会话 cookie 拿到 `userID`(这一步是"你是谁"的事实来源),再 `SignAccessToken`(`tokens.go:80-94`)用 RSA 私钥签出:

```
claims = {
  iss: "http://localhost:3007",      // 谁签的
  sub: "10345",                      // 哪个用户(our-chat 的 id)
  aud: ["agent-server"],             // 只许 agent 服务用
  scope: "agent-server",
  client_id: "our-chat-web",
  iat: 1764..., exp: iat + 7200s,    // 2 小时有效
  jti: "at-..."                      // 唯一编号
}
```

`aud` 由 scope 映射而来(`tokens.go:39-41` 的 `scopeToAudience`),这就是为什么 agent token 只能过 agent 服务的验签。

### 3.3 claims:怎么生成、存在哪里、怎么被使用

**① 生成——biz 内存里拼出来的一次性动作**

`SignAccessToken`(`tokens.go:80-94`)分两步:先填 map,再签名。

第一步,把 8 个字段填进一个 Go map,每个字段的来源:

| 字段 | 值从哪来 | 由谁决定 |
|---|---|---|
| `iss` | `cfg.Issuer` ← 环境变量 ISSUER_BASE_URL | biz 部署配置(本地 `http://localhost:3007`) |
| `sub` | 会话 cookie 验出来的 our-chat 用户 id(10345) | 用户在 our-chat 的登录态 |
| `aud` | `scopeToAudience["agent-server"]` 映射 | 代码写死 → `["agent-server"]` |
| `scope` | `agentScope` 常量 | 代码写死 `"agent-server"` |
| `client_id` | 代码写死 `"our-chat-web"` | 表示这枚 token 是 web 前端换的 |
| `iat` / `exp` | 服务器当前时间 / +7200s | 签发时刻与 TTL |
| `jti` | `NewJti("at")` 随机串 | 一次性编号 |

第二步,`signClaims`(`tokens.go:62-77`)把这个 map `json.Marshal` 成一段 JSON 文本,再用 active 私钥做 RS256 签名(go-jose,头里写 `typ="at+jwt"`、`kid="dev"`),最后 `CompactSerialize()` 拼成三段式字符串。

**关键理解:claims 不是"一个对象存在某处",它就是 JWT 中间那一段。** token 字符串 = `base64url(头).base64url(claims JSON).签名`,claims 以 base64url 编码的 JSON 文本形式**住在 token 字符串内部**。任何人 base64 解码中间段就能读到它(所以 claims 里不能放敏感数据),但改一个字签名就验不过。

**② 存在哪里——claims 的完整生命周期**

```mermaid
flowchart LR
    A[biz 内存 map] -->|json 编码进 token| B[JWT 字符串]
    B -->|HTTP 响应| C[前端 localStorage]
    C -->|Authorization Bearer| D[agent 验签解出 claims]
    D -->|请求结束| E[内存释放]
    B -.->|exp 到期| X[自然失效]
```

- **biz**:签名后即丢弃,map 不复存在;access_token **不落数据库**(无状态)。落库的只有 refresh_token(`oauth_refresh_tokens` 表,靠 jti 做 rotation/撤销)。
- **前端**:整个 token 字符串存 `localStorage['agentServer.token']`(`agentAuth.ts` mint → setToken),失效时刻另存内存变量 `expiresAtMs`(页面刷新丢失会触发一次重铸,可接受)。
- **每个请求**:拼进 `Authorization: Bearer <token>` 头,随 HTTP 流转。
- **agent 侧**:验签通过后 payload 反序列化成 dict,包装成 `TokenClaims` 对象,只存活在该请求的处理链上,请求结束即释放。
- **销毁**:`exp` 到期后验签即拒绝;前端在到期前 30s(`EXPIRY_SKEW_MS`)主动重铸;登出/失败时 `setToken(null)` 删 localStorage。

**③ 怎么被使用——读 claims 的三个地方**

1. **agent 验签**(`auth.py:96-111`):`jwt.decode` 返回 payload dict → 包装成 `TokenClaims{sub, iss, username, role, scope}`;
2. **身份映射**(`deps.py:get_current_user`):`iss` 非空 → 走联合身份,用 `(iss, sub)` 在自己的 users 表零接触建/取本地用户 id;HS256 路径则直接 `int(sub)`;
3. **业务查询**:拿到本地 user id 后,所有检索/读写按它做多租户过滤。
4. (biz 自己)`/oauth/introspect` 会把 claims 回显给调用方,`/oauth/userinfo` 用 `sub` 查用户档案——但那属于标准 OAuth 端点,与 agent 面板链路无关。

### 3.4 验签(agent 服务,本地完成)

`agent-core/auth.py` 的 `JwtVerifier`:

1. 读 JWT 头 `alg`:RS256 走 JWKS 路径、HS256 走本地兜底 secret,其他一律拒绝——**按 alg 显式分派密钥,防 alg 混淆攻击**;
2. `PyJWKClient(jwks_uri, cache_keys=True)` 按 token 头的 `kid` 从 JWKS 取公钥,`jwt.decode` 同时校验签名、`aud=agent-server`、`iss`、`exp`(±30s 容差);
3. 输出标准化的 `TokenClaims`。

### 3.5 零接触建号(联合身份)

`deps.py:get_current_user`:claims 带 `iss` → `FederatedIdentity.resolve_local_user_id(iss, sub)`,在 agent 服务自己的 `users` 表按 `(issuer, subject)` 查,查不到就新建(`oc_10345`),并发首见靠唯一约束冲突回查收敛。**外部 sub 绝不直接当本地主键**(号段不同会撞号)。此后所有检索/读写都按这个本地 id 做多租户过滤。

---

## 4. JWKS 详解:是什么、怎么来、怎么用

### 4.1 是什么

**JWKS = JSON Web Key Set(RFC 7517),一个纯 JSON 文档,里面是"验签用的一把或多把公钥"的清单。** 我们 dev 私钥派生出的真实公钥 JWKS(公钥部分公开无害):

```json
{
  "keys": [
    {
      "kty": "RSA",
      "n": "oGr-wVJXPPcBsllUuAP2WEgqiHGM1JzerNEBn5Mi2hjWQf5MeWaT_Ar4FZjk99fJ1QpinOR0iM-SCEOg_mHAGZItGduaMz3eXPQ3jtfMgk-lnKjTkbwU3oE8ZfmVDkPGs9qOlJmS0aw8tRxWxgEWq-dY4VHIT8OvJGIucdpd3N530oVemWN31OjT5PnFaVmBA3rmGVeYNmYlj_xUusNKu2Cooe1mRlkEMQ758hQip8cm0yzCAgpofJSXVRHO2XbHQMh_NfpbTLCKBmmLAporPDdx8dtIvwPBkaPmHeIj4fOtE7AwGz6_kXGkBCBjUJrvr9MDgjfOugKy4mX7eVAhWw",
      "e": "AQAB",
      "alg": "RS256",
      "use": "sig",
      "kid": "dev"
    }
  ]
}
```

**JWKS 里只有 `(n, e)`,没有 `d`。** RSA 私钥 = `(n, e, d)`,公钥只要 `(n, e)` 就能验章。JWKS 这个格式从结构上就不可能包含私钥成分——它不是"把钥匙公开了一半",而是"只放本来就可公开的那部分"。

### 4.2 怎么来的:从私钥派生,不是单独生成

```
读 oauth-private-dev.pem(私钥)
  → 取 priv.PublicKey
  → 检查模数位数 ≥ 2048
  → go-jose 把公钥编码为 JWK,附 alg/use/kid
  → 只保留 {kty, n, e, alg, use, kid},存入内存 KeyStore
```

RSA 的数学性质保证**从私钥一定能算出公钥,从公钥算不出私钥**(大整数分解困难)。流程永远是"先生成/持有私钥,再派生 JWKS",而不是反过来。dev/prod 两把钥匙会同时出现在一个 `keys` 数组里,`kid` 就是选择索引。

### 4.3 怎么用:发布与消费

**发布端(biz)** `handlers.go:79-86`:

```go
r.GET("/.well-known/jwks.json", makeJwksHandler(env))  // 响应 Cache-Control: public, max-age=600
```

**消费端(agent)** `auth.py:96-111`:

```python
signing_key = self._jwks_client.get_signing_key_from_jwt(token)  # 按 token 头 kid 选钥匙
jwt.decode(token, signing_key.key,
           algorithms=["RS256"],           # 只许 RS256
           audience="agent-server",        # 校验收件人
           issuer="http://localhost:3007", # 校验签发人
           leeway=30)                      # 时钟容差 30s
```

消费流程(真实数据):token 头写 `alg=RS256, kid=dev` → 拉 JWKS(缓存 10 分钟)→ 找 `kid == "dev"` 那项 → `n`/`e` 还原成 RSA 公钥 → 对 `头.载荷` 做 SHA-256 + RSA 验证比签名 → 通过后才读 claims。**验证全程在本地,biz 不参与**(除了每 10 分钟被拉一次公钥)。

### 4.4 为什么需要 JWKS(反事实)

- 没有它:验证方要手工拷贝公钥文件,多把钥匙并存时无法选择,换钥要改部署发版。
- 有了它:验签所需的一切变成公开 HTTP 端点;**动态性**(启动后才知道公钥)、**多钥匙**(kid 索引)、**平滑换钥**(新 kid 先上 JWKS,宽限期后再切 active)、**业界互操作**(OIDC 标准,Auth0/Keycloak/Cognito 同款)。

---

## 5. ★ 完整 JWKS 格式(全部字段)

### 5.1 JWK Set 顶层结构

```json
{ "keys": [ <jwk>, <jwk>, ... ] }
```

仅一个成员 `keys`,数组元素是 JWK 对象。RFC 7517 允许额外成员(忽略)。

### 5.2 JWK 通用成员(所有 kty 共用,全部可选,除 kty)

| 字段 | 类型 | 含义 | 我们的系统 |
|---|---|---|---|
| `kty` | string,**必填** | Key Type:钥匙家族 | `RSA` |
| `use` | string | 公钥用途:`sig`(签名)/`enc`(加密) | `sig` |
| `key_ops` | string[] | 更细的操作列表(`sign`/`verify`/`encrypt`/`decrypt` 等);与 `use` 互斥,不应同时出现 | 不用 |
| `alg` | string | 该钥匙配套的算法,如 `RS256` | `RS256` |
| `kid` | string | Key ID,多把钥匙时的选择索引,必须唯一 | `dev` / `prod` |
| `x5u` | string | X.509 证书的 URL(链式发布证书用) | 不用 |
| `x5c` | string[] | X.509 证书链,每项 base64 DER | 不用 |
| `x5t` | string | 证书指纹 SHA-1(base64url) | 不用 |
| `x5t#S256` | string | 证书指纹 SHA-256(base64url) | 不用 |

### 5.3 各 kty 的密钥参数

**RSA(kty="RSA")** —— 我们的类型:

| 字段 | 公钥 | 私钥 JWK | 含义 |
|---|---|---|---|
| `n` | 必填 | 必填 | 模数 = p×q(base64url 大整数) |
| `e` | 必填 | 必填 | 公开指数,标准 65537(编码后是 `AQAB`) |
| `d` | — | 必填 | 私有指数(签名/解密秘密) |
| `p` / `q` | — | 可选 | 两个素因子(CRT 加速用) |
| `dp` / `dq` / `qi` | — | 可选 | CRT 系数(dp = d mod p-1 等) |
| `oth` | — | 可选 | 多素数 RSA 的额外因子数组(r1/d1/t1) |

> ⚠️ 含 `d` 的私钥 JWK **绝不能出现在 JWKS 端点**;JWKS 端点发布的永远只有 `{kty, n, e, alg, use, kid}`。

**EC(kty="EC")**:

| 字段 | 含义 |
|---|---|
| `crv` | 曲线名:`P-256` / `P-384` / `P-521` |
| `x` / `y` | 曲线上点的坐标(base64url);公钥两者都要,私钥 JWK 再加 `d` |

**oct(kty="oct",对称密钥)**:

| 字段 | 含义 |
|---|---|
| `k` | 对称密钥本身(base64url)——HS256 的 secret 若要以 JWK 表示就用这个 |

**OKP(kty="OKP",Ed25519/X25519)**:

| 字段 | 含义 |
|---|---|
| `crv` | `Ed25519` / `X25519` 等 |
| `x` | 公钥(base64url);私钥 JWK 再加 `d` |

### 5.4 两个完整示例

**公钥 JWKS(就是线上挂 jwks.json 的形态):**

```json
{
  "keys": [
    {
      "kty": "RSA",
      "n": "oGr-wVJXPPcBsllUuAP2WEgqiHGM1JzerNEBn5Mi2hjWQf5MeWaT_Ar4FZjk99fJ1QpinOR0iM-SCEOg_mHAGZItGduaMz3eXPQ3jtfMgk-lnKjTkbwU3oE8ZfmVDkPGs9qOlJmS0aw8tRxWxgEWq-dY4VHIT8OvJGIucdpd3N530oVemWN31OjT5PnFaVmBA3rmGVeYNmYlj_xUusNKu2Cooe1mRlkEMQ758hQip8cm0yzCAgpofJSXVRHO2XbHQMh_NfpbTLCKBmmLAporPDdx8dtIvwPBkaPmHeIj4fOtE7AwGz6_kXGkBCBjUJrvr9MDgjfOugKy4mX7eVAhWw",
      "e": "AQAB",
      "alg": "RS256",
      "use": "sig",
      "kid": "dev"
    },
    {
      "kty": "RSA",
      "n": "<prod 模数>",
      "e": "AQAB",
      "alg": "RS256",
      "use": "sig",
      "kid": "prod"
    }
  ]
}
```

**带私钥的完整 RSA JWK(仅示例说明格式,现实中只存在于私钥文件,绝不出现在端点):**

```json
{
  "kty": "RSA",
  "n": "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
  "e": "AQAB",
  "d": "X4cTteJY_gn4FYPsXB8rdXix5vwsg1FLN5E3EaG6RJoVH-HLLKD9M7dx5oo7GURknchnrRweUkC7hT5fJLM0WbFAKNLWY2vv7B6NqXSzUvxT0_YSfqijwp3RTzlBaCxWp4doFk5N2o8Gy_nHNKroADIkJ46pRUohsXywbReAdYaMwFs9tv8d_cPVY3i07a3t8MN6TNwm0dSawm9v47UiCl3Sk5ZiG7xojPLu4sbg1U2jx4IBTNBznbJSzFHK66jT8bgkuqsk0GjskDJk19Z4qwjwbsnn4j2WBii3RL-Us2lGVkY8fkFzme1z0HbIkfz0Y6mqnOYtqc0X4jfcKoAC8Q",
  "p": "83i-7IvMGXoMXCskv73TKr8637FiO7Z27zv8oj6pbWUQyLPQBQxtPVnwD20R-60eTDmD2ujnMt5PoqMrm8RfmNhVWDtjjMmCMjOpSXicFHj7XOuVIYQyqVWlWEh6dN36GVZYk93N8Bc9vY41xy8B9RzzOGVQzXvNEvn7O0nVbfs",
  "q": "3dfOR9cuYq-0S-mkFLzgItgMEfFzB2q3hWehMuG0oCuqnb3vobLyumqjVZQO1dIrdwgTnCdpYzBcOfW5r370AFXjiWft_NGEiovonizhKpo9VVS78TzFgxkIdrecRezsZ-1kYd_s1qDbxtkDEgfAITAG9LUnADun4vIcb6yelxk",
  "dp": "G4sPXkc6Ya9y8oJW9_ILj4xuppu0lzi_H7VTkS8xj5SdX3coE0oimYwxIi2emTAue0UOa5dpgFGyBJ4c8tQ2VF402XRugKDTP8akYhFo5tAA77Qe_NmtuYZc3C3m3I24G2GvR5sSDxUyAN2zq8Lfn9EUms6rY3Ob8YeiKkTiBj0",
  "dq": "s9lAH9fggBsoFR8Oac2R_E2gw282rT2kGOAhvIllETE1efrA6huUUvMfBcMpn8lqeW6vzznYY5SSQF7pMdC_agI3nG8Ibp1BUb0JUiraRNqUfLhcQb_d9GF4Dh7e74WbRsobRonujTYN1xCaP6TO61jvWrX-L18txXw494Q_cgk",
  "qi": "GyM_p6JrXySiz1toFgKbWV-JdI3jQ4ypu9rbMWx3rQJBfmt0FoYzgUIZEVFEcOqwemRN81zoDAaa-Bk0KWNGDjJHZDdDmFhW3AN7lI-puxk_mHZGJ11rxyR8O55XLSe3SPmRfKwZI6yU24ZxvQKFYItdldUKGzO6Ia6zTKhAVRU",
  "alg": "RS256",
  "use": "sig",
  "kid": "dev"
}
```

(此示例为 RFC 7517 附录 A.2 标准样例,仅演示字段结构;`d/p/q/dp/dq/qi` 与我们的私钥文件同构,`oth` 仅多素数 RSA 需要。)

---

## 6. 安全纪律与踩坑

1. **私钥进 git = 伪造任意身份**:私钥泄密的后果不是攻破一个服务,而是签一个 `sub=1, aud=agent-server` 就能读所有人的数据。它被 gitignore 正确忽略(已确认未跟踪);事故后处置 = 全历史扫描 + 换 kid 并让旧 kid 过期。
2. **JWKS 缓存导致换钥滞后**:服务端 `max-age=600` + 客户端缓存,紧急换钥后最长 10 分钟 agent 还在用旧公钥。正确流程永远是"**新 kid 先预发布进 JWKS → 等缓存窗口 → 再切 `OAUTH_ACTIVE_KID`**"。
3. **alg 混淆攻击**:验证方必须按 header.alg 显式分派密钥(我们 `JwtVerifier.verify` 已做:RS256/HS256 各走各的密钥,HS256 只认本地 secret)。任何新增验签代码都要复检此纪律。
4. **JWKS 端点生产必须 HTTPS**:它是整条信任链唯一的外界输入点,HTTP 明文可被中间人替换公钥。本地开发 `http://localhost:3007` 可用,生产必须 `https://`。
5. **access_token 无状态不可撤销**:签名只回答"biz 说这是 10345 号",不回答"此刻还作不作数"。所以 AT 短 TTL(7200s)+ 前端 401 静默重铸(`agentAuth.ts`);撤销能力在 refresh_token 的 jti 落库上。

---

## 7. 关键理解点

- ★ **核心机制**:信任建立在"签名"而非"共享秘密"上。agent 服务从没见过私钥,只做三件事:取公钥(JWKS)、验签名与声明(aud/iss/exp)、把 `(iss, sub)` 映射成本地用户。整条链路里私钥只存在于 biz 进程内存与两个 .pem 文件。
- ★ **反向理解**:信任何时被绕过——① agent 的 HS256 兜底路径,生产若用默认 `JWT_SECRET` 可直接伪造;② token 到期前无法撤销;③ biz 宕机时新 token 验不了(缓存旧公钥只够验旧 token)。
- ★ **边界与失效条件**:JWKS 不解决撤销,只回答"章是不是真的";签发时"用户是否有效"靠 HS256 会话 cookie 保证,那是另一套密钥体系。
- ★ **对比性理解**:
  - 两把钥匙:会话 cookie(HS256,内部对称)vs agent token(RS256,私钥签公钥验)——看着都是登录态,前者秘密必须保密,后者公钥可贴墙。
  - `kid` 不是装饰:它是验证方从多把钥匙里选钥匙的索引,也是"先发新钥、再切 active"平滑换钥的支点。
  - JWKS vs PEM:同一公钥的两种长相;PEM 适合手工配置,JWKS 适合动态分发与多钥匙。
