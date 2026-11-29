# 26-11-29 CDP 断网模拟不触发浏览器 online 事件 — 复盘

> 结论先行:**用 CDP `Network.emulateNetworkConditions` 模拟断网,只切断网络层,不会派发浏览器的 `window.online/offline` 事件;若前端依赖这些事件触发回前台重同步(如 `useAppResync`),恢复网络后必须手动 `dispatchEvent(new Event('online'))` 才能走真实链路。** 这是模拟与真实环境的语义差,不是前端 bug。

---

## 1. 背景与现象

后台恢复 e2e 用 CDP 断网模拟「浏览器后台挂起 + 网络不可达」:

```js
const cdp = await pageB.context().newCDPSession(pageB)
await cdp.send('Network.emulateNetworkConditions', {
  offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
})
```

恢复网络后,期望 B 页面的 `useAppResync` 自动执行「探测 → 重连/Resume → resync」。首版脚本恢复网络后只做:

```js
await cdp.send('Network.emulateNetworkConditions', { offline: false, ... })
```

结果:恢复后 B 页面**没有任何 resync 动作**,断言超时。

## 2. 根因

前端 `useAppResync` 的触发源是三个浏览器事件(`web/src/hooks/useAppResync.ts`):

```ts
document.addEventListener('visibilitychange', onVisible);
window.addEventListener('online', onVisible);
window.addEventListener('pageshow', onVisible);
```

而 CDP 的 `emulateNetworkConditions` 只是 DevTools 协议层的网络条件模拟:

- 它**不会**触发浏览器 JS 的 `online/offline` 事件(真实断网/恢复时由网络栈派发);
- 恢复后 WS 重连虽可能由底层退避定时器自然完成,但 **resync 这一环完全依赖事件驱动**,不触发事件 = 不做重同步;
- 真实用户切后台再回来,`visibilitychange`/`online` 由浏览器自动派发,前端逻辑正确——问题只出在模拟手段上。

## 3. 修复

恢复网络后显式派发事件,等价模拟「浏览器感知到网络恢复」:

```js
await cdp.send('Network.emulateNetworkConditions', {
  offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
})
await pageB.evaluate(() => window.dispatchEvent(new Event('online')))
```

随后 resync 立即触发,断言通过(连续两轮 9/9)。

## 4. 为什么这样修是「等价」的

- CDP 负责**网络层事实**(可达/不可达);
- `dispatchEvent('online')` 负责**浏览器事件层事实**(网络恢复通知);
- 两者组合 = 真实浏览器断网恢复的完整信号,链路其余部分(WS 探测、Resume、REST 拉取)与生产完全一致。

## 5. 教训(检查清单)

1. **CDP 网络模拟只给「网络事实」,不给「浏览器事件」**:凡被测代码监听 `online/offline/visibilitychange/pageshow`,模拟后都要手动补事件派发。
2. **模拟类测试先想清楚「信号从哪来」**:列出被测逻辑依赖的浏览器信号,逐个确认模拟手段是否真的发出了该信号,而不是只确认「结果网络通没通」。
3. 同类坑:模拟后台用 `Emulation.setPageVisibilityOverride` 时同样要配合 `visibilitychange` 派发(或直接用该 CDP 命令触发);headless 下没有真实 tab 切换。
