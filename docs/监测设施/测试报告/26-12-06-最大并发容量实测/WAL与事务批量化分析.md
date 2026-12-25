# WAL 与事务批量化分析

> 期次目录：`26-12-06-最大并发容量实测`。配套主报告：[`最大并发容量压测报告.md`](./最大并发容量压测报告.md) §4.6；指标定义：[`指标口径与术语定义.md`](./指标口径与术语定义.md) §6。
> 原始数据：`data/wal_probe_agg.json`（两次运行中位）、`data/wal_probe_raw.json`（逐次原始值）。
> 微探针使用临时表 `perf_wal_probe`，**已删除**；没有读写业务表。

---

## 一、结论摘要

1. **WAL 不是应用主动触发的**。PostgreSQL 对每次数据页变更自动写 WAL；应用只能决定**事务边界**（一条 INSERT 是隐式事务，N 条 INSERT 放一个事务就是一次提交），以及通过 `synchronous_commit` / `commit_delay` 影响“提交时等不等刷盘”。仓库里没有 `pg_switch_wal()`、SQL `CHECKPOINT`、`synchronous_commit`、`commit_delay` 的设置；`service.StartCheckpointLoop` 是 **seq 发号位点回写**，不是 PG WAL checkpoint。
2. **当前稳态是一条消息一个隐式事务**：`persistSingleStatement` 直接 `db.PG().QueryRow(insertMessageSQL, ...)`（`biz/internal/service/message.go:217-219`）。只有首条消息/新成员走 `persistWithTx` 的显式事务（`message.go:233-265`），目的是保证“消息 + 关系行”原子，不是批量化。
3. **PG 自带的 group commit 已经在工作**：当前实例 `wal_sync≈126 万`、`tup_inserted≈533 万`，约 **4.2 条插入/次 WAL sync**；`commit_delay=0` 表示 PG **没有**人为延迟去凑 group，它只是把并发到达的 commit 合并到较少的 flush。
4. **微探针（临时小表，2000 行）**：
   - 单连接 autocommit 2000 次：**2000 次 `wal_sync`**，0.155 ms/行；
   - 一个事务 2000 行：**1 次 `wal_sync`**，0.0645 ms/行（约 2.4×）；
   - 一条 multi-row `INSERT ... SELECT` 2000 行：**1 次 `wal_sync`**，0.025 ms/行（约 6.2×）；
   - batch=10（200 个事务 × 10 行）：**200 次 `wal_sync`**，0.045 ms/行（约 3.4×）；
   - 32 并发 × 2016 个单行事务：**272 次 `wal_sync`**（约 7.4 个事务/次 sync），22.8k TPS。
5. **为什么有效**：commit/fsync 是每次提交的固定成本；N 行一个事务把 N 次 commit/flush 摊成 1 次；如果再用 **multi-row 一条语句**，还省掉 N 次语句往返/解析。**但它不减少 WAL 字节**（探针中 336 KB→268 KB 只是少了 2000 条 commit record；真实负载 28.2 GB、FPI 411 万），也不解决索引/堆写入与 32 条池排队。
6. **对当前容量的影响不能直接外推**：探针是小表、单/32 连接、无分区/无二级索引/无 `ON CONFLICT`；真实消息是分区表 + 4 个索引 + `RETURNING`/`ON CONFLICT` + Redis 发号/幂等。探针的 2.4–6.2× 是 **DB 层提交形态**的差异，不是消息端到端吞吐的 2.4–6.2×。
7. **落地顺序建议**：先做零代码的 `commit_delay`（100–500 µs）+ `commit_siblings` A/B；再做应用层 **batch=10–50 + 1–2 ms 窗口**（优先 multi-row，其次 `pgx.Batch` 单事务）；`synchronous_commit=off` **禁止**用于聊天消息。
8. **报告原句“组提交（多条消息一个事务）”是误称**：PG group commit 合并的是**多个独立事务的 WAL flush**；应用层“多条 INSERT 一个事务”叫 **事务批量化**，两者不是一回事。主报告 §4.6 已按此修正。

---

## 二、问题定义：三个容易混淆的概念

| 概念 | 谁触发 | 做了什么 | 本环境是否生效 |
|---|---|---|---|
| **WAL 写入** | PG（每次 DML/DDL） | 把数据页变更编码进 WAL buffer | 是，`wal_level=replica` |
| **WAL flush / fsync** | PG（commit、WAL writer、checkpointer） | 把 WAL buffer 写到磁盘并 fsync | 是，`fsync=on`、`synchronous_commit=on` |
| **PG group commit** | PG（并发 commit 自然合并） | 一次 flush 服务多个独立事务的 commit | 是，`commit_delay=0`（无故意延迟） |
| **事务批量化** | 应用（`BEGIN … N×INSERT … COMMIT`） | N 条 INSERT 只产生 1 个 commit | **否**，当前稳态是 1 条 INSERT 1 个隐式事务 |

关键区别：

- **group commit** 合并的是“**多个独立事务**”的 flush；应用不写代码也能享受。
- **事务批量化** 合并的是“**一个事务内的多条 INSERT**”；应用要改代码，收益是 commit/flush 次数减少。
- 两者都**不减少** WAL 里的行数据/索引数据/FPI 字节；只减少 commit record 与 flush 次数。

---

## 三、当前项目的真实路径

### 3.1 一条消息怎么落库

```154:166:biz/internal/service/message.go
// 稳态只执行这一条:不在事务块里的语句由 PG 自动包一层隐式事务(autocommit),
// 因此不需要 BEGIN/COMMIT —— 那两条是纯协议开销,却把连接池持有时间放大 3 倍
// (方向 B,报告 §5.2:3 次往返 → 1 次,单副本上限 2800 → ~7000 msg/s)。
// 注意:这里省的是往返与持有时间,**不是 fsync**;减少 fsync 要靠组提交。
const insertMessageSQL = `
	INSERT INTO messages
		(conversation_id, sender_id, seq, client_msg_id, content, type, status, mentions, extra, file_info)
	VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, $8, $9)
	ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
	RETURNING id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
		mentions, is_edited, is_deleted, extra, file_info, edit_history, timestamp, created_at, updated_at`
```

- `PersistMessage`（`message.go:83-133`）先 `AllocSeq`：一次 Redis Lua 完成**限流 + 幂等 + 发号**（`seq.go:242-245`），再 `persistWithSeq`。
- 稳态：`persistSingleStatement`（`message.go:217-219`）→ `db.PG().QueryRow(...)` → 一条 INSERT、隐式事务、一次 COMMIT。
- 低频：首条消息/新成员 → `persistWithTx`（`message.go:233-265`）→ `BEGIN` + INSERT + 关系行 + `COMMIT`；一次提交，2–3 条语句。
- 落库成功后 `MarkIdempotent`（`message.go:313-317`）写 Redis `SETNX` 5 min；不是事务的一部分。
- 调用方 `handleUplink.go:145-169`：`PersistMessage` 成功 → `message_out{ok}` → 返回 ack；失败 → `message_out{error}` / 429 / 500。

### 3.2 PG 侧配置（实测）

| 参数 | 值 | 含义 |
|---|---|---|
| `synchronous_commit` | `on` | COMMIT 等本地 WAL flush 完成才返回 |
| `fsync` | `on` | WAL 文件落盘时执行 fsync |
| `wal_level` | `replica` | 记录完整 WAL，支持复制/恢复 |
| `commit_delay` / `commit_siblings` | `0` / `5` | **没有**人为延迟；group commit 是机会式合并 |
| `wal_writer_delay` | `200ms` | 后台 WAL writer 周期刷；COMMIT 仍按需触发 |
| `wal_buffers` | `4MB` | WAL buffer 大小 |
| `full_page_writes` | `on` | checkpoint 后首次写页产生 FPI |
| `max_wal_size` / `min_wal_size` | `1GB` / `80MB` | checkpoint 触发阈值 |

> 仓库里没有改这些参数的代码。`grep` 到的 `checkpointAll`/`StartCheckpointLoop` 是 **seq 发号位点回写**，与 PG 的 WAL checkpoint 无关。

### 3.3 实例累计证据

`pg_stat_wal`（`stats_reset=2026-12-06 08:03:48+00`，覆盖本轮容量测试）：

| 指标 | 值 | 说明 |
|---|---|---|
| `wal_sync` | **1,264,847** | WAL fsync 次数 |
| `wal_write` | 1,269,934 | WAL buffer 写次数，与 sync 接近 |
| `wal_bytes` | **28,158,870,174 B ≈ 28.2 GB** | WAL 体积 |
| `wal_records` | 37,938,657 | WAL 记录数 |
| `wal_fpi` | **4,116,948** | full-page image 数（≈77% 的插入触发过 FPI） |
| `wal_buffers_full` | 0 | WAL buffer 未满 |
| `wal_write_time` / `wal_sync_time` | 0 / 0 | 本实例统计值为 0，**不能**据此判断 fsync 耗时 |

`pg_stat_database`：`xact_commit=7,186,233`（含读事务）、`tup_inserted=5,335,233`（与本轮约 529 万条消息基本对齐）。

→ **约 4.2 条插入 / 次 WAL sync**。如果每条 INSERT 都独立 fsync，应该是 ~533 万次 sync；实际 ~126 万次，说明并发 commit 已被 PG 合并到较少的 flush 中。**这是数量级证据，不是逐事务精确归因**（`wal_sync` 也包含 checkpointer/WAL writer 的 sync）。

> 上表是**微探针开始前**的快照（18:40 左右）；探针本身会额外增加约 2.4 万行插入与对应 WAL，不改变“约 4.2 条插入/次 sync”的数量级结论。

---

## 四、PG group commit 到底怎么工作

```mermaid
sequenceDiagram
  autonumber
  participant C1 as 连接1
  participant C2 as 连接2
  participant B as PG backend
  participant W as WAL writer
  participant D as WAL 文件

  C1->>B: COMMIT（LSN=100）
  C2->>B: COMMIT（LSN=120）
  B->>W: 请求 flush 到 max(LSN)=120
  Note over W: leader 合并等待者<br/>一次 write + fsync
  W->>D: write WAL + fsync
  D-->>W: flush 完成
  W-->>C1: LSN 100 已持久
  W-->>C2: LSN 120 已持久
```

- `synchronous_commit=on` 时，每个 COMMIT 都要等自己的 LSN 被持久；但**等待可以共享**：先到的 backend 成为 leader，把 WAL 刷到当前最大 LSN，其他等待者只要 LSN ≤ 已刷位置就一起返回。
- `commit_delay=0`：PG 不会**主动 sleep** 去等更多事务；它只合并“已经同时在路上”的 commit。`commit_delay`（微秒）+ `commit_siblings` 才是“故意等”的旋钮，默认关闭。
- `wal_writer_delay=200ms` 是后台周期刷；COMMIT 仍会按需唤醒 WAL writer 并等待，不是干等 200ms。
- **group commit 提升的是吞吐，不是单事务延迟**：并发越高，一次 flush 服务的事务越多；但排队/CPU 竞争会让单事务延迟变高。

### 4.1 微探针里的直接证据

32 个并发连接、每个 63 个单行事务（共 2016 个事务）：

- `wal_sync = 272`（不是 2016）→ **约 7.4 个事务 / 次 sync**；
- TPS **22,817**、单事务延迟 **1.40 ms**；
- 单连接 autocommit 的对照：TPS **5,614**、延迟 **0.1785 ms**。

→ 并发把 TPS 提高约 **4×**，代价是单事务延迟从 0.18 ms 升到 1.4 ms。这正是 group commit 的形态：**吞吐上升、单笔延迟不一定下降**。

---

## 五、微探针实验：四种提交形态

### 5.1 方法

- 临时表：`perf_wal_probe(id bigserial primary key, v text not null)`；每轮 `TRUNCATE` 后测，跑完 `DROP`。
- 统计：每轮前后读 `pg_stat_wal` 与 `pg_stat_database` 累计值，取差值；每轮 2 次，表中为**中位数**。
- 客户端：`A/B/C/E` 走 `psql -f`（单连接）；`A'`/`D` 走 `pgbench`。**不同客户端的绝对耗时不可精确横比**，只看形态。
- 数据：`data/wal_probe_agg.json`（中位）、`data/wal_probe_raw.json`（逐次）。

### 5.2 结果

| 形态 | 客户端/并发 | 行数 | 每行耗时 | 行/s | `wal_sync` | `wal_bytes` | `wal_records` | `xact_commit` | TPS / 延迟 |
|---|---|---|---|---|---|---|---|---|---|
| A 单行 autocommit | psql / 1 | 2000 | **0.155 ms** | 6,442 | **2,000** | 336 KB | 6,068 | 2,005 | — |
| A' 单行 autocommit | pgbench / 1 | 2000 | 0.2005 ms | 4,986 | **2,000** | 336 KB | 6,067 | 2,006 | 5,614 TPS / 0.1785 ms |
| B 一个事务 2000 行 | psql / 1 | 2000 | **0.0645 ms** | 15,515 | **1** | 268 KB | 4,068 | 6 | — |
| C 一条 multi-row 2000 行 | psql / 1 | 2000 | **0.025 ms** | 39,840 | **1** | 268 KB | 4,068 | 6 | — |
| E batch=10（200 事务×10 行） | psql / 1 | 2000 | **0.045 ms** | 22,456 | **200** | 275 KB | 4,268 | 205 | — |
| D 32 并发单行事务 | pgbench / 32 | 2016 | 0.066 ms（聚合） | 15,088 | **272** | 339 KB | 6,116 | 2,053 | 22,817 TPS / 1.40 ms |

> `xact_commit` 含每轮前后 stats 查询的 +5 左右；D 还含 pgbench 连接/统计开销，故是约数。`wal_fpi` 全为 0（小表、无 checkpoint 触发 FPI），**不要**把探针的 FPI 行为外推到真实 messages 表。
>
> A' 的“每行耗时”按整轮墙钟/行数计算；pgbench 自报单事务延迟为 0.1785 ms，两者差在连接/统计开销。D 的“每行耗时”是按 32 并发聚合吞吐折算，**单事务延迟是 1.40 ms**，不能把 0.066 ms 当单笔延迟。

### 5.3 读法

1. **A → B：2.4×**（psql 同客户端 0.155→0.0645 ms/行）。`wal_sync` 从 2000 降到 1，`wal_records` 正好少 2000 条（每条 INSERT 一个 commit record）。这就是“事务批量化”的收益：**只减少 commit/flush 次数**。
2. **B → C：2.6×**（0.0645→0.025 ms/行）。两者都是 1 次 sync；差别是 B 发了 2000 条 INSERT 语句（2000 次往返/解析），C 只发 1 条 multi-row 语句。**multi-row 同时省掉“提交次数”和“语句往返”**。
3. **E（batch=10）**：200 次 sync、0.045 ms/行，约为 A 的 **3.4×**；它介于 B 与 C 之间——既合并 commit，又每语句 10 行，是一个现实折中。
4. **D（32 并发）**：2016 个独立事务只产生 272 次 sync（7.4 事务/次），TPS 22.8k。**应用不写批量化代码，也能靠 PG group commit 拿到一部分收益**；但单事务延迟 1.4 ms，比单连接 0.18 ms 高。
5. **WAL 字节**：A 336 KB → B/C 268 KB，减少的 68 KB 恰好是 2000 条 commit record 的量级；**行数据/索引数据仍在**。真实负载 `wal_bytes=28.2 GB`、`wal_fpi=411 万`，批量化不会显著减少这部分。

### 5.4 探针的边界（必须声明）

- 临时表只有 `bigserial` 主键 + `text`，**没有** messages 的分区、4 个索引、`ON CONFLICT`、`RETURNING`、Redis 发号/幂等、连接池 32 条。
- 探针的每行耗时 0.025–0.2 ms 是 **DB 层**数字；真实消息的 DB 服务时间是 **3–4.7 ms/条**（主报告 §4.1），相差一个数量级以上。
- 探针的 `wal_fpi=0`；真实负载 FPI 4.1M、WAL 28.2 GB，说明 WAL **字节量**是另一个独立瓶颈。
- `wal_sync_time=0`，无法从 PG 统计直接读出 fsync 耗时；A/B 只能看 `wal_sync` 次数和墙钟，不能用 `wal_sync_time` 归因。
- `psql` 与 `pgbench` 的客户端开销不同；A 与 A' 的差异就是例子（0.155 vs 0.2005 ms/行）。**只比较同一客户端内的形态，或只比较 `wal_sync`/`wal_records` 这类与客户端无关的计数。**

---

## 六、为什么有效、上限在哪

### 6.1 固定成本摊薄

设单次 commit/flush 的固定成本为 `F`，单行实际工作为 `W`：

- 一条消息一个事务：每行成本 ≈ `F + W`；
- N 行一个事务：每行成本 ≈ `F/N + W`；
- N 行一条 multi-row 语句：每行成本 ≈ `F/N + W + 更少的往返/解析`。

所以批量化对“**F 占 DB 服务时间的比例**”敏感。若 `F` 只占 3–5%，batch 10 的理论收益就是几个百分点；若 `F` 占 30%，收益才接近 20–30%。探针里 A→B 的 2.4× 是因为小表 `W` 很小、`F` 占比很高；真实 messages 表 `W` 很大（分区/索引/冲突/锁），收益会被摊薄。

### 6.2 真实瓶颈不只在 fsync

主报告的关键证据：

- 45 msg/s（4,500 msg/s）：DB 服务 3.1 ms/条，池等待 10.4 ms/次；
- 70 msg/s（7,000 msg/s）：DB 服务 4.66 ms/条，**池等待 819 ms/次**；
- CPU 只 13–14%，`gateway_evicted=0`、限流=0、`upstream_error=0`；
- 第一瓶颈是 **PG 写连接池 32** 的排队，不是 CPU、不是 Redis。

批量化能减少 commit 次数，但：

- 长事务会**占住连接池连接更久**；batch 越大，池等待可能越差；
- WAL 字节/FPI/索引写入不变；
- 一条失败回滚整批，seq 冲突重试粒度变大；
- 首条消息要等 batch 凑满，ack 延迟上升。

因此：**批量化是“可能提升吞吐”的候选，不是确定收益；必须先 A/B。**

---

## 七、落地方案对比

```mermaid
flowchart TD
  A["当前：1 条消息 = 1 个隐式事务"] --> B{"commit/fsync 占 DB 服务时间比例大吗？"}
  B -->|否| C["先查索引/堆写入/连接池/Redis"]
  B -->|是| D["零代码：commit_delay 100–500µs + commit_siblings"]
  D --> E{"p99/吞吐是否改善？"}
  E -->|是| F["保留参数，继续观察"]
  E -->|否| G["应用层 batch 10–50 + 1–2ms 窗口"]
  G --> H["优先 multi-row INSERT ... RETURNING"]
  H --> I["A/B：p99、吞吐、池等待、wal_sync、错误率"]
```

| 方案 | 做法 | DB 层预期 | 复杂度/风险 | 建议 |
|---|---|---|---|---|
| **0. `commit_delay`** | `commit_delay=100–500µs` + `commit_siblings=5–10` | 提高 group 概率，减少 sync 次数 | 零代码；给每次提交加延迟；需 A/B | **先试**，不行再动代码 |
| **1. 事务批量化** | 应用收集 10–50 条，`BEGIN … N×INSERT … COMMIT` | 减少 commit/fsync | 长事务占池、回滚粒度、ack 延迟 | 中等优先 |
| **2. multi-row INSERT** | `INSERT … VALUES (...),(...) … RETURNING` | 减少 commit + 往返，DB 层最优 | seq/idem/冲突映射复杂 | 长期方向 |
| **3. `pgx.Batch` + 单事务** | 一次发送 N 条，事务包裹 | 接近 2，往返少 | 错误处理/映射仍复杂 | 中等 |
| **4. `synchronous_commit=off`** | COMMIT 不等 WAL flush | 延迟大降 | 崩溃可能丢最近事务 | **禁止**（聊天消息） |

### 7.1 如果做 batch=10–50，必须处理的语义

1. **发号**：每条消息仍要先 `AllocSeq`（限流+幂等+INCR）；batch 内 N 条 = N 次 Redis 分配，或一次批量 Lua（需要改 Lua）；不能把不同会话的限流混在一起。
2. **幂等**：`MarkIdempotent` 在提交成功后对每条消息执行；batch 失败时不能提前写幂等缓存。
3. **冲突**：`ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING` 对多行仍可用，但 `RETURNING` 只返回真正插入的行；被幂等吸收的行需要回查；seq 唯一冲突会让整批失败，需要按行重试或 savepoint。
4. **ack**：必须等 COMMIT 成功后再 ack；batch 的“攒批窗口”（1–2 ms）会直接加到每条消息的 RTT 上。
5. **池**：batch 事务持有连接的时间 = 攒批 + 执行 + commit；32 条池下，batch 越大，池等待越可能恶化。建议 batch ≤ 50，并监控 `db_pool_acquire_wait_seconds_total / db_pool_acquire_count_total`。
6. **分区表**：messages 是哈希分区，multi-row 跨分区插入是允许的；但一条语句跨多个分区会增加锁/路由开销，需要实测。

---

## 八、下一步实验设计（建议）

**目标**：回答“批量化到底能把 4.5k msg/s 的 Knee 推高多少”，而不是只看 DB 微基准。

| 组 | 形态 | 参数 | 观测 |
|---|---|---|---|
| 基线 | 当前 1 条 INSERT 1 事务 | 100 连接 × 45 msg/s × 60s | 主报告数据 |
| 零代码 | `commit_delay=200µs`、`commit_siblings=5` | 同上 | `wal_sync` 次数、p99、池等待 |
| batch 10 | 10 条/事务，1–2 ms 窗口 | 同上 | 同上 + 每消息 ack RTT |
| batch 50 | 50 条/事务 | 同上 | 同上 |
| multi-row | 10 条/语句 | 同上 | 同上 |
| 压力点 | 70 msg/s | 100 连接 × 70 × 60s | 是否仍零错误、Cliff 是否后移 |

**验收指标**：

- 零错误、`ack == sent`；
- p99 不比基线差 > 20%（或超过 A/A 底噪才判定）；
- `wal_sync` 次数下降；
- 池等待不升高；
- 端到端每消息 RTT 不因攒批窗口显著恶化。

**结论口径**：只有“零错误 + p99 不退化 + 吞吐/池等待有可解释改善”才算收益；否则只记录“DB 层 commit 次数下降，但端到端无收益”。

---

## 九、对主报告结论的影响

- 主报告的 **Knee 4.0–4.5k msg/s、零错误上限 7.0k、Cliff 7.2k** 不变；本分析不重新定义容量。
- 主报告 §4.6 已明确：PG group commit 已在工作；应用层是“事务批量化”，不是 group commit；批量化只摊薄 commit/fsync 次数，不减少 WAL 字节/索引/池排队。
- **不要把探针的 2.4–6.2× 写进容量结论**；它只是“提交形态”的 DB 层上限，真实收益要按 §8 的 A/B 量。

---

## 十、一句话回答

> 现在是一条消息一个隐式事务；PG 默认**不会故意延迟**，只是把并发到达的 commit 合并到较少的 WAL flush（本轮 `wal_sync≈126 万` vs `tup_inserted≈533 万`）。应用层“多条消息一个事务”是**事务批量化**，能减少 commit/fsync 次数，**可能**提升吞吐；但它不减少 WAL 字节/索引写入，且长事务会占连接池、放大尾延迟。先做 `commit_delay` 零代码 A/B，再做 batch=10–50 的 A/B；`synchronous_commit=off` 不可用于聊天消息。

---

## 附录 A：微探针原始命令

```bash
# 临时表（已删除）
CREATE TABLE perf_wal_probe(id bigserial primary key, v text not null);

# A 单行 autocommit（psql 2000 条）
INSERT INTO perf_wal_probe(v) VALUES ('x');   -- ×2000

# B 一个事务 2000 行
BEGIN;
INSERT INTO perf_wal_probe(v) VALUES ('x');   -- ×2000
COMMIT;

# C 一条 multi-row
INSERT INTO perf_wal_probe(v) SELECT 'x' FROM generate_series(1,2000);

# E batch=10（200 次）
BEGIN;
INSERT INTO perf_wal_probe(v) SELECT 'x' FROM generate_series(1,10);
COMMIT;                                        -- ×200

# D 32 并发（pgbench）
pgbench -n -U postgres -d our_chat -c 32 -j 32 -t 63 -f ins_one.sql
```

## 附录 B：数据与代码索引

| 材料 | 路径/位置 |
|---|---|
| 探针中位值 | `data/wal_probe_agg.json` |
| 探针逐次原始值 | `data/wal_probe_raw.json` |
| 稳态 INSERT | `biz/internal/service/message.go:154-166`、`:217-219` |
| 低频事务路径 | `biz/internal/service/message.go:233-265` |
| 发号+限流+幂等 Lua | `biz/internal/service/seq.go:242-245` |
| 幂等缓存写入 | `biz/internal/service/message.go:313-317` |
| 上行调用与 ack | `biz/internal/realtime/handleUplink.go:145-169` |
| PG 配置/统计 | 本文 §3.2、§3.3；`pg_stat_wal`、`pg_stat_database` |

> 探针表 `perf_wal_probe` 已确认 `to_regclass` 为 `dropped`；没有改写 `messages` 及任何业务表。
