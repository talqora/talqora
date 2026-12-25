# 08 Redis 低载固定成本与 Pipeline 分析

> 期次：`26-12-11-trace压测`。对应问题：P2「Redis 命令是低载 p50 的固定成本」。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`07-群聊Presence重复查询分析.md`](./07-群聊Presence重复查询分析.md)。  
> 数据：`data/s1_on_r1_trace_sample_1000.json`、`data/s5_on_r1_trace_sample_1000.json`、`Trace压测分析报告.md` §3.1。  
> 代码为 26-12-11 基线；优化方案中涉及命令合并的项需单独压测，不能只凭 DB 层/命令数推断端到端收益。

---

## 一、结论

1. **低载 p50 的固定成本主要在 DB 查询 + Redis 命令**：S1 root p50 17.3 ms，其中 `db.query` 31.3%、`redis.pipeline` 27.0%、`redis.evalsha` 16.0%、`redis.set` 11.5%；Redis 三项合计约 **54.5%**。
2. **S5 长稳态同样**：root p50 19.5 ms；`db.query` 29.2%、`redis.pipeline` 26.4%、`redis.evalsha` 15.2%、`redis.set` 11.2%；Redis 合计约 52.8%，没有随时间累积变化。
3. **绝对量级**：S1 `redis.pipeline` p50 1.735 ms（每消息约 2 段）、`redis.evalsha` p50 2.274 ms、`redis.set` p50 1.646 ms；S5 分别为 1.985 / 2.519 / 1.902 ms。每条命令都包含取 Redis 连接 + RTT + 执行。
4. **当前不是高吞吐第一瓶颈**：S3 3k/s 的 slow-fast 第一是 `db.pool.acquire` +28.0 ms，Redis 项只有 +0.1–2.7 ms；S2/S4 延迟主要由池/冷路径解释。因此 Redis 优化优先级低于文档 01/03/04/05。
5. **可优化但收益有限**：`ReplicaOfBatch` 2 段 pipeline、`MarkIdempotent` 同步 SET（连接释放后可重叠，但不省 RTT）、合并 Lua 已将发号/幂等/限流 3 次往返降到 1 次（26-11-21）。进一步合并 pipeline 可省 1 次 RTT 约 1.7–2 ms p50，但受集群同槽/语义约束，不能承诺端到端大幅提升。

---

## 二、证据

### 2.1 S1（100×10，1k msg/s，698 条完整 trace）

| 阶段 | fast self 占 root | span p50 | p95 | p99 | 每 trace span 数 |
|---|---:|---:|---:|---:|---:|
| `db.query` | 31.3% | 3.973 ms | 7.905 ms | 12.365 ms | ~1.0 |
| `redis.pipeline` | 27.0% | 1.735 ms | 2.916 ms | 4.297 ms | ~2.0（1,399/698） |
| `redis.evalsha` | 16.0% | 2.274 ms | 3.812 ms | 7.167 ms | ~1.0 |
| `redis.set` | 11.5% | 1.646 ms | 2.631 ms | 3.701 ms | ~1.0 |
| `biz.alloc_seq`（包含） | — | 2.283 ms | 3.883 ms | 7.176 ms | 1 |
| `biz.persist_message`（包含） | — | 12.818 ms | 22.262 ms | 42.175 ms | 1 |

> fast 组是 root ≤ p50 的 trace；share 是每个 trace 的 stage self/root 中位数，不是总和占比；各项来自 `stage_share_of_root_fast`。

### 2.2 S5（100×5，500 msg/s，120s，1000 条完整 trace）

| 阶段 | fast self 占 root | span p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `db.query` | 29.2% | 4.011 ms | 7.733 ms | 12.844 ms |
| `redis.pipeline` | 26.4% | 1.985 ms | 3.416 ms | 5.012 ms |
| `redis.evalsha` | 15.2% | 2.519 ms | 4.205 ms | 6.753 ms |
| `redis.set` | 11.2% | 1.902 ms | 2.896 ms | 3.801 ms |

- S5 发送 59,700 条，持续 120 s（100 连接 × 5 msg/s），root p50 19.5 / p95 27.6 / p99 34.2 ms；没有随时间抬升；
- 低载 500 msg/s 下仍有 ~53% root 在 Redis 固定成本上，说明这不是连接池饱和，而是消息路径本身的命令数量/往返。

### 2.3 一条消息实际发生多少 Redis 操作

以单聊热路径（S1/S5）为例（按 span 计数近似）：

| 操作 | 对应代码/阶段 | 次数/消息 | 说明 |
|---|---|---:|---|
| `redis.evalsha`（合并 Lua） | `AllocSeq`：限流 + 幂等 + 发号 | 1 | 26-11-21 前是 3 次独立往返，现在 1 次 |
| `redis.set` | `MarkIdempotent` | 1 | 在 `biz.persist_message` 内，连接尚未 Release（文档 01） |
| `redis.pipeline` | `FanoutDownlink` → `ReplicaOfBatch` | 2 | 第一段 ZRangeByScore 在线判定；第二段 HMGet meta |
| 合计 | | **4 次 Redis 客户端操作/消息** | 2 段 pipeline 在 S1 trace 中约 2.0 span/消息 |

> `redis.pipeline` 一次 pipeline 只记一个 span；服务端命令数更多（每个用户一条命令）。群聊会在上述基础上再多 `FilterOnline` 等（文档 07）。

### 2.4 为什么是“低载固定成本”

- 低载下连接池/Redis 未饱和，单条命令的耗时主要是 RTT + 调度 + Redis 单线程处理；
- S1 `redis.set` p50 1.65 ms，接近同机一轮 Redis 往返的基线成本；即使没有竞争，也不能降到 0；
- 多条命令串行执行（发号 → DB INSERT → SET → pipeline），所以每条命令的 RTT 累加；
- 26-11-21 合并 Lua 省掉 2 次往返后，端到端 p50 并未等比例改善（报告记录合并后 3.102→1.023 次/条，但 p50 24→24ms，省下的 3.71ms 中 2.80ms 被下游 PG 排队吸收）——这是“命令量下降 ≠ 端到端等比例下降”的直接先例。

---

## 三、机制与影响

### 3.1 固定成本链

```text
消息上行（S1 1k msg/s）
  ├─ redis.evalsha（发号/限流/幂等检查）  ~2.3 ms
  ├─ db.pool.acquire + db.query（INSERT）  ~4.4 + 4.0 ms
  ├─ redis.set（MarkIdempotent）           ~1.6 ms
  ├─ biz.fanout
  │  ├─ redis.pipeline #1（在线判定）       ~1.7 ms
  │  ├─ redis.pipeline #2（meta 解析）      ~1.7 ms
  │  └─ biz.downlink.send / gateway downlink ~3–7 ms（含子段）
  └─ gateway ack
```

- 这些阶段串行在消息处理路径上；低载 p50 主要就是这些固定 RTT/执行之和；
- 池等待/冷路径会把这条链在部分场景放大（S2/S3/S4），但不是 Redis 自身变慢；
- Redis 的优化应关注**减少串行往返/命令量**，不是扩容或增大 Redis 池（没有证据显示低载 Redis 池等待）。

### 3.2 影响

1. **低载延迟下限**：即使没有队列，root p50 也在 17–20 ms；用户对单聊“发出去到 ack”的体感受此限制；
2. **高载放大**：S3 slow-fast 中 Redis evalsha +2.7 ms、pipeline +0.5 ms，虽不是第一增量，但会增加尾部；
3. **群聊放大器**：群消息多一次 `FilterOnline`（文档 07），带 @ 时更多；群越大，pipeline 内命令数越多；
4. **不能误判为 Redis 瓶颈**：S1/S5 Redis CPU/连接池无异常证据；优化方向应是命令/往返，不是“加 Redis 池/加机器”。

---

## 四、优化方案

> **先做低风险、可验证项；不把异步/合并带来的正确性风险当默认方案。**

| # | 方案 | 省什么 | 风险/约束 | 预期 |
|---|---|---|---|---|
| 1 | **群聊移除重复 `FilterOnline`**（文档 07） | 群消息少 1 段 pipeline；带 @ 可能更多 | 保留离线语义；需群聊用例 | 群聊约 -1 个 RTT（1.7–3 ms 量级）；单聊无影响 |
| 2 | **`ReplicaOfBatch` 两段 pipeline → 1 次**（每用户 Lua 或合并脚本 + pipeline） | 单聊少 1 次 Redis RTT（约 1.7–2 ms p50 量级） | 键必须同槽（`presence:{uid}` 与 `:meta`）；Cluster 需 hash tag；脚本 key 数量要控制；当前单实例可先验证 | 单聊 p50 可能 -1–2 ms；需 A/B；不改变命令数，只省 RTT |
| 3 | **连接释放后再 `MarkIdempotent`**（文档 01） | 不省 Redis RTT；缩短 DB 连接持有 | 幂等语义不变；见文档 01 | 对 Redis p50 无直接收益；改善池尾延迟 |
| 4 | **`MarkIdempotent` 异步化** | 消息关键路径去掉 SET 的 1.6–1.9 ms | 扩大重试回查窗口；异步丢缓存/乱序风险；需保证 DB 唯一索引兜底；可能增加 DB 回查 | 高风险，不建议先做；如做必须单变量 A/B |
| 5 | **把 `redis.set` 与其它命令合并** | 减少 1 次 RTT？ | 幂等记录必须在 INSERT 成功后写；无法与发号 Lua 合并（发号时不知道是否已有消息）；与 fanout 合并会拖长幂等窗口 | 不建议 |
| 6 | **本地缓存 presence/replica** | 减少 pipeline | 多副本/断线/过期一致性风险；Redis 已很快 | 不建议 |
| 7 | **减少 DB 查询固定成本** | `db.query` 31% root | 不在本文范围；见 26-12-06 WAL/索引等；低载单条 INSERT 需要 DB 持久性 | 另一条线 |

### 4.1 推荐先做

1. 文档 07 的群聊去重（需先补群聊压测）；
2. `ReplicaOfBatch` 合并做单变量 A/B（先单实例，保留两段 pipeline 作为回退）；
3. 不在低载 Redis 上做“扩容/加大池”的无效优化；当前证据不支持。

### 4.2 预期收益（保守）

- 单聊去掉 1 次 pipeline RTT：root p50 17.3 ms → 约 15–16 ms（**方向性，未实测**；且可能像 26-11-21 合并 Lua 一样，部分收益被下游 PG 排队吸收，尤其 S3）；
- 群聊去掉 1 次重复 pipeline：每群消息少 1 个 RTT + 更少 Redis 命令；
- 真正的吞吐/Knee 提升仍主要靠文档 01/04/05 的连接/池/冷路径；Redis 优化是低载体验的补充。

---

## 五、验证计划

| 组 | 变更 | 场景 | 观测 |
|---|---|---|---|
| 基线 | 当前 2 段 pipeline | S1（1k）、S5（5×100×120s）、群聊（待补） | root p50/p95、`redis.pipeline` span 数/p50、Redis 命令数、错误率 |
| A | 群聊去重（07） | 群聊 100/300 人 | pipeline 段数、fanout 耗时、direct/fallback |
| B | ReplicaOfBatch 合并（单实例） | S1/S5 | pipeline span 数、p50/p95、Redis CPU、错误率 |
| C | B + 连接释放（01） | S3 3k/s | 对比 p50/p95；检查收益是否被池吸收 |

**验收**：

- 功能：消息 ack、幂等、下行 direct/fallback 与基线一致；群聊离线语义正确；
- 性能：pipeline RTT 下降，但若 root p50 被下游吸收，记录“命令量下降、端到端无显著收益”，不要硬写成提升；
- 稳定性：Redis 错误/超时为 0；无连接泄漏；无脚本 `NOSCRIPT`/Cluster `CROSSSLOT` 错误；
- 可观测：`redis.pipeline`/`evalsha`/`set` span 数可对比；trace 完整率不下降（注意 S3 已有 Collector refused，文档 09）。

---

## 六、风险与边界

1. 本期 S1/S5 单聊，无群聊实测；群聊收益需单独压测；
2. `ReplicaOfBatch` 合并需要确认 Redis 单实例/Cluster 拓扑与键同槽；当前单实例不等于生产可用；
3. 低载 p50 还包含 DB 查询 31%；只优化 Redis 不可能把 p50 降到个位数；
4. 26-11-21 已验证“合并命令省 RTT 但 p50 不一定等比例下降”，本轮必须做端到端 A/B；
5. 异步 `MarkIdempotent` 影响幂等窗口/重试，不列为推荐先做。

---

## 七、证据与代码索引

| 材料 | 位置 |
|---|---|
| S1 trace 样本 | `data/s1_on_r1_trace_sample_1000.json` |
| S5 trace 样本 | `data/s5_on_r1_trace_sample_1000.json` |
| 本期分析 | `Trace压测分析报告.md` §3.1；`性能瓶颈与代码级优化分析.md` §3.7 |
| Redis 指标 | `redis_cmd_duration_seconds{cmd}`、`redis_errors_total`；`biz/internal/db/observability.go` |
| 发号/幂等 | `biz/internal/service/seq.go`：`AllocSeq`（合并 Lua）、`MarkIdempotent` |
| 下行副本查询 | `biz/internal/service/presence.go`：`ReplicaOfBatch`；`biz/internal/service/downlink.go` |
| 历史合并 Lua 收益 | 26-11-21 `合并Lua优化/合并Lua优化压测报告.md` |
