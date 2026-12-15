# seq 并发缺陷与唯一约束兜底

> 技术点：Redis 发号器上的一个"防回卷"判据，为什么在并发下必然误判，以及如何用唯一约束把"静默重号"变成"可重试的显式冲突"。
> 结论：用**进程内共享变量**判断"Redis 键是否被重建"，在并发下无法区分"键丢了"和"别人比我快"；误判后 `DEL` 掉健康计数器，从滞后的 DB 最大值重装载，序号回退并重号。实测 10.9% 的新增消息重号、17 万次误判日志。

---

## 一、缺陷现场

发号快路径原本长这样：

```go
if _, ok := seqInitialized.Load(convID); ok {       // 本进程装载过这个会话
    seq, err := rdb.Incr(ctx, key).Result()         // 原子自增，返回值互不相同
    if err == nil {
        if last, ok2 := convLastSeq.Load(convID); !ok2 || seq > last.(int64) {
            convLastSeq.Store(convID, seq)
            return seq, nil
        }
        // 走到这里说明"INCR 返回值不大于本进程见过的最大值"
        slog.Warn("seq 疑似键重建,回慢路径重新装载")
        _ = rdb.Del(ctx, key)                       // ← 破坏性动作
    }
    seqInitialized.Delete(convID)
}
seq, err := nextSeqWith(...)                        // 慢路径：查 PG 装载 + Lua 自增
```

设计意图是：如果 Redis 键丢了，`INCR` 会从 0 开始，返回值会突然变小，于是"`seq > last` 不成立"就意味着键被重建，应该删掉重装。

**问题在于 `INCR` 的返回顺序与 `Store(last)` 的顺序无关。**

### 1.1 误判的完整时序

```mermaid
sequenceDiagram
    autonumber
    participant A as goroutine A
    participant B as goroutine B
    participant R as Redis
    participant P as PG

    A->>R: INCR conv:seq → 101
    B->>R: INCR conv:seq → 102
    B->>B: convLastSeq.Store(102)
    A->>A: 比较 101 > 102 → false
    A->>A: 判定"键被重建"（误判）
    A->>R: DEL conv:seq        ← 删掉一个完全健康的计数器
    A->>P: SELECT GREATEST(next_seq, max(seq))
    Note over P: max(seq) 只含已提交行<br/>在途的 101/102 尚未提交 → 装载值偏小
    A->>R: SET init(偏小) + INCR
    Note over A,R: 从更小的值继续发号 → 与已入库/在途的 seq 重叠
```

两个独立事实叠加成灾：

1. **判据本身没有跨 goroutine 语义**。`INCR` 由 Redis 串行执行，但 Go 侧"拿到 101 的 goroutine 后登记 `last`"是可能的；后到的 101 与已登记的 102 比较，必然判假。
2. **重装载永远落后于在途**。`max(seq)` 在 READ COMMITTED 下看不到未提交的 101/102，装载值一定偏小。

### 1.2 三条独立证据

| 证据 | 观测 |
|---|---|
| 数据 | `(conversation_id, seq)` 重复 212,113 组，本轮新增 199,611 组；本轮新增消息 1,838,365 条 → **10.9%** |
| 日志 | `seq 疑似键重建,回慢路径重新装载` 出现 170,415 次，全时段连续（每分钟 1300–7300 次），不是启动突发 |
| 代码 | 该日志只可能来自快路径那一处，紧跟着就是 `DEL` |

### 1.3 它同时是吞吐问题（正反馈）

每次误判的代价不止一条脏数据：

```
一次 DEL（Redis）
+ 一次 GREATEST(next_seq, max(seq)) 查询（要占一条 PG 连接）
+ seqInitialized.Delete(convID) 让后续请求退回 GET + Lua 的慢路径
```

于是形成正反馈：**负载越高 → 在途越宽 → 误判越多 → 池越满 → 在途更宽**。这正是过载时"退化倍率随负载单调上升"的机制来源。

## 二、为什么这个缺陷能长期存在

`messages` 表原本只有 `PRIMARY KEY (id, conversation_id)`，**没有任何约束能拦住重复的 `(conversation_id, seq)`**。每次误判都只是静默写脏数据，直到有人主动跑聚合查询才发现。历史上多轮压测都产生过同形态重复，只是此前没有做这项校验。

这条教训比缺陷本身更重要：**没有约束的不变量，等于没有不变量。** 任何"代码保证单调"的声明，都应该有一条数据库约束作为最终证明。

## 三、修法：删判据、加余量、上约束、可重试

四件事缺一不可：

### 3.1 快路径只做 INCR

```go
if _, ok := seqInitialized.Load(convID); ok {
    seq, err := rdb.Incr(ctx, key).Result()
    if err == nil {
        return seq, nil          // 不比较、不删除、不失效
    }
    seqInitialized.Delete(convID) // 只有 INCR 本身失败才回慢路径
}
```

`INCR` 已经保证"同键内每个调用拿到互不相同的值"，并发正确性不需要额外判据。**"防回卷"只应针对"键丢失"这一种情况**，而键丢失应该由持久化和装载策略处理，不是由每次取号去猜。

### 3.2 键缺失时按安全余量装载

```sql
SELECT GREATEST(c.next_seq,
                COALESCE((SELECT max(seq) FROM messages WHERE conversation_id = $1), 0))
       + $2   -- SEQ_LOAD_MARGIN，默认 1000
```

余量必须大于"键丢失瞬间该会话的最大在途数"。若某会话是超热点（500 msg/s × 30 s = 15000 条在途），1000 不够——所以真正的解法是 Redis 开 AOF：

```conf
appendonly yes
appendfsync everysec   # 最多丢 1 s 的键变更，配合余量足够
```

### 3.3 唯一索引作为最后一道门

```sql
CREATE UNIQUE INDEX uq_messages_conv_seq ON messages (conversation_id, seq);
```

分区键 `conversation_id` 已在索引列中，PG 11+ 允许直接在分区主表上建。注意 **`CREATE INDEX CONCURRENTLY` 不支持分区表**，线上大表要逐分区并发建子索引，再 `ALTER INDEX ... ATTACH PARTITION`。

### 3.4 冲突必须换号重试

```go
for attempt := 1; attempt <= maxSeqConflictRetry; attempt++ {
    seq, deduped, err := AllocSeq(...)
    ...
    res, err = persistWithSeq(ctx, input, seq)
    if isUniqueViolation(err, "uq_messages_conv_seq") {
        RecoverSeqKey(ctx, convID)   // 用已占用的 seq 重建计数器
        continue                      // 换一个号重来
    }
    break
}
```

**唯一索引 + 不重试 = 丢消息。** 撞 23505 后如果直接返回错误，客户端重发仍可能撞同一个号，形成死循环。所以重试不是可选项，是唯一索引的配套件。

`RecoverSeqKey` 是"键丢失"的唯一恢复入口：它只在"唯一索引确认某个 seq 已被占用"之后触发，用确定的事实重建计数器，而不是靠猜。

## 四、存量数据清洗

21 万组重复无法直接建唯一索引。清洗策略是确定性的：每组保留 `id` 最小的一条，其余按 `(created_at, id)` 重排到该会话 `max(seq)` 之后。

```sql
WITH dup AS (
  SELECT id, conversation_id, seq,
         row_number() OVER (PARTITION BY conversation_id, seq ORDER BY id) AS rn
  FROM messages
), mx AS (
  SELECT conversation_id, max(seq) AS base FROM messages GROUP BY 1
), renum AS (
  SELECT d.id, m.base + row_number() OVER (PARTITION BY d.conversation_id ORDER BY d.id) AS new_seq
  FROM dup d JOIN mx m USING (conversation_id)
  WHERE d.rn > 1
)
UPDATE messages m SET seq = r.new_seq FROM renum r WHERE m.id = r.id;
```

执行顺序（必须遵守）：

1. 先发布带"冲突重试 + RecoverSeqKey"的代码；
2. 维护窗口执行清洗与建索引（分区表上是全表重写，`synchronous_commit` 可临时 `off`，这是离线维护，不违反线上"落库即真相"）；
3. 清掉 `conv:seq:*`，让每个会话首次取号走 `GREATEST + 余量` 装载，避免与重排出的高位 seq 相撞；
4. 公告"未读可能一次性暴增"，让客户端全量同步一次。

## 五、坑点

1. **现有单测会把错误行为固化**。断言"比较 `seq > last` → 回慢路径"的用例必须重写为并发断言：N goroutine × 10 万次取号，集合大小 = 10 万且严格递增。
2. **清洗期间 seq 会跳到 `max(seq)` 之后**。任何按 `lastSyncedSeq` 差值算未读的客户端会出现一次"未读暴增"。
3. **`ATTACH PARTITION` 要求父子索引的列、顺序、操作符类、排序规则、谓词完全一致**，建子索引时不要加 `WHERE`。
4. **多副本下这个判据本来就没有跨副本语义**。修复时应在提交信息里写清楚"不要把它优化回来"。
5. **AOF 会让 Redis 写吞吐下降约 10–20%**。当前 Redis 远未饱和，可以接受；优化到 5 万 msg/s 后需要重新标定。

## 六、还能往哪走

| 方向 | 说明 |
|---|---|
| 重号监控常态化 | 把 `GROUP BY conversation_id, seq HAVING count(*)>1` 做成定时告警，而不是靠人跑 |
| 冲突重试指标化 | `seq_conflict_retry_total` 按会话打标签，异常升高说明计数器在漂移 |
| 键丢失演练 | 定期清 `conv:seq:*` 做故障注入，验证"装载余量 + 唯一索引"两道防线 |
| 号段预取后的重号防线 | 批量写入会把并发窗口从单条放大到一批，唯一索引从"兜底"变成"必需" |

## 七、验收口径

| 项 | 方法 | 通过标准 |
|---|---|---|
| 重号归零 | 聚合查询 | = 0 |
| 误判归零 | 日志计数 | = 0 |
| 不再误删健康键 | Redis `cmdstat_del` 中无 `conv:seq:*` | 稳态为 0 |
| 并发正确性 | 50 goroutine × 2000 次取号 | 无重复、无回退 |
| 索引生效 | `\d+ messages` 与各分区 | 父索引 + 64 个分区索引均存在 |
| 冲突可重试 | 人为制造重复 seq | 插入成功且 seq 唯一，无丢消息 |
