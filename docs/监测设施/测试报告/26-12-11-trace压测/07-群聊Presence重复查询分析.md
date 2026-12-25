# 07 群聊 Presence 重复查询分析

> 期次：`26-12-11-trace压测`。对应问题：P2「群聊下行重复查 presence」。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`08-Redis低载固定成本与Pipeline分析.md`](./08-Redis低载固定成本与Pipeline分析.md)。  
> 代码：`biz/internal/realtime/handleUplink.go`、`biz/internal/service/presence.go`、`biz/internal/service/downlink.go`（26-12-11 基线）。  
> 数据边界：**本期 S0–S5 全部是单聊场景，没有群聊压测数据**；本文是代码级分析与待验证优化方案，收益未实测。

---

## 一、结论

1. **代码确实重复查**：群聊路径先 `service.FilterOnline(fctx, participants)` 做一次 pipeline（ZSET 在线判定），之后 `service.FanoutDownlink(...)` 内部又调用 `ReplicaOfBatch(...)`；而 `ReplicaOfBatch` 返回的 `map[uid][]replica` 本身已经隐含“在线且有副本”，所以 `FilterOnline` 是纯重复。
2. **一次群消息至少多 1 次 Redis pipeline**：`ReplicaOfBatch` 本身要 2 段 pipeline（在线判定 + meta 解析）；再加群聊 `FilterOnline` 1 段 = **3 段 pipeline/群消息**；如果带 @ 提及，`handleUplink` 还会对 mentioned 再调一次 `FilterOnline`，最多再多 1 段。
3. **收益量级有限，不是当前吞吐主瓶颈**：S1 单聊 `redis.pipeline` p50 1.735 ms / p95 2.916 ms（n=1,399，约 2 段/消息）；群聊多一段大概同量级（1.7–3 ms，取决于成员数/Redis 负载）。相对 S1 root p50 17.3 ms 约 10% 量级，但**本期未测群聊，不能写成确定百分比**。
4. **优先级 P2**：应先做 01/03/04/05 的连接/冷路径/池优化；群聊去重与 pipeline 合并属于低风险降命令量优化，适合在稳态瓶颈解决后做。
5. **修复方式不是简单删除 `FilterOnline`**：必须保证离线成员不进入定向投递/fallback 语义，且 `FilterOnline` 的其它调用点（在线状态展示、@ 提及过滤等）不被破坏。建议让 `FanoutDownlink` 返回或复用 `ReplicaOfBatch` 的在线 map，或提供接收 replicas 的变体。

---

## 二、证据

### 2.1 当前代码路径

`biz/internal/realtime/handleUplink.go`（26-12-11 基线）：

```go
if isGroup {
    online, ferr := service.FilterOnline(fctx, participants) // pipeline 1: ZRangeByScore 判定在线
    ...
    targets = online
}
...
service.FanoutDownlink(fctx, targetIDs, "receiveMessage", res.Message) // 内部 ReplicaOfBatch
```

`biz/internal/service/downlink.go` `FanoutDownlink`：

```go
replicas, _ := ReplicaOfBatch(ctx, userIDs) // pipeline 2: 在线判定 + pipeline 3: HMGet meta
for _, uid := range userIDs {
    reps, ok := replicas[uid]
    if !ok || len(reps) == 0 || directDownlink == nil {
        fallback = append(fallback, uid)
        continue
    }
    ...
}
```

`biz/internal/service/presence.go` 注释已经明确：

> “群扇出路径不要与 `ReplicaOfBatch` 叠加使用。后者返回的 map 本身就是在线且有副本的用户集合，再调一次 `FilterOnline` 是纯重复的一次 pipeline。”
>
> “现状 handleUplink 仍保留这一调用（已知冗余，移除需与在线状态展示等调用点解耦）。”

### 2.2 Pipeline 数量对比

| 路径 | 调用 | 段数（Redis RTT） | 说明 |
|---|---|---:|---|
| 单聊消息（S0–S5） | `FanoutDownlink` → `ReplicaOfBatch` | 2 | 第一段 ZRangeByScore；第二段 HMGet meta；S1 n=1,399/698≈2.0 |
| 群聊消息（当前） | `FilterOnline` + `FanoutDownlink`(ReplicaOfBatch) | **3** | 多一段纯重复在线判定 |
| 群聊消息 + @ | 上述 + `FilterOnline(mentioned)` | **4**（若有 @） | mentioned 是 participants 子集，也可复用在线结果 |
| 群聊消息（优化后） | `ReplicaOfBatch` 一次 + 可选复用 replicas | 2（或 @ 不再多一次） | 需保留离线成员语义 |
| 进一步合并 `ReplicaOfBatch` | 每用户 Lua 或合并脚本 | 1（理论） | 需控制 key 数、Cluster 同槽；优先级更低 |

### 2.3 本期 S1 参考数据（单聊）

| 指标 | S1 |
|---|---:|
| `redis.pipeline` span 数 / trace | ~2.0（1,399/698） |
| `redis.pipeline` p50 / p95 / p99 | 1.735 / 2.916 / 4.297 ms |
| `biz.downlink.fanout` 包含耗时 | 约 3–7 ms（报告口径） |
| root p50 / p95 | 17.3 / 26.0 ms |
| `redis.pipeline` fast share | 27.0% |

> S1 是单聊；群聊多成员时 pipeline 内命令数更多、耗时可能更高，但本轮没有群消息样本，不能把 S1 数字直接当群聊收益。

---

## 三、机制与影响

### 3.1 一次群消息的 Redis 调用

```text
handleUplink（群聊）
  ├─ GetConversationMembers / 成员校验（可能 DB/缓存）
  ├─ FilterOnline(participants)                 ← pipeline 1（重复）
  │   └─ ZRANGEBYSCORE presence:{uid} × N
  ├─ FanoutDownlink(online)
  │   └─ ReplicaOfBatch
  │      ├─ pipeline 2: ZRANGEBYSCORE × N       ← 与 pipeline 1 完全重复
  │      └─ pipeline 3: HMGET presence:{uid}:meta × alive
  ├─ @ mentions（若有）
  │   ├─ MarkMentions（DB）
  │   └─ FilterOnline(mentioned)                ← 又一次在线判定，可按 participants 结果复用
  └─ FanoutDownlink(mentionIDs)                 ← 对 mention 目标再次 ReplicaOfBatch（2 段）
```

- 群消息主路径：3 段 pipeline；带 @ 时还可能 +1 段 `FilterOnline` + mention 的 `FanoutDownlink`（2 段 ReplicaOfBatch）；
- 影响：多 1–3 个 Redis RTT、更多 Redis 命令/连接占用；群越大，pipeline 命令数越多，耗时越高；
- 正确性不受影响（只是冗余查询），但在 Redis 压力高/连接池紧张时会放大延迟。

### 3.2 为什么不建议简单删除 `FilterOnline`

- `FilterOnline` 的返回语义是“至少一个设备在线”的 userId 集合；`FanoutDownlink` 当前接收 `targetIDs` 后会对每个目标再查 `ReplicaOfBatch`；
- 如果直接删除 `FilterOnline` 并把 `participants` 全部传给 `FanoutDownlink`，**离线成员会进入 `fallback` 分支**（publish/发布兜底），改变当前“离线不实时投递、等 sync”语义，也增加无谓 fallback；
- 因此需要让 `FanoutDownlink` 直接复用 `ReplicaOfBatch` 的结果（返回 online set 或接收 replicas），而不是把离线成员塞进去。

---

## 四、优化方案

### 4.1 推荐：FanoutDownlink 复用 ReplicaOfBatch 结果

**方案 A（低侵入）**：让 `FanoutDownlink` 返回它已经算出的 `replicas` map（或直接返回 online 集合）：

```go
// downstream 内部只调一次 ReplicaOfBatch
replicas, err := service.ReplicaOfBatch(ctx, participants)
online := make([]int64, 0)
for uid, reps := range replicas { if len(reps) > 0 { online = append(online, uid) } }
// 直接复用 replicas 做 direct/fallback，不再调用 FilterOnline
```

**方案 B（更清晰）**：给 `FanoutDownlink` 增加可传入 `replicas` 或“在线过滤”能力的函数，例如：

```go
func FanoutDownlinkWithReplicas(ctx, userIDs, replicas map[int64]replicaSet, typ, data) (online []int64)
```

调用方只做一次 `ReplicaOfBatch`，再用返回的 map 过滤 @ 提及：

```go
replicas, _ := service.ReplicaOfBatch(fctx, participants)
// 群主消息：只给 replicas 非空的成员
// @ mention：如果 mentioned ⊆ participants，可复用同一 map，不再 FilterOnline
```

要点：

1. **保留离线语义**：离线用户不进入 direct/fallback；仍走历史同步（`/user/sync`）；
2. **保留 `FilterOnline` API**：其它调用点（在线状态展示、REST 等）仍可用；只在群扇出路径去掉冗余；
3. **@ 提及复用**：mentioned 是 participants 子集（由 `ParseMentionIDs` 保证），可直接用同一 `replicas` map 过滤在线，不再调 `FilterOnline`；
4. **fallback 逻辑不变**：`FanoutDownlink` 原来对“在线但无副本/直发失败”的 fallback 仍保留；离线用户不因删除 FilterOnline 被错误加入 fallback。

### 4.2 可选：合并 `ReplicaOfBatch` 两段 pipeline

当前 `ReplicaOfBatch` 两段：
1. `ZRangeByScore` per user；
2. `HMGet meta` per alive user。

可选优化：用“每用户一次 Lua”同时完成 ZSET 活设备查询 + meta HMGet，然后放一个 pipeline（1 次 RTT）。注意：

- 每用户一个 Lua、N 个 key（`presence:{uid}` + `:meta`）；单脚本 key 数/集群同槽约束需评估；
- **Redis Cluster 前提**：`presence:{uid}` 与 `presence:{uid}:meta` 必须同槽；当前单实例可做，未来上 Cluster 要统一 hash tag 或保持两段；
- 当前 `ReplicaOfBatch` 已把 N 次单查压成 2 次 RTT，收益低于去重和连接/冷路径优化；建议 P2 后置。

### 4.3 不建议

- 不要直接删掉 `FilterOnline` 而把全部 `participants` 传给 `FanoutDownlink`（改变离线/ fallback 语义）；
- 不要在 `handleUplink` 内再复制一套在线判断逻辑；
- 不要为了省一次 pipeline 把 `@ mention` 的 `FanoutDownlink` 也合并到主 fanout：帧类型/目标不同，容易改变 ack/顺序语义；
- 不要在没有群聊压测前承诺量化收益。

### 4.4 预期收益

| 项目 | 预期 | 置信度 |
|---|---|---|
| 群消息 Redis pipeline | 3 → 2 段（主路径）；带 @ 时最多 4 → 2–3 段 | 高（代码结构决定） |
| 延迟 | 每少一段约省 1 次 Redis RTT+命令，约 1–3 ms 量级（取决于群大小/负载）；相对 S1 root 17 ms 约 10% 量级 | 中低（未实测群聊） |
| 吞吐/容量 | 降低 Redis 命令量和连接占用；不是当前第一瓶颈，提升有限 | 低（未压测） |
| 正确性 | 若保留离线语义，应与当前 direct/fallback 一致 | 需测试 |

---

## 五、验证计划与验收

### 5.1 群聊功能测试

| 用例 | 离线/在线组合 | 期望 |
|---|---|---|
| 群消息，所有成员在线 | 3 在线 | 每人收到 1 条 receiveMessage；direct 命中；无重复；ack 正常 |
| 群消息，部分离线 | 2 在线 1 离线 | 仅在线成员 direct；离线成员不 direct、不进 fallback 广播；`/user/sync` 仍可补拉 |
| 群消息 + @ 提及 | @ 在线/离线 | online 被 @ 收到 mention；离线不 direct；`mention_seq` 更新正确 |
| 多设备 | 同一用户多设备 | 按 replica/device 去重，无重复投递；direct 计数正确 |
| 直发失败 | 模拟 gateway 断开 | 仍走 fallback（与当前一致），不因去重丢 fallback |
| 离线用户 | 仅 offline | 不计入 direct/fallback；消息落库/同步正常 |

### 5.2 性能/观测验收

| 场景 | 观测 | 验收 |
|---|---|---|
| 群聊压测（如 100/300 人群） | `redis.pipeline` span 数/消息、`biz.downlink.fanout` p50/p95、RTT、错误率 | pipeline 段数下降（3→2）；延迟不退化；0 错误 |
| 单聊 S1 | 同参数 | 不受影响（API 兼容） |
| 大规模群（如 1000 人） | Redis 命令数、pipeline 耗时、fallback | 避免一次 pipeline 命令过多；必要时分批 |
| trace | `biz.downlink.fanout` 属性（direct/fallback users） | 与当前一致；无重复 fanout |

**验收**：

- 正确性用例全部通过；direct/fallback 计数与基线语义一致（离线不计入）；
- 群消息 pipeline 段数/消息减少；Redis CPU/命令数下降；
- 单聊不退化；
- 若做 ReplicaOfBatch 合并，需验证 Cluster 同槽/键数量边界。

---

## 六、风险与边界

1. **本期未覆盖群聊**：没有群聊发送/扇出压测数据，本文收益是代码级估算；上线前必须补群聊场景；
2. **离线语义**：删除冗余查询时最容易犯的错是把离线用户放进 `FanoutDownlink`，从而触发 fallback 广播；必须用群聊用例覆盖；
3. **@ 提及**：mentioned 可能不是 participants？`ParseMentionIDs` 只保留会话成员，但需确认逻辑；若不能保证子集，不能直接复用 replicas；
4. **多副本**：`ReplicaOfBatch` / fallback 行为与多副本强相关；本期单副本，多副本需另测；
5. **Cluster**：pipeline 合并/Lua 方案的键同槽前提未验证；当前单实例，不能假设未来 Cluster 可用。

---

## 七、证据与代码索引

| 材料 | 位置 |
|---|---|
| 群聊入口 | `biz/internal/realtime/handleUplink.go`（26-12-11 基线：`isGroup` → `FilterOnline` → `FanoutDownlink`） |
| FanoutDownlink | `biz/internal/service/downlink.go`（内部 `ReplicaOfBatch`、direct/fallback） |
| 重复查询注释 | `biz/internal/service/presence.go`（`FilterOnline` / `ReplicaOfBatch` 注释） |
| 两段 pipeline | `biz/internal/service/presence.go` `ReplicaOfBatch` |
| 本期 S1 pipeline 数据 | `data/s1_on_r1_trace_sample_1000.json` |
| 低载固定成本 | [`08-Redis低载固定成本与Pipeline分析.md`](./08-Redis低载固定成本与Pipeline分析.md) |
