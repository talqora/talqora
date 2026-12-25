# 01 DB 连接被 Redis 幂等写入持有分析

> 期次：`26-12-11-trace压测`。对应问题：P0「DB 连接被持有到 Redis 幂等写入之后」。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`02-幂等命中双重借连接分析.md`](./02-幂等命中双重借连接分析.md)、[`05-写池32与连接预算分析.md`](./05-写池32与连接预算分析.md)。  
> 数据：`data/s1_on_r1_trace_sample_1000.json`、`s3_on_r1_trace_sample_1000.json`、`s4_on_r1_trace_sample_1000.json`、`性能瓶颈与代码级优化分析.md` §3.1。  
> 代码位置为 26-12-11 基线（commit `3213883` + 工作树）；实施前以当前代码重核行号。

---

## 一、结论

1. **问题真实存在**：`persistSingleStatement` 在 `INSERT` 返回后、`MarkIdempotent`（Redis `SET`）完成前，一直持有写池连接；`persistWithTx` 在 `Commit` 后也仍持有连接直到幂等缓存写完。
2. **每条消息多占连接约 2 ms**：S1 `redis.set` p50 1.65 ms / p95 2.63 ms；S3 `redis.set` p95 3.52 ms；按报告口径约 2 ms，占 DB 连接持有时间约 20%–30%（S3 `biz.persist_message` p50 16.1 ms、pool acquire p50 6.9 ms，同期 SQL p50 4.1 ms）。
3. **影响主要是池占用/尾部，不是单条 RTT 的 2 ms**：把 `MarkIdempotent` 移到 `Release` 之后，消息仍要等 Redis SET 才返回；所以**单条 p50 基本不会因此下降 2 ms**。收益来自更早释放连接，减少其他消息的池排队，主要改善 p95/p99 和容量余量。
4. **量化**：3,000 msg/s × 2 ms ≈ **6 条连接当量**；写池 32 条时相当于约 **19%** 的并发容量被“等 Redis”占用（S3 场景，粗略量级，不是精确实测）。S1 1,000 msg/s 约 2 条当量。
5. **低风险、优先做**：正确性不依赖幂等缓存（DB 唯一索引仍是兜底）；Redis SET 失败只是失去快路径，后续重试会走 `ErrNoRows → dedupedResult` 回查数据库。需保证 Release 后不再访问 conn，并回归幂等重发。

---

## 二、证据

### 2.1 trace 实测

| 场景 | root p50 / p95 | `biz.persist_message` p50/p95 | `db.pool.acquire` p50/p95 | `db.query` p50/p95 | `redis.set` p50/p95 |
|---|---|---|---|---|---|
| S1（100×10，1k msg/s，698 完整 trace） | 17.3 / 26.0 ms | 12.8 / 22.3 ms | 4.37 / 12.84 ms | 3.97 / 7.91 ms | 1.65 / 2.63 ms |
| S3（150×20，3k msg/s，318 完整 trace） | 21.5 / 38.5 ms | 16.1 / 34.1 ms | 6.86 / 22.84 ms（报告 22.0） | 4.14 / 6.73 ms（报告 7.5） | 2.23 / 3.52 ms |
| S4（500×1，500 msg/s，500 完整 trace） | 60.4 / 119.2 ms | 55.2 / 114.8 ms | 39.73 / 74.03 ms | 2.98 / 5.65 ms | 2.28 / 4.32 ms |

> S3 报告采用完整 trace 318 条；样本分位与报告汇总可能有小数级差异，方向一致。

**读法**：

- `redis.set` 约 2 ms 是真实成本，且在 `biz.persist_message` 的关键路径内；
- `db.pool.acquire` 在 S3 p95 22.8 ms、S4 p95 74.0 ms，写池排队是主要等待之一；
- 连接在这 2 ms 内仍被占用，因此“池等待 + SQL + Redis SET”三者叠加时，连接持有时间被拉长。

### 2.2 代码路径

`biz/internal/service/message.go`（26-12-11 基线）：

```go
// persistSingleStatement
conn, err := db.AcquireWrite(ctx)
if err != nil { ... }
defer conn.Release()
m, err := scanMessage(conn.QueryRow(ctx, insertMessageSQL, ...))
if errors.Is(err, pgx.ErrNoRows) {
    return dedupedResult(ctx, input) // 此时 conn 仍未释放！
}
...
MarkIdempotent(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
return &PersistMessageResult{Message: m}, nil
```

`persistWithTx`：

```go
conn, err := db.AcquireWrite(ctx)
defer conn.Release()
tx, err := conn.Begin(ctx)
...
tx.Commit(ctx)
// commit 成功，连接仍被 defer 持有
for _, uid := range missing { ucExistsCache.Store(...) }
MarkIdempotent(ctx, ...)
return ...
```

### 2.3 单条时间线（S3/S1）

```text
AcquireWrite（等连接）
  → INSERT ... RETURNING（db.query）
  → scanMessage
  → MarkIdempotent（redis.set ≈ 2ms）   ← 连接仍被占用
  → Release
  → FanoutDownlink（后续 Redis/downlink）
```

在 `MarkIdempotent` 期间，该连接不能服务其他消息；高并发时池中可用连接减少，其他消息的 `AcquireWrite` 排队时间上升。

---

## 三、机制与影响

### 3.1 为什么连接持有会被放大

- 每条消息的 DB 连接持有时间 = 池等待之后的 SQL 执行 + 结果扫描 + Redis 幂等 SET；
- S3 3,000 msg/s 下，2 ms 的 Redis SET 意味着平均约 6 条连接被“等 SET”占用；如果 Redis 抖动（p95 3.5 ms），瞬时占用可到 ~10 条；
- 32 条写池被 6–10 条无谓占用，等价于有效池只剩 22–26 条；这会把原本接近边界的排队进一步放大；
- S3 的 `db.pool.acquire` p95 22.8 ms、slow trace 的池增量 +28.0 ms，与“有效池变少”方向一致，但本期没有做隔离 A/B，不能把全部池等待归因给这一项。

### 3.2 正确性为什么不受影响

- 幂等缓存 `MarkIdempotent` 只是**快路径**：即使 Redis SET 失败，DB 的 `uniq_msg_idem` 唯一索引仍阻止重复消息；
- 重试到达时，`INSERT ... ON CONFLICT DO NOTHING` 返回 `ErrNoRows`，走 `dedupedResult` 回查首次消息；
- 因此“先释放连接再 SET”不改变幂等语义；但需要保证：
  1. `scanMessage` 已把结果复制到内存，Release 后不再使用 `conn`；
  2. `persistWithTx` 必须 `Commit` 成功后才能 Release；失败/回滚路径也要释放；
  3. `MarkIdempotent` 放在 Release 后，仍使用原 `ctx`，不能因连接释放影响 trace parent。

### 3.3 潜在风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 提前释放后仍访问 conn | 例如在 Release 后调用 `conn.QueryRow` | 明确分界：Release 前完成所有 DB 操作；scan 结果落内存 |
| 幂等缓存失败窗口 | SET 失败后短时间重试可能走 DB 回查 | DB 唯一索引兜底；回归测试；可观测 `MarkIdempotent` 失败告警 |
| 误释放/重复释放 | defer + 显式 Release 双释放 | 用 `released` 标记或集中释放函数；单测/race |
| 事务未提交就释放 | `persistWithTx` 在 Commit 前 Release 会破坏原子性 | 严格在 Commit 成功返回后 Release；rollback 路径也释放 |
| 异步化诱惑 | 把 MarkIdempotent 做成异步 goroutine | 会扩大重试回查窗口、可能乱序/丢缓存；建议先同步但提前释放，异步另行验证 |

---

## 四、优化方案

### 4.1 最小改动（推荐先做）

```go
conn, err := db.AcquireWrite(ctx)
if err != nil { return nil, err }
released := false
release := func() {
    if !released {
        conn.Release()
        released = true
    }
}
defer release()

m, err := scanMessage(conn.QueryRow(ctx, insertMessageSQL, ...))
if errors.Is(err, pgx.ErrNoRows) {
    release()
    return dedupedResult(ctx, input)
}
if err != nil {
    return nil, err // defer release
}
release() // INSERT 成功、结果已扫描，立即归还连接
MarkIdempotent(ctx, input.ConversationID, input.SenderID, input.ClientMsgID)
return &PersistMessageResult{Message: m}, nil
```

`persistWithTx`：

```go
conn, err := db.AcquireWrite(ctx)
...
tx, err := conn.Begin(ctx)
...
if err := tx.Commit(ctx); err != nil { return nil, err }
conn.Release() // Commit 成功即释放；defer 兜底用 released 标记
// 释放后再写进程缓存 / MarkIdempotent
for _, uid := range missing { ucExistsCache.Store(...) }
MarkIdempotent(ctx, ...)
```

要点：

1. `ErrNoRows` 分支先 Release 再 `dedupedResult`，同时消除“占一条再借第二条”（见文档 02）；
2. `persistWithTx` 的 rollback/defer 必须保证只释放一次；
3. 不在 `Release` 后访问 `conn`/`tx`；
4. 不建议本轮直接把 `MarkIdempotent` 异步化；先做“同步 SET + 提前 Release”的单变量 A/B。

### 4.2 预期收益（保守）

| 指标 | 预期 | 说明 |
|---|---|---|
| 连接占用当量 | 3k msg/s 约 -6/32；1k msg/s 约 -2/32 | 基于 2 ms 平均值；不是实测 A/B |
| 单条 root p50 | 基本不变或微小变化 | Redis SET 仍在消息返回路径上，不省这段 RTT |
| `db.pool.acquire` p95 / slow trace | 可能改善，需 A/B；不能承诺具体百分比 | 池排队受负载、随机分布影响 |
| 高负载容量余量 | 等效多约 6 条连接；在 3k 附近可能有感 | 不是 2× 提升；不能替代冷路径/池大小优化 |
| 正确性 | 不变 | DB 唯一索引兜底；需回归重发 |

### 4.3 不做什么

- 不把 `MarkIdempotent` 延迟到 `FanoutDownlink` 之后：会把幂等快路径窗口拉长，且下行失败不应影响幂等记录；
- 不在未验证前改成异步 Redis 写；
- 不把连接释放与 `db.query` 合并成模糊操作，保留 trace 边界便于验证。

---

## 五、验证计划与验收

| 组 | 变更 | 场景 | 观测 |
|---|---|---|---|
| 基线 | 当前 Release 顺序 | S1（1k）、S3（3k）、S4（500 连接） | root p50/p95/p99、`db.pool.acquire` p50/p95、`biz.persist_message`、`redis.set`、错误率 |
| A | INSERT 后先 Release 再 MarkIdempotent | 同上 | 同上；对比 `db.pool.acquire` p95 和 slow-fast |
| B | A + `persistWithTx` 同步修改 | S4 冷路径 | 首条消息 p95、事务正确性 |
| C | A + 写池 48（后续，依赖 05） | S3 | 池 p95/吞吐边界 |

**验收**：

- 正确性：同 clientMsgId 重发 5 次只落一条；幂等命中路径正常；`seq` 唯一；`ack == sent`；
- Redis SET 失败注入：消息仍成功（或按既有错误语义重试），不重复落库；
- trace：`MarkIdempotent` 仍在 `biz.persist_message` 内、`db.pool.acquire` 前置边界清楚；`Release` 后无 DB 子 span；
- 性能：S3 p95 不退化，`db.pool.acquire` p95 有改善趋势；若 p50 不变是预期，不误判无效；
- 每项至少 2 轮，与 A/A 底噪（p99 约 16.7% 相对差）比较。

---

## 六、风险与边界

1. 本期是 trace 诊断，不是隔离 A/B；2 ms 和 6 条连接当量是量级估算，实际收益受排队/并发影响；
2. 连接释放只解决“无谓占用”，不解决冷路径、Redis 慢、池太小；需要与文档 02/04/05 一起排优先级；
3. 生产多副本时连接预算更紧，任何延长/缩短持有时间都要结合 `max_connections` 和 PgBouncer；
4. 代码行号/调用路径以本期基线为准，当前工作树可能已有 outbox/其他提交；实施前重新核对。

---

## 七、证据与代码索引

| 材料 | 位置 |
|---|---|
| S1 trace 样本 | `data/s1_on_r1_trace_sample_1000.json` |
| S3 trace 样本 | `data/s3_on_r1_trace_sample_1000.json` |
| S4 trace 样本 | `data/s4_on_r1_trace_sample_1000.json` |
| 原始瓶颈分析 | `性能瓶颈与代码级优化分析.md` §3.1 |
| 连接释放/幂等顺序 | `biz/internal/service/message.go`（26-12-11 基线 `persistSingleStatement` / `persistWithTx`） |
| 幂等写入 | `biz/internal/service/seq.go` `MarkIdempotent` |
| 幂等唯一索引/回查 | `message.go` `findByIdemKey`、`dedupedResult`（见文档 02） |
