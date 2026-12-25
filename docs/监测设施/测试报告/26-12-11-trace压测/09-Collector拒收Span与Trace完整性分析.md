# 09 Collector 拒收 Span 与 Trace 完整性分析

> 期次：`26-12-11-trace压测`。对应问题：S3 时段 `otelcol_receiver_refused_spans=2048`，S3 trace 完整率 318/399 = 79.7%，81 条缺 biz span。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`Trace压测分析报告.md`](./Trace压测分析报告.md) §6、[`环境说明.md`](./环境说明.md) §6。  
> 数据：`data/s3_on_r1_trace_sample_1000.json`、`data/s3_on_r1.json`、`shots/s3_on_r1_*`。  
> 配置参考：`docker/monitoring/otel-collector.yaml`（dev 基线；配置可能随仓库更新，以当前文件为准）。  
> **注意**：本期没有保留 Collector 自身的完整时间序列/日志片段，因此下面区分“已观测事实”与“待验证假设”，不能把原因说死。

---

## 一、结论

1. **已观测事实**：
   - S3 150×20×15s、44,400 条消息全部 ack、0 错误；
   - Collector `accepted=2,850,557`、`sent=2,850,557`、`processor dropped=0`、`exporter failed=0`；
   - `otelcol_receiver_refused_spans=2,048`，在 S3 窗口一次批量出现，之后不再增长；
   - S3 1000 条时间分段抽样 fetched 399、完整 318（**79.7%**），81 条缺 biz span；其他场景 S0/S1/S2/S4/S5 完整率 100%。
2. **影响**：S3 的 Trace 阶段统计只用 318 条完整 trace；缺失样本可能偏向 S3 高峰段，**S3 绝对值有偏差**，但“写池排队是 slow 第一大增量”的方向性结论仍成立（且 26-12-06 容量数据独立验证了写池）。
3. **业务消息没有丢**：所有有效轮 `sent == ack`、`server_downlink_direct` 正常、0 错误；这是**可观测数据丢失/拒收**，不是消息链路错误。
4. **最可能的方向（待验证）**：S3 是全期最高吞吐 + trace 100% 采样（每消息十余 span）的窗口，Collector 的 `memory_limiter`（dev 512 MiB / spike 128 MiB）或接收端队列在高峰拒绝了一批 span；`tail_sampling`（decision_wait 10s、num_traces 100000）与批量导出也会放大瞬时内存。没有证据表明是 Tempo 不可用（exporter failed=0、accepted=sent）。
5. **处理顺序**：先补 Collector 指标/日志定位拒绝发生在哪一层 → 调整 memory_limiter/批量/采样 → 重跑 S3 验证 refused=0、完整率 ≥99% → 再引用 S3 绝对值做优化验收。**不要只把 `receiver_refused_spans` 静音**。

---

## 二、证据

### 2.1 数据质量门禁

| 项 | 结果 |
|---|---|
| S3 traced / fetched | 399 |
| S3 complete / rate | **318 / 79.7%** |
| S3 missing spans | `biz.members` 57、`biz.persist_message` 50、`biz.uplink` 47、`db.pool.acquire` 47、`biz.fanout` 47、`db.query` 44 |
| 其他场景完整率 | S0 550/550、S1 698/698、S2 500/500、S4 500/500、S5 1000/1000 = 100% |
| Trace error rate | 0 |
| Collector accepted / sent | 2,850,557 / 2,850,557 |
| processor dropped / exporter failed | 0 / 0 |
| receiver refused | **2,048**（S3 窗口一次批量，之后不再增长） |
| Tempo/Loki readiness | 压测后 200 |

### 2.2 采样与缺失计数

- `s3_on_r1_trace_sample_1000.json` 是 1000 条**时间窗分段抽样**（`--slices 10`），不是窗口末尾 300 条；
- 399 fetched 中 81 条不完整，多数缺 `biz.*`/`db.*` span（`gateway.*` 仍在，所以 trace 仍能按 gateway root 搜索到）；
- 缺失时间与 `receiver_refused_spans=2048` 出现的 S3 高峰重叠；但**因果尚未最终确认**，因为本轮没有冻结 Collector 的完整指标/日志，不能看到每个 refusal 的时间戳和处理器名称。

### 2.3 与 26-12-11 环境/配置的关系

- dev trace 配置（`环境说明.md`）：`OTEL_TRACE_SAMPLE_RATIO=1.0`，Collector 尾采样正常 100%；
- `docker/monitoring/otel-collector.yaml` 当前 dev 配置（需以实际运行配置为准）：
  - `memory_limiter`: `check_interval: 1s`、`limit_mib: 512`、`spike_limit_mib: 128`；
  - `batch`: `timeout: 5s`、`send_batch_size: 8192`；
  - `tail_sampling`: `decision_wait: 10s`、`num_traces: 100000`、baseline 100%；
  - exported to `tempo:4317`（OTLP gRPC）；
  - Collector 自监控 Prometheus 端口 8888（`otelcol_*` 指标）。
- S3 是最高吞吐窗口（3,000 msg/s × 100% trace，每消息十余 span，持续 15 s + ramp）；`tail_sampling` 要等 `decision_wait` 才能决定，期间需缓存大量 trace/span，叠加 `batch` 与导出流量，内存/队列压力最大。

---

## 三、机制与可能原因

### 3.1 `receiver_refused_spans` 是什么

OTel Collector 的 `otelcol_receiver_refused_spans` 表示**接收端因为下游处理链路拒绝（例如 memory_limiter 触发、队列满、consumer 返回错误）而没有接受的 span 数**。它不是 Tempo 写入失败（那会体现在 exporter failed / queue）；也不是应用没有产生 span（应用侧 trace error=0，gateway root 仍在）。

```text
应用 OTLP
  → OTLP receiver
     ├─ memory_limiter 检查（超限则拒绝/丢弃）
     ├─ tail_sampling（decision_wait 缓存）
     ├─ batch（积压）
     └─ exporter → Tempo
           ↑ 如果 exporter 失败/队列满也会反压
```

### 3.2 候选原因与判断

| 假设 | 支持证据 | 反证/缺口 | 判断 |
|---|---|---|---|
| memory_limiter 触发（512MiB/128MiB spike 对 S3 高峰偏小） | S3 高峰；Collector 配置 512MiB；tail_sampling 缓存 + batch + 导出 | 没有当轮 memory_limiter 时间序列/日志 | **最优先验证** |
| 接收端/导出队列满 | 高吞吐突发；batch 8192/5s；Tempo 单实例 | accepted==sent、exporter failed=0、processor dropped=0；没有 queue_size 曲线 | 可能但非唯一 |
| tail_sampling 内存/num_traces 超限 | decision_wait 10s、baseline 100% | num_traces=100000，S3 15s×3000=45k trace 未超 10 万；但 span 数多 | 需看指标 |
| Tempo 写入失败/不可用 | — | accepted=sent、exporter failed=0；Tempo ready 200 | 不支持 |
| 应用没有发/采样丢弃 | — | gateway root 在、trace error=0、accepted 2.85M | 不支持 |
| 测试前/中 Collector 重启/配置变更 | — | 无记录；若重启会更多拒绝 | 需查日志/重启记录 |

> 结论：**先定位再调参**。不要直接把 `memory_limiter` 调大而不看容器内存/CPU；也不要通过降低采样掩盖 S3 问题（会失去诊断能力）。

### 3.3 为什么 S3 特别容易中

- S3 3,000 msg/s 是有效场景最高消息速率，trace 100%；
- 每条消息的 span 数（gateway + biz + db + redis + downlink）约十余个；S3 单场景约数十万级 span（全期 accepted 2.85M）；
- `tail_sampling` 必须等 10 s 决定，不能立即释放；`batch` 5s/8192 也积压；
- dev Collector 512MiB limit 相对较小；如果容器还同时跑 Loki logs pipeline，memory_limiter 是**进程级共享**（`memory_limiter` 在 traces 和 logs 两个 pipeline 都引用同一个实例），日志突发也会影响；不过本轮主要 trace。

---

## 四、优化方案

### 4.1 先补观测（必须）

1. **抓取/记录 Collector 自身指标**：Prometheus 已抓取 `otel-collector:8888`？需确认 job 存在；至少记录：
   - `otelcol_receiver_refused_spans`、`otelcol_receiver_accepted_spans`；
   - `otelcol_processor_refused_spans` / `otelcol_processor_dropped_spans`；
   - `otelcol_processor_memory_limiter_*`（看是否 limit）；
   - `otelcol_exporter_queue_size` / `queue_capacity`、`otelcol_exporter_send_failed_spans`；
   - Collector 进程 RSS、CPU、GC。
2. **保留 Collector 日志**：S3 窗口归档；检查是否有 `memory limiter`、`dropping data`、`queue full`、`refusing` 等；
3. **关联时间戳**：把 refused 时间与不完整 trace 的时间对比，确认是否同段；
4. **记录配置版本/重启**：每次压测标注 Collector 运行配置与启动时间。

### 4.2 配置调整（按验证结果逐项 A/B）

| 调整 | 作用 | 风险/注意 |
|---|---|---|
| `memory_limiter.limit_mib` 512→1024、`spike_limit_mib` 128→256（或按容器内存预算调整） | 给 S3 峰值更多缓冲 | 必须低于 Collector 容器内存上限；同时看 Loki/其它 pipeline；不是越大越好 |
| 提高 Collector 容器内存/CPU limit 或独占 S3 trace collector | 避免与 Loki/log pipeline 竞争 | 同机 32GiB colima，需留余量；生产另评估 |
| `batch.send_batch_size` / `timeout` 调整 | 降低积压/提高导出效率 | batch 太大增内存；太小增请求数；需 A/B |
| `tail_sampling.decision_wait` / `num_traces` | 降低缓存/提前释放 | decision_wait 太短可能让慢 trace 判定失真（阈值 500ms）；num_traces 太大占内存；需结合 S3 trace 数 |
| 调整导出队列 / `sending_queue`（若启用） | 平滑 Tempo 写入峰 | 队列占内存；Tempo 失败时可能堆积；需监控 |
| 压测期间对 trace 采样（如 head 50% 或仅诊断轮 100%） | 降低 body 体积 | 诊断要完整；容量轮可用 off/low sampling；不能为了通过测试牺牲 S3 诊断 |

### 4.3 不建议

- 不要简单把 `receiver_refused_spans` 告警忽略；
- 不要在未定位前关闭 `memory_limiter`（会让 Collector OOM，反而丢更多）；
- 不要把 S3 绝对值写入容量承诺；S3 完整率只有 79.7%；
- 不要把 trace 采样降得让错误/慢 trace 丢失；错误/慢应保留。

### 4.4 预期收益

| 目标 | 现状 | 期望 |
|---|---|---|
| S3 `receiver_refused_spans` | 2,048 | **0** |
| S3 trace 完整率 | 79.7% | **≥99%（理想 100%）** |
| S3 阶段统计偏差 | 缺 81 条（可能偏高峰） | 完整样本用于复核 S3 绝对值 |
| Collector 内存/CPU | 未记录/512MiB limiter | 有曲线，不触发 limiter |
| 业务消息 | 0 错误 | 不受影响（trace 调整不改业务） |

---

## 五、验证计划

| 步骤 | 操作 | 观测/验收 |
|---|---|---|
| 1 | 记录基线配置/指标，重跑 S3 150×20×15（先不改配置） | 复现 refused>0？看 memory_limiter/queue 指标，定位层 |
| 2 | 调整 memory_limiter（A/B） | refused 是否归零；Collector RSS/CPU；业务 0 错误 |
| 3 | 再调 batch/tail_sampling（如需） | 查看完整率、内存、导出延迟；不要同时改多个变量 |
| 4 | 用 1000 条分段抽样复算 | `trace_complete_rate` ≥99%；missing_counts 0/near 0 |
| 5 | 对比 S3 trace 阶段份额 | 确认写池排队结论是否仍成立、绝对值是否变化 |

**验收命令/方法**：

- 用 `perf/trace-load-analyze.py` 按 S3 时间窗重新抽样；
- 从 Prometheus 查询 `otelcol_receiver_refused_spans` 增量应为 0；
- 检查 `s3_on_r1_trace_sample_1000.json` 的 `analyzed_complete == fetched`；
- 同步核对业务 `sent == ack`、0 错误、Tempo ready。

---

## 六、风险与边界

1. 本轮没有 Collector 完整指标/日志，原因只能列为假设；必须补采集后再确认；
2. 调整 memory_limiter 可能导致 Collector OOM/与其它容器争内存；需设置容器内存上限并观察 RSS；
3. 调低采样可以避免拒收，但会削弱 S3 诊断能力；错误/慢 trace 必须保留；
4. 同机 colima 资源有限，生产应独立部署 Collector/对象存储，不直接照搬 dev 调参；
5. S3 的 79.7% 完整率只影响 S3 绝对值，不否定 26-12-06 容量结论或本轮写池方向性结论。

---

## 七、证据与配置索引

| 材料 | 位置 |
|---|---|
| S3 trace 分析 | `data/s3_on_r1_trace_sample_1000.json`（fetched/analyzed/missing/incomplete ids） |
| 主报告数据质量 | `Trace压测分析报告.md` §6 |
| 环境配置 | `环境说明.md` §3、§6 |
| Collector dev 配置 | `docker/monitoring/otel-collector.yaml`（memory_limiter/batch/tail_sampling/telemetry） |
| 指标定义 | [`指标口径与术语定义.md`](./指标口径与术语定义.md) §3、§6 |
| 复算脚本 | `perf/trace-load-analyze.py` |
