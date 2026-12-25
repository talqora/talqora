# 03 冷路径 DB 调用与 Trace 归因分析

> 期次：`26-12-11-trace压测`。对应问题：P0「冷路径的 DB 连接没有走 `AcquireWrite`，池等待落在父 span 的 self time 里」。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`04-首条消息冷路径放大分析.md`](./04-首条消息冷路径放大分析.md)、[`02-幂等命中双重借连接分析.md`](./02-幂等命中双重借连接分析.md)。  
> 数据：`data/s2_on_r1_trace_sample_1000.json`、`data/s3_on_r1_trace_sample_1000.json`、`data/s4_on_r1_trace_sample_1000.json`、`性能瓶颈与代码级优化分析.md` §3.3。  
> 代码位置为 26-12-11 基线；实施前以当前代码重核。

---

## 一、结论

1. **这不是 SQL 慢，而是观测缺口 + 连接获取路径不统一。** `ensureConversation`、`loadNextSeqFromPG`、`findByIdemKey`、`MarkMentions`、`bumpSeqDB` 仍直接调用 `db.PG().Exec/QueryRow`；pgxpool 内部取连接（可能排队）没有单独的 `db.pool.acquire` span。
2. **结果：池等待被记成父 span 的 self time。** 例如 S4 slow trace 的 `biz.alloc_seq` +40.9 ms、`biz.persist_message` +31.6 ms；S2 `biz.alloc_seq` +32.5 ms；S3 `biz.alloc_seq` 的 self time 也有 30ms 级空洞。若不补子 span，会被误读成“业务计算慢”。
3. **影响最大的场景是 S2/S4（多连接低速率、首条消息/新会话/seq 冷装载）**：冷路径中的会话创建、关系行/seq 装载、幂等回查同时争抢写池，等待不可见，无法对“冷路径 vs 池容量”做准确 A/B。
4. **先解决可观测，再谈性能。** 建议统一通过 `AcquireWrite` 获取写连接并补 `biz.ensure_conversation`、`biz.load_seq`、`biz.mark_mentions`、`biz.bump_seq_db` 等 span；这本身不降低等待，但让后续预建/扩池/异步改造可验证。
5. **写后读必须走写池**：这些调用不能切只读池（`db.RO()`），否则主从延迟会导致 seq/幂等误判；统一走 `AcquireWrite` 的同时保留写库语义。

---

## 二、证据

### 2.1 本期 trace 的“空洞”

| 场景 | root p50/p95 | 关键父 span self 增量（slow-fast） | 解释 |
|---|---|---|---|
| S2（300×2，8.7k 条） | 39.9 / 64.6 ms | `db.pool.acquire` +40.2 ms；`biz.alloc_seq` +32.5 ms；`db.query` +10.9 ms | 低速率高连接，首条/冷路径集中 |
| S3（150×20，3k/s） | 21.5 / 38.5 ms | `db.pool.acquire` +28.0 ms；`redis.evalsha` +2.7 ms；`db.query` +1.5 ms | 高吞吐热路径也受池影响 |
| S4（500×1，500/s） | 60.4 / 119.2 ms | `biz.alloc_seq` +40.9 ms；`biz.persist_message` +31.6 ms；`db.pool.acquire` +19.1 ms；`db.query` +9.6 ms | 500 连接、250 会话的首条消息集中冷启动 |
| S5（100×5，120s） | 19.5 / 27.6 ms | `db.pool.acquire` +14.5 ms | 长稳态没有累积劣化，但尾部仍是池等待 |

> S4 样本 `db.pool.acquire` p50 39.7 ms / p95 74.0 ms；`biz.alloc_seq` p50 4.8 ms / p95 48.1 ms；`biz.persist_message` p50 55.2 ms / p95 114.8 ms。  
> 注意：`biz.alloc_seq` 的 p50 很小而 p95/p99 很高，说明是**部分消息**遇到冷装载/等待，不是每条消息都慢。

### 2.2 具体 trace（S4 最慢样本 `388b9b8342830b38ef746c738fd0637`，root 151.0 ms）

```text
gateway.message.send 150.96ms
└─ gateway.message.forward 150.96ms
   └─ biz.uplink 150.73ms
      ├─ biz.members 0.00ms
      ├─ biz.persist_message 147.09ms
      │  ├─ db.query 2.67ms                ← 可见 SQL
      │  ├─ biz.alloc_seq 36.12ms
      │  │  ├─ redis.evalsha 2.79ms
      │  │  ├─ db.query 1.77ms
      │  │  └─ redis.evalsha 1.82ms
      │  ├─ db.pool.acquire 51.71ms        ← 显式池等待
      │  ├─ db.query ~1.95–2.60ms          ← 多条 SQL（含关系行/事务）
      │  └─ biz.idempotency.mark 1.93ms
      │     └─ redis.set 1.92ms
      └─ biz.fanout 3.62ms
```

- `biz.alloc_seq` 36.12 ms 中，Redis/DB 子 span 合计约 6.4 ms，**约 30 ms 没有子 span**：主要对应 `loadNextSeqFromPG` 内部 `db.PG().QueryRow` 的池等待/取连接，而不是计算；
- `biz.persist_message` 147.09 ms 除列出的子 span 外还有约 46 ms self time：包括 `ensureConversation` 内部 `db.PG().Exec` 的池等待、`persistWithTx` 内部关系行/事务 SQL 等待等未被单独覆盖的部分；
- 这说明单看 `db.query` 会低估 DB 侧总等待，单看 self time 会误判成 biz CPU/业务慢。

### 2.3 当前直接调用清单（26-12-11 基线）

| 调用 | 位置 | 当前方式 | 后果 |
|---|---|---|---|
| `ensureConversation` | `biz/internal/service/message.go` | `db.PG().Exec` | 初始化会话；其中取连接等待落在 `biz.persist_message` self |
| `loadNextSeqFromPG` | `biz/internal/service/seq.go` | `db.PG().QueryRow` | Redis seq 键缺失时装载；等待落在 `biz.alloc_seq` self |
| `findByIdemKey` | `biz/internal/service/message.go` | `db.PG().QueryRow` | 幂等命中回查；无显式 acquire span（见文档 02） |
| `MarkMentions` | `biz/internal/service/message.go` | `db.PG().Exec` | @ 提及更新；未单独计量 |
| `bumpSeqDB` | `biz/internal/service/seq.go` | `db.PG().QueryRow` | Redis 故障降级路径；未单独计量 |

这些调用都正确工作（写后读走写库），但**观测上不可归因**：`db_query_duration_seconds` 只在拿到连接后计时，`db.pool.acquire` 只在显式 `AcquireWrite` 时才有 span。

---

## 三、机制与影响

### 3.1 pgx 的时间线

```text
db.PG().QueryRow(ctx, sql)
  ├─ [隐藏] pool.Acquire / 等待连接      ← 没有 span，落在父 self
  ├─ [可见] TraceQueryStart              ← QueryTracer 从这里才开始
  ├─ [可见] SQL 执行 / 结果返回          ← db.query span
  └─ [隐藏] 连接归还（通常很快）
```

`AcquireWrite(ctx)` 则把第一步显式包成 `db.pool.acquire` span，并记录 `db_pool_acquire_duration_seconds`。冷路径跳过它 → 池等待在 trace 里“消失”，变成父 span 的 self time。

### 3.2 影响

1. **错误归因**：S4 slow trace 的 `biz.alloc_seq` 40.9 ms 会被看成发号逻辑慢，实际很多是 DB 等待；
2. **无法评估优化**：若不补 span，做“预建会话/预热 seq/扩池”前后，难以判断收益来自哪一段；
3. **容易被 trace 采样误导**：S3 完整率 79.7%，缺失 span 时 self time 会膨胀；冷路径本来就缺 span，雪上加霜；
4. **容量规划缺数据**：`db_pool_acquire` 指标是全局的，但无法按 `ensureConversation`/`loadNextSeq`/`markMentions` 拆分，无法知道冷路径占了多少池。

---

## 四、优化方案

### 4.1 统一连接获取 + 补 span

对写后读路径统一改走 `AcquireWrite`（不改变写库语义）：

```go
func ensureConversation(ctx context.Context, convID string) error {
    if _, ok := convExistsCache.Load(convID); ok { return nil }
    ctx, span := observability.Tracer().Start(ctx, "biz.ensure_conversation", ...)
    defer span.End()
    conn, err := db.AcquireWrite(ctx)  // 产生 db.pool.acquire 子 span
    if err != nil { return err }
    defer conn.Release()
    if _, err := conn.Exec(ctx, "INSERT INTO conversations ... ON CONFLICT DO NOTHING", ...); err != nil {
        return err
    }
    convExistsCache.Store(convID, struct{}{})
    return nil
}
```

`loadNextSeqFromPG`、`findByIdemKey`、`MarkMentions`、`bumpSeqDB` 同理：

- 显式 `AcquireWrite` → `db.pool.acquire` 子 span；
- `conn.QueryRow/Exec` → `db.query` 子 span；
- `defer conn.Release()` 或明确释放；
- 顶层加细粒度 span，名称建议：
  - `biz.ensure_conversation`
  - `biz.load_seq`
  - `biz.idempotency.find`
  - `biz.mark_mentions`
  - `biz.bump_seq_db`（降级路径单独标记 `fallback=true`）

### 4.2 span 属性与门禁

- `biz.ensure_conversation`: `conversation_id`、`cache_hit`（可选）；
- `biz.load_seq`: `conversation_id`、`seq.key_missing=true`；
- `biz.idempotency.find`: `conversation_id`、`client_msg_id`；
- `biz.mark_mentions`: `conversation_id`、`mention_count`；
- `biz.bump_seq_db`: `fallback=true`（表示 Redis 发号降级）。

更新 `perf/trace-load-analyze.py`：

- 先把新 span 加入 `OPTIONAL`，避免“冷路径未触发/旧样本”降低完整性判定；
- 稳定后再评估是否纳入 `CORE_REQUIRED`；
- 重新跑 S2/S3/S4，验证 `biz.alloc_seq`/`biz.persist_message` self time 是否被正确拆到 `db.pool.acquire` + `db.query` + 业务段。

### 4.3 不要做什么

- 不要把这些写后读切到 `db.RO()`（主从延迟导致 seq 装载/幂等回查错误）；
- 不要为了“填满 trace”而改变业务原子性/失败语义；
- 不要只加 span 不改 `AcquireWrite`：如果仍用 `db.PG()`，`db.pool.acquire` 子 span 不会出现；只能看到父 span 变小/变清晰，但等待仍不单独计量；
- 不要把 `db.query` span 开始时间移到 acquire 之前，会污染 DB 直方图（`db_query_duration_seconds` 应只含 SQL）。

### 4.4 预期收益

| 项目 | 预期 |
|---|---|
| 可观测性 | S2/S4/S3 的 self time 空洞消失；`db.pool.acquire` 覆盖所有写库路径；能按业务阶段拆分等待 |
| 直接性能 | 单独做 4.1 不降低实际等待；只是让问题可见 |
| 后续优化 | 为文档 04（预建）和文档 05（扩池/预算）提供可信的前后对比 |
| 风险 | 低；但每个调用多一个 span 和显式获取，需确认无连接泄漏/重复释放 |

---

## 五、验证计划与验收

| 组 | 变更 | 场景 | 观测 |
|---|---|---|---|
| 基线 | 当前 `db.PG()` 冷路径 | S2（300×2）、S3（150×20）、S4（500×1） | 父 span self、`db.pool.acquire` 覆盖、trace 缺失 |
| A | 五个调用改 `AcquireWrite` + 细粒度 span | 同上 | `biz.alloc_seq`/`biz.persist_message` self 下降；`db.pool.acquire` 数量增加；无额外错误 |
| B | 只加细粒度 span、不改 acquire（可选对照） | S4 | 证明“self 空洞”是否由取连接引起；但正式方案仍用 A |

**验收**：

- 所有冷路径都出现 `db.pool.acquire` 子 span；父 span self 与子 span 之和可解释；
- S4 `biz.alloc_seq` p95/p99 不再包含 30ms 级无子 span 空洞（或能明确看到子 span）；
- 不增加连接泄漏：`db_pool_acquired` 回到 0；`db_pool_total` 不异常增长；
- 正确性：seq 装载不重号、幂等回查正确、提及更新正常、Redis 降级路径仍可工作；
- 性能不退化：新增 span 在本机 trace 开销范围内（S1 p50 +1–2 ms 级，属于已有开销，不是新业务开销）。

---

## 六、风险与边界

1. **span 污染**：新增 span 会增加 trace 数据量，S3 高峰已出现 Collector refused（见文档 09）；需评估采样/Collector 容量，避免埋点本身加剧拒收；
2. **行号/代码漂移**：本期代码已可能有 outbox 等后续改动；实施时以当前代码为准；
3. **不要用 `db.PG()` 的全局指标替代分阶段指标**：全局 `db_pool_acquire` 没法回答“冷路径占了多少”；
4. **S3 样本偏差**：S3 仅 318 条完整 trace，新 span 上线后需重新采样验证。

---

## 七、证据与代码索引

| 材料 | 位置 |
|---|---|
| 本期瓶颈分析 §3.3 | `性能瓶颈与代码级优化分析.md` |
| S2 trace 样本 | `data/s2_on_r1_trace_sample_1000.json` |
| S3 trace 样本 | `data/s3_on_r1_trace_sample_1000.json` |
| S4 trace 样本 | `data/s4_on_r1_trace_sample_1000.json` |
| `AcquireWrite` 定义 | `biz/internal/db/db.go`（26-12-11 基线） |
| 冷路径调用 | `biz/internal/service/message.go`: `ensureConversation`、`findByIdemKey`、`MarkMentions`；`biz/internal/service/seq.go`: `loadNextSeqFromPG`、`bumpSeqDB` |
| 分析脚本 | `perf/trace-load-analyze.py`（CORE_REQUIRED/OPTIONAL） |
