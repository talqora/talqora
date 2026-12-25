# Trace 压测分析报告（26-12-11）

> 期次：`26-12-11-trace压测`；环境事实见 [`环境说明.md`](./环境说明.md)，原始数据在 `data/`，Grafana 截图在 `shots/`。
>
> **本报告的目的不是分析 trace 本身，而是用 trace 拆业务链路：消息的延迟到底花在 gateway、biz、DB、Redis 还是 downlink。**
> trace 数量、span 完整率只放在最后一节“数据质量”，不作为结论。
>
> 指标口径（RTT/root/self time/stage share/fast-slow/完整率）见 [`指标口径与术语定义.md`](./指标口径与术语定义.md)。

### 配套专题分析（一点一文档）

| 文档 | 对应问题 | 优先级 |
|---|---|---|
| [`指标口径与术语定义.md`](./指标口径与术语定义.md) | RTT/root/self time/stage share/slow-fast/完整率等统一定义 | 读表前必看 |
| [`01-DB连接被Redis幂等写入持有分析.md`](./01-DB连接被Redis幂等写入持有分析.md) | DB 连接持有到 `MarkIdempotent` 之后约 2ms | P0 |
| [`02-幂等命中双重借连接分析.md`](./02-幂等命中双重借连接分析.md) | 幂等命中路径占 1 条连接再借第 2 条，可能自锁 | P0 |
| [`03-冷路径DB调用与Trace归因分析.md`](./03-冷路径DB调用与Trace归因分析.md) | `db.PG()` 绕过 `AcquireWrite`，池等待藏在父 self time | P0/P1 |
| [`04-首条消息冷路径放大分析.md`](./04-首条消息冷路径放大分析.md) | 首条消息建会话/装 seq/关系行事务同时抢写池 | P1 |
| [`05-写池32与连接预算分析.md`](./05-写池32与连接预算分析.md) | 32 写池排队、PG `max_connections=100` 多副本预算 | P1 |
| [`06-多连接低速率场景延迟分析.md`](./06-多连接低速率场景延迟分析.md) | S2/S4 低速率高连接为何 p50 39.9/60.4ms；trace-off 同样高 | P1（归因） |
| [`07-群聊Presence重复查询分析.md`](./07-群聊Presence重复查询分析.md) | 群聊 `FilterOnline` 与 `ReplicaOfBatch` 重复查 presence | P2 |
| [`08-Redis低载固定成本与Pipeline分析.md`](./08-Redis低载固定成本与Pipeline分析.md) | 低载 p50 中 Redis pipeline/evalsha/set 占约 53% | P2 |
| [`09-Collector拒收Span与Trace完整性分析.md`](./09-Collector拒收Span与Trace完整性分析.md) | `receiver_refused_spans=2048`、S3 完整率 79.7% | P1（数据质量） |
| [`10-Trace开销与可观测性补全分析.md`](./10-Trace开销与可观测性补全分析.md) | trace p50 +1–2ms、无客户端 span/无成功日志/缺冷路径 span | P2/护栏 |
| [`优化路线图与验证计划.md`](./优化方案/优化路线图与验证计划.md) | 优先级/依赖/预期收益/A/B 矩阵汇总 | 执行入口 |
| [`业界性能基准对标与资源上限分析.md`](../261224业界性能基准对标与资源上限分析.md) | 外部公开基准（Centrifugo/Redis/PG/Kafka/OpenIM/Mattermost 等）与同资源上限估算 |
| [`261224测试场景与单机资源固有缺陷分析.md`](../261224测试场景与单机资源固有缺陷分析.md) | 同机全栈/端口/磁盘/观测/单副本等测试台固有缺陷与复测方案 |

---

## 一、结论（先看 6 条）

| # | 业务结论 | 证据 |
|---|---|---|
| 1 | **gateway 传输和 downlink 不是瓶颈**：`gateway.message.forward` 中位约 0.35–0.61 ms，`gateway.downlink.write` 约 0.025 ms，`biz.fanout` <0.03 ms；所有场景 direct/fallback 正常、0 错误 | S0–S5 的 trace self time；`server_downlink_direct_total`/`gateway_downlink_total` |
| 2 | **S1 基准的延迟主要花在“DB 查询 + Redis 命令”**：root p50 17.3 ms；`db.query` 占 31.3%，`redis.pipeline` 27.0%，`redis.evalsha` 16.0%，`redis.set` 11.5% | `s1_on_r1_trace_sample_1000.json`；698 条完整 trace |
| 3 | **S3 高吞吐的尾部先卡在 DB 写池排队，不是 SQL 变慢**：root p50 21.5 ms、p95 38.5 ms；`db.pool.acquire` 占 14.1%；slow trace 比 fast trace 多 **+28.0 ms**，而 `db.query` 只多 **+1.5 ms** | S3 trace self-time / slow-fast 表 |
| 4 | **S2/S4（多连接、低消息率）延迟显著升高，但 trace-off 同样高**：S2 p50 35→40 ms、S4 59→60 ms；trace 不是原因。trace 显示 `db.pool.acquire` 占 44%/60%，是主要等待段 | S2/S4 on/off 对照 + trace self time |
| 5 | **S5 长稳态没有累积劣化**：120 s、59,700 条消息全部 ack；root p50 19.5 ms、p95 27.6 ms；池等待 p95 13.2 ms，未随时间抬升 | S5 trace sample + harness |
| 6 | **S2/S4 的低速率高连接延迟需要补业务 span 才能完全归因**：S4 slow trace 里 `biz.alloc_seq` +40.9 ms、`biz.persist_message` +31.6 ms，疑似首条消息/新会话冷路径；当前没有 `ensureConversation` 独立 span，不能把全部原因都归给 DB 池 | S4 slow-fast；`biz.persist_message`/`biz.alloc_seq` |

---

## 二、测试与数据

### 2.1 场景

| 场景 | 连接 × 速率 × 时长 | trace | 发送 / ack | 错误 |
|---|---|---|---|---|
| S0 | 50 × 2 × 15s | full | 1,450 / 1,450 | 0 |
| S1 A/A | 100 × 10 × 20s | off ×2 | 19,800 / 19,800 每轮 | 0 |
| S1 | 100 × 10 × 20s | full ×2 | 19,800 / 19,800 每轮 | 0 |
| S2 | 300 × 2 × 15s | full / off | 8,700 / 8,700 每臂 | 0 |
| S3 | 150 × 20 × 15s | full | 44,400 / 44,400 | 0 |
| S4 | 500 × 1 × 15s | full / off | 7,000 / 7,000 每臂 | 0 |
| S5 | 100 × 5 × 120s | full | 59,700 / 59,700 | 0 |

> 所有有效轮次均 `sent == ack`，无 `ack_timeout`、无 `message.error`、无重发；trace-full 轮的根 span 与客户端 RTT 的 p50 基本对齐（见 2.2）。
> 14:34–14:38 的三轮 label 带空格、参数未拆分，按 SOP 保留为 `_void`，不参与分析。

### 2.2 根 span 与客户端 RTT 对照

| 场景 | 客户端 RTT p50 / p95 | trace root p50 / p95 | 说明 |
|---|---|---|---|
| S0 | 14 / 23 ms | 14.3 / 29.2 ms | 低连接低速率，trace 与客户端一致 |
| S1 full | 18 / 29 ms | 17.3 / 26.0 ms | 一致 |
| S2 full | 39 / 62 ms | 39.9 / 64.6 ms | 一致，说明延迟来自服务链路，不是客户端统计 |
| S3 full | 22 / 36 ms | 21.5 / 38.5 ms | 完整 trace 318 条；见 §6 抽样缺口 |
| S4 full | 59 / 96 ms | 60.4 / 119.2 ms | 高连接低速率；trace-off p50 也是 59 |
| S5 full | 20 / 29 ms | 19.5 / 27.6 ms | 长稳态一致 |

> trace root 的 p99 样本仅 318–1000 条，不报 p99 业务结论；分位以 p50/p95 为主。

---

## 三、业务链路归因（本报告核心）

### 3.1 根延迟构成（fast 组，self time 占 root 的比例）

| 场景 | root p50/p95 | 第一大段 | 第二大段 | 第三大段 | 第四大段 |
|---|---|---|---|---|---|
| S0 | 14.3 / 29.2 | redis.pipeline 32.8% | db.query 27.1% | redis.evalsha 17.8% | redis.set 15.4% |
| S1 | 17.3 / 26.0 | db.query 31.3% | redis.pipeline 27.0% | redis.evalsha 16.0% | redis.set 11.5% |
| S2 | 39.9 / 64.6 | **db.pool.acquire 44.0%** | redis.pipeline 17.8% | db.query 13.7% | redis.evalsha 12.0% |
| S3 | 21.5 / 38.5 | redis.pipeline 27.0% | db.query 25.1% | **db.pool.acquire 14.1%** | redis.evalsha 13.8% |
| S4 | 60.4 / 119.2 | **db.pool.acquire 60.2%** | redis.pipeline 12.1% | redis.evalsha 10.7% | db.query 9.2% |
| S5 | 19.5 / 27.6 | db.query 29.2% | redis.pipeline 26.4% | redis.evalsha 15.2% | redis.set 11.2% |

**读法**：这是“fast 组”的 self time 占比（已扣除子 span），用于回答“正常消息的延迟花在哪”。不是把 `biz.uplink` 的包含时间重复加总。

### 3.2 尾部增量：slow trace 比 fast trace 多在哪

| 场景 | fast 定义 | slow 定义 | 最大增量段 | 增量 | 第二增量段 | 增量 |
|---|---|---|---|---|---|---|
| S1 | root ≤17.3 ms | root ≥26.0 ms | `db.pool.acquire` | **+15.9 ms** | `db.query` | +1.5 ms |
| S2 | root ≤39.9 ms | root ≥64.6 ms | `db.pool.acquire` | **+40.2 ms** | `biz.alloc_seq` | +32.5 ms |
| S3 | root ≤21.5 ms | root ≥38.5 ms | `db.pool.acquire` | **+28.0 ms** | `redis.evalsha` | +2.7 ms |
| S4 | root ≤60.4 ms | root ≥119.2 ms | `biz.alloc_seq` | **+40.9 ms** | `biz.persist_message` | +31.6 ms |
| S4 | 同上 | 同上 | `db.pool.acquire` | +19.1 ms | `db.query` | +9.6 ms |
| S5 | root ≤19.5 ms | root ≥27.6 ms | `db.pool.acquire` | **+14.5 ms** | `redis.evalsha` | +1.0 ms |

**结论**：

1. **S1/S5 低载**：尾部增量主要在 DB 取连接；SQL 本身只增加约 1.5–4 ms。说明 `db.pool.acquire` 的排队/唤醒是 p95 的主要来源。
2. **S3 高载**：池等待增加 28.0 ms，`db.query` 仅 1.5 ms；业务层没有出现 CPU 打满或 Redis 错误，说明是**写池排队**，不是 SQL 执行。
3. **S2/S4 多连接低速率**：池等待占 root 的 44%/60%，但 trace-off 的 p50 也分别是 35/59 ms，说明这不是 trace 采样引入的；S4 slow trace 中 `biz.alloc_seq`/`biz.persist_message` 的 self time 也很大，需要补 `ensureConversation`/事务 span 才能把“冷路径”与“池排队”分开。
4. **gateway/downlink 不是本轮的尾部来源**：`gateway.message.forward` self time 中位 0.35–0.61 ms，`gateway.downlink.write` 0.025 ms，`biz.fanout` <0.03 ms；direct/fallback 指标正常。这个结论只覆盖当前负载，不外推到更高吞吐。

---

## 四、trace 是否影响了性能？（护栏，不是主结论）

| 场景 | trace-off p50/p99 | trace-full p50/p99 | 结论 |
|---|---|---|---|
| S1 | 16–17 / 36–42 ms | 18 / 29–77 ms | p50 约 +1–2 ms；p99 轮间波动大，不能归因 |
| S2 | 35 / 111 ms | 40 / 108 ms | p50 +5 ms，p99 基本持平 |
| S4 | 59 / 145 ms | 60 / 139 ms | 基本持平 |

A/A trace-off 的 p99 为 42/36 ms，相对差约 **16.7%**；S1 trace-full 的两次 p99 为 77/29 ms，离散度大于 A/A。因此：

- **不能**用 S1 的单次 p99 差异声称“trace 让 p99 变差”；
- 可以说“本机 trace-full 的 p50 有约 1–2 ms 量级的抬高；p99 不构成结论”；
- S2/S4 的 trace-on/off 基本一致，证明这两档的高延迟不是 trace 造成的。

> 这一节只用于确认“业务结论不是 trace 开销制造的假象”，不展开 trace 自身指标。

---

## 五、正确性与下行

| 检查 | 结果 |
|---|---|
| 消息发送 / ack | 所有有效轮 `sent == ack`；0 错误分类 |
| `(conversation_id, seq)` 重复 | 0 行 |
| `(conversation_id, sender_id, client_msg_id)` 重复 | 0 行 |
| biz 下行 | `server_downlink_direct_total=287,401`，`fallback=1` |
| gateway 下行 | `delivered=287,401`，`dropped=1`，`evicted=0` |
| gateway 上行 | `ok=143,701`，无 upstream error |

说明：

- direct/fallback 基本全直发；1 次 fallback/dropped 出现在测试前/连接切换窗口，未造成消息失败。
- `dropped=1` 不等同于消息丢失：该轮客户端仍全部 ack；按 direct/delivered 对照，属连接不在本副本的瞬时路由事件，后续可作为单独 runbook 观察。
- 本轮没有做多副本 kill/D5 Redis 降级；这些仍是 V4 的后续覆盖项。

---

## 六、数据质量（只作门禁）

| 项 | 结果 |
|---|---|
| 抽样方式 | **1000 条时间窗分段搜索**（`--slices 10`），不是只取窗口最后 300 条 |
| 各场景 fetched / complete | S0 550/550、S1 698/698、S2 500/500、**S3 399/318（79.7%）**、S4 500/500、S5 1000/1000 |
| 业务统计使用 | 只使用完整 trace；S3 用 318 条，不把缺 biz span 的 trace 计入阶段份额 |
| S3 缺失 span | `biz.uplink` 50、`biz.fanout` 50、`biz.members` 48、`biz.persist_message` 43、`db.pool.acquire` 43、`db.query` 42 |
| trace error rate | 0 |
| Collector accepted/sent | 2,850,557 / 2,850,557 spans |
| processor dropped / exporter failed | 0 / 0 |
| receiver refused | **2,048**（S3 窗口一次批量，之后不再增长） |
| Tempo/Loki readiness | 压测后均 200 |
| 日志关联 | 连接 trace `d9ab6...`、`096d8...` 在 Loki 各命中 1 条 gateway 日志；消息成功路径没有 info 日志，不能强行声称“每条消息 trace↔log 可达” |

**准确性修正**：最初取的 300 条是最新窗口样本，全部完整；改成 1000 条时间分段后，S3 发现 81/399 条缺 biz span。因此不能写“所有场景 trace 100% 完整”。这些缺失 trace 的时间与 `receiver_refused_spans=2048` 重叠，可能是 Collector 在 S3 高峰拒收了一批 biz span；因果尚未最终确认。业务份额已改为只用 318 条完整 trace 计算，但缺失样本可能偏向 S3 前段/高峰，S3 的绝对值仍有偏差，方向性结论（写池排队）不变。

---

## 七、Grafana 证据

| 文件 | 看板 | 场景 / 时间窗 |
|---|---|---|
| `shots/s1_on_r1_tracing.png` | `talqora-tracing` | S1 trace-full，root 18 ms 级别 |
| `shots/s3_on_r1_tracing.png` | `talqora-tracing` | S3 高吞吐，trace 表 |
| `shots/s5_on_r1_tracing.png` | `talqora-tracing` | S5 长稳态 |
| `shots/s3_on_r1_overview.png` | `talqora-overview` | S3 服务指标/连接/消息/DB 面 |

> 截图是真实 Grafana 页面；`talqora-tracing` 表里部分行显示 `<root span not yet received>` 是 Tempo 搜索的 root 聚合延迟，不代表所有抽样 trace 都不缺 span（S3 时间分段抽样有 81/399 缺 biz span，已在 §6 说明）。数值结论以 `data/*.json` 与 trace 分析 JSON 为准。

---

## 八、后续优化

- **后续优化：补 `biz.ensure_conversation` / 首条消息事务 span** —— 把 S2/S4 的 `persist_message`/`alloc_seq` 高 self time 与 DB 池等待分开，否则“冷路径 vs 池排队”只能停留在假设。
- **后续优化：降低 `db.pool.acquire` p95/p99** —— S3 slow trace +28.0 ms、S2/S4 占 root 44%/60%；先查写池 32 的上限、事务持有时间和新会话事务，再考虑池扩容。
- **后续优化：评估 Redis 命令合并/批量** —— S1/S5 中 `redis.pipeline + evalsha + set` 合计约 50%–56% root；当前不是错误，但它是低载 p50 的固定成本。
- **后续优化：定位 Collector `receiver_refused_spans=2048`** —— 记录 S3 窗口的 queue/memory_limiter/OTLP 请求大小；refused 不应长期存在。
- **后续优化：消息成功路径补最小 info 日志（带 clientMsgId/trace_id）或采样日志** —— 当前只能从连接/失败日志关联 trace，无法对每条成功消息做 trace↔log 校验。
- **后续优化：补群扇出、多副本 D1–D7、S8 极限** —— 本轮是 trace 诊断专项，不是完整容量矩阵；这些缺口不能当成已覆盖。

---

## 九、复现

```bash
cd perf
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_on_r1 100 10 20 25
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s3_on_r1 150 20 15 25
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s5_on_r1 100 5 120 25

python3 perf/trace-load-analyze.py \
  --start <startedAt/1000> --end <endedAt/1000> \
  --limit 1000 --slices 10 --out docs/监测设施/测试报告/26-12-11-trace压测/data/<key>_trace_sample_1000.json
```

原始数据：`data/s1_off_r1..r2`、`s1_on_r1..r2`、`s2_on/off`、`s3_on`、`s4_on/off`、`s5_on`；分析汇总：`data/trace_summary.json`；截图索引：`shots/grafana_index.md`。
