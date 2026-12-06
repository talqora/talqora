# 索引瘦身与序列 CACHE

> 技术点：`messages` 上每多一个索引，每条 INSERT 就多一次 B-tree 维护；序列 `CACHE 1` 是不是"每次都写 WAL"。
> 结论：索引不是越多越好，也不是越少越好，而是**每个索引都必须有明确消费方**。删掉两个无消费方索引，释放 172 MiB、少两份写放大，但性能差异低于测量分辨率（0.3–1.4%）——这是一次"工程正确、性能中性"的优化。序列的常见误判也要纠正：`CACHE 1` 并不是每次 `nextval` 都写 WAL。

---

## 一、索引的账要按"每次 INSERT 维护几棵 B-tree"算

一条消息插入时，PG 要做：

```
1 次堆写（heap tuple）
+ 主键索引条目
+ conv_seq 索引条目
+ conv_ts 索引条目
+ sender_ts 索引条目
+ uniq_msg_idem 唯一索引条目（含唯一性探测）
+ uq_messages_conv_seq 唯一索引条目（正确性兜底）
```

每个索引条目都是一次独立的 buffer 修改 + WAL 记录。索引条目本身不大（十几到几十字节），但**分散插入**（`conversation_id` 哈希后随机分布）意味着更多 buffer 命中失败与页分裂。

经验值：每多一个索引，小行 INSERT 成本增加 5%–10%。所以"6 棵 → 4 棵"预期是 −10%~20%，不是减半——堆写与 WAL 的固定成本还在。

## 二、谁在消费这些索引

| 索引 | 消费方 | 结论 |
|---|---|---|
| `PRIMARY KEY (id, conversation_id)` | 分区表硬要求 | 保留 |
| `idx_messages_conv_seq (conversation_id, seq DESC)` | 分页、`/sync` 增量补拉、`max(seq)` 装载 | **核心，保留** |
| `uniq_msg_idem (conversation_id, sender_id, client_msg_id)` | `ON CONFLICT` 幂等仲裁 | **必需，保留** |
| `uq_messages_conv_seq (conversation_id, seq)` | 重号兜底 | **必需，保留** |
| `idx_messages_conv_ts (conversation_id, timestamp DESC)` | 旧的全量升序接口（已下线） | **已删** |
| `idx_messages_sender_ts (sender_id, timestamp DESC)` | 无 | **已删** |

验证方法不是读代码猜，而是看统计：

```sql
SELECT indexrelname, idx_scan, idx_tup_read
FROM pg_stat_user_indexes
WHERE relname LIKE 'messages_p%'
ORDER BY idx_scan ASC;
```

`idx_scan` 长期为 0 的索引才是安全删除对象。删错索引不会立刻报错，只会在某个查询上悄悄退化成全表扫——这是最危险的结果。

## 三、实测：性能中性，但释放是确定的

| 项 | 结果 |
|---|---|
| 索引数 | 父表 6 → 4，64 个分区全部同步，0 invalid |
| 消息 p50 | 差 0% |
| `messages` 查询 p95 | +0.5% |
| 最敏感口径（直方图均值） | +1.2%（4500 msg/s）/ +0.6%（500 msg/s），**符号与假设相反** |
| 索引空间 | 释放 **172.3 MiB**，堆表 0 变化，等效 18.9 B/行 |
| 机制核算 | 每条 INSERT 多维护 2 个 btree ≈ 20–60 µs，占单条语句 4.9 ms 的 **0.3–1.4%**，低于测量分辨率 |

所以结论必须写成："**降低写放大与维护面，功能零风险，不声称吞吐提升**"。把它写成"删除索引提升吞吐"是过度归因。

这也说明另一件事：**当你以为某个小改动会提升吞吐，先算它占单条语句的百分比**。低于 5% 的改动，在当前测量体系里基本测不出来。

## 四、序列：一个流传很广的误判

`id BIGSERIAL` 默认 `CACHE 1`。很多资料说"cache=1 时每次 `nextval` 都写 WAL"，这只说对了一半：

- PG 内部有 `SEQ_LOG_VALS = 32` 的预写机制：**即使 `CACHE 1`，也是每 32 次 `nextval` 才写一次 WAL**；
- 真正的成本是**每次 `nextval` 都要更新同一个序列的共享缓冲页**，在极高并发下是一个串行点（同一序列的所有 INSERT 排队）。

| 手段 | 真实收益 | 判断 |
|---|---|---|
| `ALTER SEQUENCE ... CACHE 200` | 减少序列页竞争；跳号变多 | 低优先级，需实测确认有收益再上 |
| 应用侧雪花 ID | 彻底移除 `nextval` | 改动大（`id` 是对外 `serverMsgId`），不推荐现在做 |

**结论：序列不是当前瓶颈，不要为它改表。** 但批量写入会把 `nextval` 调用密度提高一个数量级，届时值得测一次 `CACHE` 的效果——这是"现在不做、但要记着"的典型项。

## 五、坑点

1. **分区表不支持 `DROP INDEX CONCURRENTLY`**。直接 `DROP INDEX`（只删元数据，毫秒级）但要设 `lock_timeout`，并低峰执行；长事务会把它卡住，进而阻塞后续查询。
2. **删索引的前置是"消费方已下线"**。`idx_messages_conv_ts` 的唯一消费方是旧的全量接口；接口没下线就删，会让它退化成全表扫 + 排序。
3. **`uniq_msg_idem` 不能改成部分索引**。`ON CONFLICT (conversation_id, sender_id, client_msg_id)` 依赖一个完整唯一索引做冲突仲裁，部分索引会导致找不到仲裁索引而报错。
4. **`CACHE` 与主从切换**。`CACHE 200` 后每个会话缓存 200 个值，主库崩溃时未用完的缓存丢失，产生更大 id 空洞。`id` 只作唯一标识，空洞无害；但如果有逻辑假设"id 连续"就会坏（当前没有）。
5. **删索引与加唯一索引不要混在一次迁移**。一个新增、一个删除，混在一起失败时无法判断是哪一步，也无法单独回滚。
6. **不重建历史索引**。删除后如果要回滚，重建 64 个分区索引的代价远高于"留着不用"；所以删除前务必确认 `idx_scan` 与调用方。

## 六、还能往哪走

| 方向 | 说明 |
|---|---|
| 索引消费方登记表 | 每个索引在迁移注释里写"谁在用、怎么验证"，新索引没有消费方不允许建 |
| 定时索引审计 | `idx_scan = 0` 持续 N 天 → 告警，而不是等人想起来 |
| 批量后重测 `CACHE` | 组提交落地后，`nextval` 密度上升，序列页可能成为新热点 |
| 冷数据归档 | 把老分区 detach + 归档，热表变小，所有索引变矮 |
| 索引与查询计划回归 | 删索引后对关键查询跑 `EXPLAIN (ANALYZE, BUFFERS)`，确认仍走预期索引 |

## 七、验收口径

| 项 | 方法 | 通过标准 |
|---|---|---|
| 确实无人用 | 删前一个周期 `idx_scan` | = 0 |
| 查询不回退 | 关键查询 `EXPLAIN` | 仍走 `idx_messages_conv_seq`，行数不变 |
| 空间释放 | `pg_relation_size` | 索引总体积下降，堆表不变 |
| 写入不变差 | 同负载 p99 | 不劣化（不承诺提升） |
| 序列（若改） | 批量场景下 CPU / `xact_commit` | `nextval` 不再是热点 |
