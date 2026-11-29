# 26-11-29 新设备 lastDseq=0 跳过 resume 导致来电恢复偶发失败 — 复盘

> 结论先行:**e2e 第一轮通过、第二轮失败,根因是「lastDseq=0 时不发 resume」的条件判断——新设备没收到过任何带 dseq 的帧,lastDseq 恒为 0,但它错过的邮箱帧(dseq 从 1 起)永远不会被重放。第一轮 PASS 是断网期间旧连接侥幸复活的假阳性。** 修复:onopen 无条件发 resume。教训:恢复协议的触发条件不能依赖「有过历史」,要看「可能有缺口」。

---

## 1. 背景

《后台挂起恢复与可靠投递方案》落地后,客户端 Resume 流程为:

```
WS onopen → 若 lastDseq > 0 → 发 resume{deviceId, lastDseq}
gateway → 从 gw:inbox:<uid>:<dev> 重放 dseq ∈ (lastDseq, +inf] 的缺口帧
```

e2e 场景「短断网来电恢复」:B 断网 → A 拨打(帧进 B 的邮箱)→ B 恢复 → 重放 → 自动振铃。

## 2. 现象(偶发失败,首轮侥幸通过)

- **第一轮**:9/9 PASS,「短断网恢复后自动重新振铃」通过。
- **第二轮**:同脚本重跑,该用例 FAIL,其余 8 项全过。
- 重跑多次,该用例持续 FAIL——典型「首轮偶然通过,之后稳定失败」。

## 3. 排查过程

1. **怀疑时序**:拨打与恢复的间隔 2s 是否不够?加长到 5s 仍 FAIL,排除。
2. **查 Redis 邮箱**:`gw:inbox:<B>:<dev>` 里 call:start 帧**存在**(服务端入箱正常),排除服务端问题。
3. **查网关日志**:B 恢复后新连接建立,但没有任何重放行为(网关侧 resume 帧根本没收到)→ 问题锁定在客户端「没发 resume」。
4. **读客户端代码**:onopen 里 resume 发送条件是 `if (this.lastDseq > 0)`——B 是每轮新注册的用户,从没收到过带 dseq 的帧,lastDseq 恒为 0 → **永不发 resume**。
5. **解释首轮为什么 PASS**:首轮跑完前一个场景时,B 断网 2s 内网关的旧连接尚未被读超时(60s)踢除;恢复网络后旧连接复活,定向投递的 call:start 经 send 缓冲延迟写出,实时送达而非重放。第二轮起该旧连接路径不再成立(断网窗口更长),依赖重放的用例就稳定失败。

## 4. 根因

「lastDseq=0」被当成「从未错过任何帧」,但语义上它只表示「本端未确认过任何帧」:

- 服务端 dseq 从 1 起分配,邮箱里有帧时其 dseq 必然 ≥ 1;
- lastDseq=0 的新设备**恰恰是最可能错过帧的设备**(它从未收到过帧);
- 判断「该不该重放」的权威在服务端(邮箱是否有缺口),不在客户端(有没有历史位点)。

修复后的代码(`web/src/ws/wsClient.ts:221-224`):

```ts
this.ws.onopen = () => {
  this.reconnectAttempt = 0;
  this.startHeartbeat();
  // Resume:按持久化位点索要设备邮箱缺口帧(后台/断连期间错过的瞬态事件:来电等)。
  // 无条件发送:lastDseq=0 的新设备也可能有邮箱帧(服务端 dseq 从 1 起),服务端按 after=0 全量重放。
  this.ws!.send(JSON.stringify({ type: 'resume', data: { deviceId: getDeviceId(), lastDseq: this.lastDseq } }));
};
```

服务端语义本就支持 after=0(`gateway/internal/mailbox/mailbox.go` 的 `Replay`:`after > 0` 才用开区间下界,0 时 `-inf` 全量重放)——**修复只在客户端,服务端零改动**。

## 5. 连带修复:单测断言适配

无条件 resume 后,`wsClient.test.ts` 里所有「精确匹配 sent 数组」的断言全部失效(sent 首位多了一帧 resume)。修复方式:新增按 type 过滤的 helper,不再断言整数组:

```ts
// onopen 无条件发 resume,精确断言前先按 type 过滤。
const sendsOf = (ws: FakeWebSocket, type: string): string[] =>
  ws.sent.filter((s) => JSON.parse(s).type === type);
```

并新增「新设备(lastDseq=0)onopen 也发 resume」单测,把该坑钉死:

```ts
it('新设备(lastDseq=0)onopen 也发 resume(服务端按 0 全量重放)', () => {
  const c = new WsClient();
  c.connect('/ws');
  last()!.simulateOpen();
  const resume = JSON.parse(last()!.sent[0]);
  expect(resume.type).toBe('resume');
  expect(resume.data.lastDseq).toBe(0);
  c.disconnect();
});
```

## 6. 教训(检查清单)

1. **恢复/重放协议的触发条件放「可能有缺口」而非「有过历史」**:位点为 0、空列表、空集合等「空值」往往不代表「无缺口」,把重放决策交给服务端(它持有权威)。
2. **首轮 PASS 不等于稳定**:依赖「连接侥幸存活」的假阳性会掩盖缺陷;怀疑偶发问题时,加长故障窗口重跑,并查权威数据(邮箱/DB)确认路径真实走过。
3. **协议行为变更后,精确匹配的测试要同步升级**:sent 数组断言改按 type 过滤,并为新行为补正向用例(0 位点也发 resume)。
