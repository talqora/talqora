# 26-11-29 ringing 超时竞态防护:「到点重读会话」即防竞态 — 复盘

> 结论先行:**「呼叫 30s 未接自动收场」的超时定时器与 accept/reject/end 并发时,不需要引入额外的 epoch/CAS——到点「重读会话状态,仍 ringing 才收场」就是完整的竞态防护,因为所有终态路径(接听/拒接/挂断)都已先改状态或删会话。** 这是「用权威状态重读代替乐观定时器」的最小正确解。

---

## 1. 背景

《后台挂起恢复方案》新增 ringing 超时:主叫发起 `call:start` 后 30s 无人接听,服务端自动结束会话并记未接来电。定时器挂出后,与它竞争的路径有:

- `call:accept` → `MarkAccepted`:状态 `ringing → connected`;
- `call:reject` → `ClearSession`:会话删除;
- `call:end`(主叫主动挂断)→ `ClearSession`:会话删除。

## 2. 竞态风险(如果不防护)

若定时器到点**无条件**收场,可能出现:

- 被叫在 29.9s 接听,30s 定时器仍把刚 `connected` 的会话清掉 → 双方通话被「超时」误杀;
- 定时器与 accept 并发读改写,状态被覆盖。

## 3. 修复:重读即防竞态(`biz/internal/realtime/callRelay.go:57-78`)

```go
// ringing 超时:到点重读会话,仍 ringing(无人接听/未 cancel)才收场——
// 重读即防竞态(accept/reject/end 都会清会话或改状态),无需额外 epoch。
callerPayload := rawJSON(data)
go func() {
	time.Sleep(service.RingTimeout())
	cur, err := service.GetCallSession(context.Background(), callID)
	if err != nil || cur == nil || cur.Status != "ringing" {
		return   // 会话已不存在或已不再振铃:接听/拒接/挂断已先一步发生,定时器静默退出
	}
	cleared, err := service.ClearSession(context.Background(), callID)
	...
	// 广播双方 call:end(reason=timeout)+ 记未接来电
}()
```

要点:

1. **重读是判定**:到点先 `GetCallSession`,只有「会话存在且状态仍是 ringing」才继续;
2. **ClearSession 幂等**:即便极端竞态下两个 goroutine 同时通过判定,`ClearSession` 是删键操作,重复执行无害,广播可能多发一次 `call:end`——客户端按 callId 幂等(现有 `processedEvents`/`handleCallEnd` 的 callId 匹配),可接受;
3. **不引入 epoch**:这里不需要像通话 grace 那样用 `GraceEpoch` 防「在途定时器跨副本失效」——grace 场景是「属主掉线后 12s 内允许 rejoin 改状态」,定时器必须能识别「状态变了」;ringing 场景所有终态都会**删除会话或改变状态**,重读已能识别,再上 epoch 是过度设计。

## 4. 对比:同样是定时器,为什么 grace 用 epoch 而 ringing 不用

| | 通话 grace(reconnecting) | ringing 超时 |
|---|---|---|
| 竞争路径 | rejoin 会**把状态改回 connected 并保留会话** | 所有终态**删会话或改终态** |
| 重读能否识别「已恢复」 | 能(status 变了),但跨副本定时器需要知道「是第几轮 grace」→ 用 epoch | 能(状态非 ringing 即退出) |
| 是否需要 epoch | 需要(防旧定时器误杀新一轮 grace) | **不需要**(没有「回到 ringing」的路径) |

## 5. 教训(检查清单)

1. **定时器收场的通用模板**:`Sleep → 重读权威状态 → 满足前置条件才动作`。把「该不该收场」的判定从「定时器挂出时」推迟到「到点时」。
2. **竞态防护按竞争路径的强度分级**:终态不可逆(删/改终态)用重读就够;可逆状态(可恢复回原状)才需要 epoch/CAS 之类代际标记。
3. **广播的幂等交给消费端**:服务端不必为「多广播一次」加锁,客户端按 callId 去重是既有能力,复用即可。
