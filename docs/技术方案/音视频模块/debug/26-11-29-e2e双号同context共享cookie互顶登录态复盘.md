# 26-11-29 e2e 双号同 context 共享 cookie 互顶登录态 — 复盘

> 结论先行:**Playwright 同一 browser context 内的多个 page 共享 cookie/localStorage 会话;双号场景里 B 注册登录会静默覆盖 A 的登录态,导致后续以 A 名义发起的请求实际身份是 B(或 admin),断言看似随机失败。** 修复:双号各自用独立 browser context。教训:浏览器自动化里「两个用户同时在线」必须先隔离会话存储,再谈业务。

---

## 1. 现象

后台恢复 e2e(`web/e2e/11-background-resync.js`)需要 A、B 两号**同时在线**:A 发消息/拨打,B 断网后恢复。首版脚本用 `page.context().newPage()` 建 B 页面。症状:

- 「短断网来电恢复」FAIL;
- 查 Redis 发现 **call:start 帧进了 A 的 aux 设备的邮箱,而不是 B 的设备邮箱**(`gw:inbox:10384:e2e-aux-a-*` 存在,而 B 的设备根本没有 inbox 键);
- 说明拨打时被叫 ID 解析出来的用户,不是 B。

## 2. 根因

同一 context 的多 page **共享 cookie**:

1. A 在 `page` 上注册登录(A 的 token cookie 写入 context);
2. `pageB`(同 context)注册并登录 B → **context 级 cookie 被覆盖为 B**;
3. A 页面后续的 `fetch`/`new WebSocket` 都带上 B 的 cookie → 网关验签出的身份是 B;
4. A 的 aux WS 以 B 身份连接 → 拨打的 call:start 里 `from` 是 A、服务端身份是 B,被叫字段解析错乱,帧投进错误的设备邮箱。

这与脚本断言无关——是**测试环境的身份模型**被破坏,业务链路本身没错。

## 3. 修复

`web/e2e/11-background-resync.js:65-69`:

```js
// ── 0) 两个浏览器上下文:A(page 主)+ B(独立 context,隔离 cookie 登录态)──
// 同一 context 内多 page 共享 cookie:B 注册登录会覆盖 A 的登录态,必须隔离。
const browser = page.context().browser()
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true })
const pageB = await ctxB.newPage()
```

配套:脚本结束关闭 `ctxB`(`await ctxB.close()`),防上下文泄漏。

## 4. 连带现象:单号脚本的「顺序污染」

同一根因还解释了既有脚本 `07-friend-send-msg.js` 在我的测试序列里偶发 FAIL:

- 07 内部 `genInvite` 会经 `/api/admin/login` 登录管理员(把 context cookie 切到 admin);
- 07 的「确认 A 登录」只检查 URL 是否含 `/auth`,不校验当前 cookie 身份;
- 若上一步残留登录态 + localStorage 仍是旧用户,则 `meId`(读 localStorage)与实际身份(admin/残留用户)不一致 → `addFriend` 走 403/身份不符 → FAIL。
- 清态(登出 + `localStorage.clear()`)后 07 恢复 12/12 PASS。

**教训**:脚本间的「清态」和脚本内的「身份断言」都要做——只靠 URL 判断登录态在共享 cookie 的模型下不可靠。

## 5. 教训(检查清单)

1. **双号/多用户 e2e:一用户一 context**(`browser.newContext()`),绝不用 `page.context().newPage()` 装第二个用户。
2. **脚本开头清态、结尾关 context**:登出 + 清 localStorage/sessionStorage,防止序列化残留影响下一次运行(同一 CLI 会话内连续跑多个脚本时尤其致命)。
3. **身份断言用服务端返回的身份**,不读 localStorage 猜测:如 `GET /user/profile` 返回的 id,而非 `persist:root` 里的旧值。
4. 看到「帧投进了错误用户的邮箱」「addFriend 神秘 403」这类现象,先怀疑身份模型(cookie 归属),再查业务代码。
