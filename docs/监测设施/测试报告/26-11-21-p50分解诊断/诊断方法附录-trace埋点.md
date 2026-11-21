# 诊断方法附录：per-message 分段 trace（可复用）

> 本文是 `26-11-21-p50分解诊断` 的**方法附录**，供下一期直接照做。
> 场景：需要回答"一条消息内部各段各花多少、段与段之间有没有空隙、省掉的往返去哪了"。
> 约束：**不改产品代码**（产品代码零改动是硬要求，见 SOP §1 红线）。

---

## 1 为什么不用现成的 metrics

现有埋点（`db_query_duration_seconds` / `redis_cmd_duration_seconds` / `db_pool_acquire_*`）是**聚合量**：

- 只能给"均值/分位"，给不出"这一条消息的各段时长"；
- `db_pool_acquire_wait` 是 pgxpool 的**累计** `AcquireDuration`，没有直方图，无法出 p50；
- 更关键的是：**给不出空隙**。而"段与段之间有没有被调度走"恰恰是把"少两趟不省"证伪/坐实的关键。

所以要逐消息打点。

## 2 埋点方式（仓库外副本 + 环境变量开关）

### 2.1 原则

1. **不在仓库里改一行**：`cp -R biz /tmp/biz-diag2`，所有改动只存在于副本；`git status` 全程必须只有 `?? .codebuddy/`。
2. **默认零行为差异**：开关是环境变量，未设置时所有打点函数立即 `return`（连 `time.Now()` 都不调）。
3. **只监听 loopback**（若同时要 pprof）：`127.0.0.1:6061`，不暴露局域网。

### 2.2 加一个 `internal/diagtrace` 包

```go
// /tmp/biz-diag2/internal/diagtrace/trace.go
package diagtrace

type Event struct{ Name string; S, E float64 }   // 相对进程启动的毫秒
type Msg   struct{ CMID string; S, E float64; Events []Event }

func Begin(ctx context.Context, id string) (context.Context, func())  // 每个请求入口调用
func Mark(ctx context.Context, name string, s, e time.Time)            // 每段调用
```

- `Begin` 把 `*rec` 放进 ctx，并登记到全局 `pending`；
- `Mark` 从 ctx 取 `*rec`，append 一个 `{name, s, e}`；
- 一个 2 s 的 ticker 把**已完成**（`E > 0`）的记录追加写 JSONL（`DIAGTRACE_FILE`）。
- **坑**：`Begin` 时消息还没结束（`E=0`），若不加过滤就落盘，后续统计会把墙钟算成负数（本期踩过：均值 −157 ms）。

### 2.3 四个打点位置（覆盖 5 段）

| 位置 | 打点名 | 说明 |
|---|---|---|
| 请求入口（`realtime/handleUplink.go` 的 `handleMessageSend`，`metrics.MessageInTotal.Inc()` 之后） | `Begin(ctx, in.ClientMsgID)` + `defer finish()` | trace id 直接用 `clientMsgId`，无需另造 |
| 三个服务调用边界（`GetConversationMembers` / `PersistMessage` / `FanoutDownlink`） | `members` / `persist_total` / `fanout` | 容器段，用于粗粒度校验 |
| pgx tracer（`db/db.go` 的 `TraceQueryEnd`） | `pg:<model>` | **注意：tracer 在取得连接之后才触发，所以 pg 段不含 acquire** |
| go-redis Hook（`db/observability.go` 的 `ProcessHook` / `ProcessPipelineHook`） | `redis:<cmd>` / `redis:pipeline` | **含取连接**（hook 包住了 `withConn`） |

**关键认知**：`PG acquire` 没有也不会有一个"段"——它正好落在 `evalsha → pg:messages` 的**空隙**里。把空隙单独统计，比硬造一个 acquire 字段更准（也顺带验证了 `db_pool_acquire_wait` 的逐消息形态）。

## 3 分析（`perf/diag-trace-analyze.py`）

```bash
python3 perf/diag-trace-analyze.py /tmp/trace_arm1.jsonl /tmp/trace_arm2.jsonl
```

输出四块：

1. **墙钟 / leaf 段和 / 空隙和**（p50 + 均值）与覆盖率 `leaf ÷ wall`；
2. **每条消息的 leaf 段数与跨消息并发**（扫描线算峰值/平均在飞）；
3. **每段 p50/p95/均值/占比**；
4. **空隙分布**：按 `前段 → 后段` 归类给 p50/p90/p99/max，并对主导空隙出 1 ms 分桶直方图。

### 3.1 判读规则（本期验证过）

| 观察 | 结论 |
|---|---|
| 除一处外所有 gap p50 ≈ 0.00 ms | 段间**没有被调度走**，goroutine 连续执行 |
| 某处 gap 呈**双峰**（部分 0–1 ms、其余摊到 10–20 ms） | 该处是**连接池排队**，不是固定开销 |
| `leaf ÷ wall` ≈ 75%–80% | 剩下 20%–25% 是空隙；若 > 40% 说明有段没打点 |
| 相邻段逆序率 < 1% | 段内严格串行，无并行 |

### 3.2 本期结论（作为样例）

- 合并模式 24,478 条：只有 `redis:evalsha → pg:messages` 非零（p50 **4.97** / p99 **19.23** ms），其余 5 处 gap 全部 **0.00 ms**；
- 该 gap 分布：**32.5% 落在 0–1 ms**，其余摊到 2–20 ms → 32 条 PG 连接池的排队形态，与 `db_pool_acquire_wait` 均值 5.64 ms 互证；
- 两臂对照（只切 `MSG_ALLOC_LUA`）：Redis 段 **−3.71 ms**、PG 段 **+2.80 ms**、净 **−0.91 ms**（实测墙钟 −0.93 ms）。

## 4 开销（必须如实记录）

同二进制、同参数，只切 `DIAGTRACE_FILE`（本轮实测）：

| 指标 | 关 | 开 | 变化 |
|---|---|---|---|
| p50 | 25.0 | 24.0 | **0（噪声内）** |
| p95 | 34 | 34 | 0 |
| p99 | 42 | 53 | **+26%** |
| p999 | 105 | 127 | +21% |

**规则**：埋点轮只用于**结构与差值**分析；**一切性能数字取关闭轮**。若某期必须在开启状态下报延迟，须在报告里引用本表作为修正依据。

## 5 常见坑

1. **未完成记录**：`Begin` 即入队、`E` 尚未赋值 → 落盘后墙钟为负。必须先过滤 `E > s`。
2. **`pg:` 与 `redis:` 口径不同**：前者不含取连接、后者含。跨类型相加前必须说明。
3. **pipeline 子命令**：客户端一次 `pipeline`、服务端 N 次命令。统计"命令量"时按服务端算（`redis-cli info stats` 或 pod 侧 `total_commands_processed` 差值），别用指标 count 直接当服务端负载。
4. **进程重启即计数归零**：换臂必然重启，所以短窗口一律用**累计计数器差值**，不要 `increase()`（SOP §7.2）。
5. **trace 副本 ≠ 生产二进制**：只能拿它做**同副本内的臂间差值**，绝对值不可直接外推到生产。

## 6 复用清单（下一期照做）

```bash
# 1) 复制 + 打点
rm -rf /tmp/biz-diag2 && cp -R biz /tmp/biz-diag2
#   （加入 internal/diagtrace + 上述 4 处打点，见 §2）
cd /tmp/biz-diag2 && go build -o /tmp/biz-diag2-bin ./cmd/biz

# 2) 起服务（开关打开）
DIAGTRACE_FILE=/tmp/trace_arm.jsonl /tmp/biz-diag2-bin &
# 3) 冒烟 → 开压（先跑一轮关闭的做开销对照）
# 4) 分析
python3 perf/diag-trace-analyze.py /tmp/trace_arm_a.jsonl /tmp/trace_arm_b.jsonl
# 5) 归档：data/trace_summary.json + shots/trace_*_sample2000.jsonl.gz
```
