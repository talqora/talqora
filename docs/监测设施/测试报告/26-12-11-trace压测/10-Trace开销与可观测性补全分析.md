# 10 Trace 开销与可观测性补全分析

> 期次：`26-12-11-trace压测`。对应问题：trace 开销护栏（S1 p50 +1–2ms、p99 噪声）+ 成功路径/客户端/冷路径可观测性缺口。  
> 配套文档：[`指标口径与术语定义.md`](./指标口径与术语定义.md)、[`03-冷路径DB调用与Trace归因分析.md`](./03-冷路径DB调用与Trace归因分析.md)、[`09-Collector拒收Span与Trace完整性分析.md`](./09-Collector拒收Span与Trace完整性分析.md)。  
> 数据：`data/s1_off_r1.json`、`s1_off_r2.json`、`s1_on_r1.json`、`s1_on_r2.json`、`s2_on/off`、`s4_on/off`、`Trace压测分析报告.md` §4、§6、§8；`环境说明.md` §6；`web/src/ws/wsClient.ts`。  
> 本期目标是“用 trace 拆业务链路”，不是评估 trace 后端性能；本文只做护栏与可观测性补全，不改变容量结论。

---

## 一、结论

1. **Trace 开销可感知但有限**：S1 trace-off p50 16–17 ms vs trace-full 18 ms（约 +1–2 ms）；S2 trace-off 35 vs on 39.9 ms、S4 off 59 vs on 60.4 ms，p50 差异与 trace 无关（trace-off 同样高）。p99 轮间离散大于 A/A，不能用单次 p99 差异下结论。
2. **业务结论成立**：S2/S4 高延迟在 trace-off 下同样存在，说明不是 trace 制造；但**性能数值/容量结论应优先取 trace-off 轮**，trace-full 只用于结构与差值诊断。
3. **可观测性缺口**：
   - 客户端只有 `traceparent`，**没有客户端 span**；trace 从 gateway 开始，不能声称端到端客户端 trace；
   - 成功消息路径没有 info 日志，无法逐条做 trace ↔ log 关联；日志只有连接/失败等；
   - 冷路径缺少 `ensure_conversation`/`load_seq` 等 span（文档 03），self time 空洞；
   - 缺“首条消息/冷路径”计数，S2/S4 的冷路径占比只能推断；
   - Collector 自身指标没有被纳入本轮完整证据（文档 09）。
4. **补全原则**：补 span/日志要克制，避免为了可观测性制造新的性能问题（S3 已出现 Collector refused）。性能压测用 trace-off；诊断用 trace-full；生产按采样/尾采样。
5. **优先级**：先补冷路径 span 与首条消息计数（支撑 03/04 的 A/B）；再考虑成功路径采样日志/客户端 span；最后完善 Collector 数据质量监控。

---

## 二、证据：trace 开销

### 2.1 S1/S2/S4 on/off 对照

| 场景 | trace-off p50 / p99 | trace-full p50 / p99 | 结论 |
|---|---|---|---|
| S1（100×10×20s） | 16–17 / 36–42 ms（两轮） | 18 / 29–77 ms（两轮） | p50 约 +1–2 ms；p99 轮间散布大，不能归因 |
| S2（300×2×15s） | 35 / 111 ms | 40 / 108 ms | p50 +5 ms（含噪声）；p99 基本持平 |
| S4（500×1×15s） | 59 / 145 ms | 60 / 139 ms | 基本持平；高延迟在 off 臂也存在 |

- A/A（trace-off S1 两轮）：p99 42/36 ms，相对差约 16.7%；p50 约 1 ms 差异；
- trace-full S1 两轮 p99 77/29 ms，离散度大于 A/A；**不能**用单次 S1 p99 说“trace 让 p99 变差”；
- trace-full 下 S2/S4 的 p50 与 off 接近，直接排除“S2/S4 是 trace 开销造成”。

### 2.2 开销来自哪里

- 每条消息十余个 span：创建/结束、属性、导出（OTLP batch）、Collector 处理（含 tail_sampling 10s 缓存）；
- 客户端—gateway 同机 loopback 时 1–2 ms p50 抬高与 span 创建/导出链路一致；
- 本轮 trace-full 的 Collector 在全期接收 2.85M spans；S3 高峰出现 `receiver_refused_spans=2048`（文档 09）；
- 因此 trace-full 既影响被测进程少量 CPU（span 创建），也影响观测栈（Collector 内存/队列）；不能把 trace-full 数值当成生产基线。

---

## 三、可观测性缺口

### 3.1 客户端与成功路径

| 缺口 | 现状 | 后果 |
|---|---|---|
| 客户端 span | `web/src/ws/wsClient.ts` 只生成 `traceparent`，没有客户端 span | trace 从 gateway 开始；无法区分客户端排队/网络/ack 处理；不能声称端到端 trace |
| 成功消息日志 | 成功路径没有 info 日志（`data` 只记录连接/失败相关 trace↔log 命中） | 无法对每条成功消息做 trace ↔ Loki 日志关联；只能关联连接/失败日志 |
| 首条消息/冷路径计数 | 没有 `first_message`/`persist_path=tx|single` 计数器 | S2/S4 冷路径占比只能靠 trace 推断，无法直接 A/B |
| 冷路径 span | 缺 `biz.ensure_conversation`、`biz.load_seq`、`biz.idempotency.find` 等 | 池等待藏在 self time（文档 03） |
| Collector 数据质量 | `receiver_refused_spans` 未提前纳入仪表盘/门禁 | S3 发现 81/399 缺 span 后才回溯（文档 09） |
| 多副本/群聊/慢消费者 | 本轮未覆盖 | 结论不能外推 |

### 3.2 trace ↔ 日志关联现状

- 日志是 JSON，带 `trace_id/span_id`（Loki 可查）；本期验证过连接 trace 在 Loki 命中 gateway 日志；
- 但成功消息没有 info 日志，所以不能声称“每条消息都能 trace ↔ log”；
- 若为了关联每条成功消息而打印全量 info 日志，3k msg/s 会产生大量日志/IO/Loki 成本，尤其生产不可接受；
- 应使用**采样日志/错误日志/慢消息日志**，或在日志中只记录 clientMsgId/trace_id 的采样行，而非全量。

---

## 四、优化方案

### 4.1 性能测试口径（零代码，先执行）

1. **容量/性能对比以 trace-off 为准**；需要解释链路时用 trace-full；
2. 报告同时给 on/off 两臂，至少 2 轮；p99 差异 > 2× A/A 底噪才下结论；
3. trace-full 只用于：
   - 阶段归因（self time/slow-fast）；
   - 验证 trace 传播/看板；
   - 不用于“吞吐/容量提升”最终数字。
4. 记录每次 trace 配置（采样率/Collector 版本/是否 tail sampling），避免跨期混淆。

### 4.2 补冷路径 span 与计数器（优先，支撑 03/04）

| 项 | 类型 | 名称/字段 | 目的 |
|---|---|---|---|
| 会话兜底 | span | `biz.ensure_conversation` | 区分建会话 vs 池等待 |
| seq 冷装载 | span | `biz.load_seq` | 区分冷装载 vs 普通发号 |
| 幂等回查 | span | `biz.idempotency.find` | 双重借连接/回查可见 |
| 提及写入 | span | `biz.mark_mentions` | @ 路径 DB 等待 |
| Redis 发号降级 | span | `biz.bump_seq_db` + `fallback=true` | 降级路径可见 |
| 首条/路径计数 | Counter | `biz_persist_path_total{path="single|tx|cold"}` 或类似 | 量化 S2/S4 冷路径占比；低基数 |
| 首条消息标记 | span 属性 | `first_message=true/false` | A/B 时筛选首条消息 |

- 新增 span 先列入 `trace-load-analyze.py` 的 `OPTIONAL`，避免冷路径未触发导致完整率下降；稳定后再评估是否纳入核心；
- 计数标签不要带 convID/userID/clientMsgId（高基数）；只放 path/result 等低基数标签；
- 给 trace 加属性时控制数量/长度，避免 Collector 负担。

### 4.3 成功路径采样日志 / 客户端 span（后置）

**日志**：

- 成功路径默认不打全量 info；可在以下场景打结构化 warn/info：
  - 慢消息（超过阈值，如 ack 耗时 > 500ms）；
  - 首条消息/冷路径（低频）；
  - 幂等命中/降级；
- 字段：`trace_id/span_id`（自动）、`client_msg_id`（可用于对账）、`conversation_id`、`latency_ms`、`path`；**不要记录消息正文/隐私**；
- 若必须全量对账，用采样（如 1%）或 OTel Logs 采样，评估 Loki/磁盘成本；
- 不要为 trace↔log 对齐而把日志级别改为 info 全量，3k/s 下会放大日志与 Collector 负载（文档 09）。

**客户端 span**：

- 现状 `traceparent` 已由 `wsClient.ts` 注入，后端 trace 已关联；若要端到端，可在 Web 端用 OTel Web SDK 创建 `message.send` span 并把 traceparent 注入；
- 风险：Web SDK 包体/性能/浏览器兼容/采样；建议作为独立项目，先做采样/仅诊断环境；
- 未完成前，文档统一写“客户端注入 traceparent，无客户端 span”，不写“端到端 trace”。

### 4.4 Collector 数据质量监控（文档 09）

- 把 `otelcol_receiver_refused_spans`、`otelcol_processor_dropped_spans`、`otelcol_exporter_send_failed_spans`、queue/memory_limiter 指标接入 Grafana；
- 每次压测自动记录完整率/缺失 span，低于阈值（如 <95%）在报告中标红，不进入业务份额计算；
- 给 `Trace压测分析报告` 加数据质量门禁字段。

### 4.5 预期收益 / 代价

| 项 | 收益 | 代价/风险 |
|---|---|---|
| trace-off 作为性能口径 | 避免把 1–2ms trace 开销/噪声算进业务；结论更可信 | 需同时跑 on/off 两臂，测试时间增加 |
| 冷路径 span + 计数器 | 让 03/04 可量化 A/B；定位池 vs 业务计算 | 少量 span/计数开销；需防止 Collector 过载 |
| 采样日志/慢日志 | 支持慢消息 trace↔log；不炸 Loki | 日志采样有遗漏；需隐私/字段规范 |
| 客户端 span | 真正端到端；区分客户端/网络 | Web 包体/性能/兼容；建议后置 |
| Collector 监控 | 及时发现拒收，避免 S3 79.7% 再次发生 | 额外监控配置/告警维护 |

---

## 五、验证计划

| 组 | 变更 | 场景 | 观测 |
|---|---|---|---|
| 基线 | trace-off/on 两臂 | S1/S2/S4 | p50/p95/p99、A/A 噪声、root vs RTT |
| A | 补冷路径 span + 路径计数 | S2/S4 | self 空洞消失；cold 占比计数；trace 完整率不下降 |
| B | 慢消息/采样日志 | S2/S4/S3 | Loki 日志量、trace↔log 命中率、隐私字段检查 |
| C | 客户端 span（可选 PoC） | 浏览器/诊断环境 | 包体、发送延迟、trace 链路完整度 |
| D | Collector 数据质量面板/门禁 | S3 | refused/complete rate 自动记录；告警触发 |

**验收**：

- 性能报告同时有 on/off 与 A/A 说明；不把 trace-full p99 单次差异当结论；
- 冷路径 span/计数可复算，S2/S4 冷路径占比可量化；
- 采样日志不包含敏感内容，日志量在可接受范围；
- Collector 数据质量字段（complete rate、refused、missing）自动进入报告；
- 不新增业务错误/延迟退化。

---

## 六、风险与边界

1. **trace 不是业务依赖**：采集/日志/Collector 故障不能影响消息 ack；需保证 OTel 导出异步、失败不阻塞业务（现有实现需复核）；
2. **日志成本/隐私**：成功消息全量日志不可取；不要记录消息正文、token、手机号等；
3. **客户端 span**：Web 端环境差异大，不能把“有 traceparent”误写成“有客户端 span”；
4. **S3 数据完整性**：在文档 09 修复前，S3 绝对值仍有偏；新增 span 后需要重跑 S3 验证；
5. 本期未覆盖客户端真实网络、多副本、群聊；结论仅限本机诊断专项。

---

## 七、证据与代码索引

| 材料 | 位置 |
|---|---|
| on/off 原始数据 | `data/s1_off_r1..r2.json`、`s1_on_r1..r2.json`、`s2_on/off_r1.json`、`s4_on/off_r1.json` |
| 主报告 | `Trace压测分析报告.md` §4（trace 开销）、§6（数据质量）、§8（后续优化） |
| 环境边界 | `环境说明.md` §6（无客户端 span、无成功路径日志、Collector refused） |
| 客户端 traceparent | `web/src/ws/wsClient.ts`（`makeTraceparent`、`message.send`） |
| 冷路径 | [`03-冷路径DB调用与Trace归因分析.md`](./03-冷路径DB调用与Trace归因分析.md) |
| Collector 拒收 | [`09-Collector拒收Span与Trace完整性分析.md`](./09-Collector拒收Span与Trace完整性分析.md) |
