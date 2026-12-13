# 09 · 全链路分段 trace 方案：从"平均 24 ms"到"这条消息的 24 ms 花在哪"

> 一句话结论：**metrics 告诉你"分布长什么样"，trace 告诉你"这一条为什么慢"；本项目的 p50 已拆到 99.8% 可归因，靠的正是逐消息 trace，而它现在只是一份跑在 `/tmp` 副本里的临时埋点——本篇把它变成可落地的方案：P1 只做 biz 内部 4 段、关闭态零开销，P2 打通 gateway→biz 的 traceID，P3 接 OTLP 后端并加慢请求尾采样。**
>
> 状态：**方案，不是已完成功能。** 现状事实（本期已在仓库外副本实现并验证）见 [`诊断方法附录-trace埋点.md`](../../../../监测设施/测试报告/26-11-21-p50分解诊断/诊断方法附录-trace埋点.md)；本文讲"怎么把它做成产品能力"。
>
> 阅读前置：为什么需要它（本环境地板）见 [13 VM 环境下优化无法量化的原理](../技术分析/13-VM环境下优化无法量化的原理.md)。

---

## 分节索引

| 节 | 内容 |
|---|---|
| 一 | 术语表（span / trace / 采样 / OTLP / 上下文传播） |
| 二 | metrics vs trace 的分工 |
| 三 | span 树与"哪些段现在有指标" |
| 四 | PG acquire 的口径坑（本方案必须写明的约束） |
| 五 | 三条路线对比 + 推荐 |
| 六 | 采样率 × 开销的估算与实测 |
| 七 | WS → gRPC → biz → Redis/PG → 下行 |
| 八 | 正文不入 trace、保留期、访问控制 |
| 九 | P1 / P2 / P3 与验收口径 |
| 十 | 五个坑（含 −157 ms 负墙钟） |
| 十一 | 关联文档 |

---

## 一、术语表

| 名词 | 全称 / 通俗解释 |
|---|---|
| **trace（链路）** | 一次请求在系统里走过的完整路径，由若干 **span** 组成的一棵树。 |
| **span（段/跨度）** | 一个"有开始、有结束、有名字"的操作区间，例如"PG INSERT 耗时 6.09 ms"。span 可以嵌套，形成父子关系。 |
| **traceID** | 贯穿整条链路的随机 ID（如 16 字节十六进制）。跨进程时靠它把两边的 span 拼成一棵树。 |
| **spanID / parentSpanID** | 单段的 ID 与"我是谁的儿子"，用于重建树。 |
| **context propagation（上下文传播）** | 把 traceID 从进程 A 传到进程 B 的机制：HTTP 头（`traceparent`）、gRPC metadata、消息属性。**不做传播，就只能得到一堆孤立的段**。 |
| **OTel（OpenTelemetry）** | CNCF 的观测标准：统一的 API/SDK/协议（OTLP），厂商中立。 |
| **OTLP** | OpenTelemetry Protocol，SDK 把 span 发给后端的线协议（gRPC/HTTP）。 |
| **头部采样（head sampling）** | 在链路**入口**就决定"这条要不要采"，决定后全链路一致。便宜、简单，但会漏掉"偶发的慢请求"。 |
| **尾部采样（tail sampling）** | 先把 span 都收着，等链路结束后**按结果**决定留不留（例如"只留 p99 以上的"）。能保住慢请求，但需要缓冲（内存）与中心化收集器。 |
| **背压丢弃（backpressure drop）** | 导出队列满时**主动丢 span**，而不是让业务线程阻塞。原则：观测不能拖垮被观测系统。 |
| **合并 Lua** | 本项目的限流+幂等+发号三合一脚本，一次 `EVALSHA` 完成（`biz/internal/service/seq.go`）。 |

---

## 二、与 metrics 的分工：为什么两者缺一不可

### 2.1 一句话区别

> **metrics 是"每秒抽一次血的体检报告"，trace 是"这一次发病的病历"。**

### 2.2 逐项对比

| 维度 | metrics（Prometheus） | trace（本方案） |
|---|---|---|
| 数据形态 | **聚合**：counter / gauge / histogram 的 sum、count、bucket | **逐条**：一次请求的 span 树（含父子关系） |
| 能回答 | "p50 是多少""错误率多少""池占用多少" | "**这一条**的 24 ms 里，PG 占多少、Redis 占多少、段间空隙占多少" |
| 不能回答 | 单条归因；段与段之间的**空隙**（metrics 只有"段内耗时"） | 长期趋势（逐条数据太贵，必须靠采样） |
| 成本 | 极低（固定 label 基数下 O(1)/次） | 高（每消息 5–7 个事件 + 序列化 + 落盘） |
| 保留期 | 周到月（取决于远端存储） | 小时到天（采样后更短） |
| 采样 | 不需要（全量计数） | **必须**（否则开销 +26%，见 §六） |
| 本项目现状 | 已有 `server_message_duration_seconds`、`db_query_duration_seconds{model}`、`redis_cmd_duration_seconds{cmd}`、`db_pool_acquire_wait_seconds_total` | 只有 `/tmp` 副本里的 `internal/diagtrace`（不随产品发布） |

### 2.3 缺了 trace 会怎样：一个具体的误判

本期就发生过一次：

| 阶段 | 只有 metrics 时的结论 | 加了 trace 之后的结论 |
|---|---|---|
| 合并 Lua 后 | 往返 3.102 → 1.023（−67%），p50 24 → 24 ms | p50 不变**不是**因为"那 3 ms 不在关键路径上" |
| 归因 | 只能猜："3 ms 里可压缩部分远小于 9 ms"（C 报告 §3.3 的原话） | **省下 3.71 ms，其中 2.80 ms 被 PG 段排队吸收**，净剩 0.91 ms |
| 决策 | 不知道该不该继续做 D / setnx 合并 | 明确"在本环境不兑现 p50，只承诺命令量" |

来源：`26-11-21-合并Lua优化/合并Lua优化压测报告.md` §3.3；`26-11-21-p50分解诊断/p50分解诊断报告.md` §11。

**metrics 能看到"没变"，trace 才能回答"为什么没变"。**

### 2.4 反过来，缺了 metrics 会怎样

trace 的采样率一旦低于某个值，**长尾事件就采不到**，而长尾恰恰是最需要看的：

| 事件 | 出现频率 | 1% 采样下每小时能采到几条（按 990 msg/s ≈ 356 万条/小时） |
|---|---|---|
| 普通消息（p50 22 ms） | 100% | ~35,600 条（白采） |
| p99 慢消息（>50 ms） | 1% | ~356 条 |
| p999 极慢（>105 ms） | 0.1% | ~36 条 |
| 真正的异常（如 pool 排队 >80 ms） | 0.01% | ~3–4 条（**不够做分布**，只能看单例） |

**结论：trace 负责"样本级的因果"，metrics 负责"全量的分布与告警"。** 两者不是替代关系。

---

## 三、span 模型：一条 `message.send` 长什么样

### 3.1 span 树

```mermaid
flowchart TD
    R["message.send（root）<br/>traceID 由 gateway 生成"] --> G1["gw.recv<br/>读循环 + json 解析<br/>conn.go:178"]
    G1 --> G2["gw.uplink<br/>Forward 全程（含等 ack）<br/>grpc.go:175"]
    G2 --> B1["biz.alloc（合并 Lua）<br/>限流+幂等+发号<br/>seq.go"]
    B1 --> B2["biz.pg.acquire<br/>【无 span，见 §四】"]
    B2 --> B3["biz.pg.insert<br/>INSERT+commit（fsync 主导）<br/>message.go:160-166"]
    B3 --> B4["biz.idem_set<br/>SETNX 幂等标记<br/>seq.go"]
    B4 --> B5["biz.presence.x2<br/>ZRangeByScore + HMGet<br/>presence.go:127-175"]
    B5 --> D1{"下行"}
    D1 -->|"99.9997%"| D2["biz.downlink.direct<br/>gRPC 下行流<br/>directdownlink.go:66"]
    D1 -->|"0.0003%"| D3["biz.downlink.fallback<br/>Redis PUBLISH"]
    D2 --> A1["gw.ack<br/>enqueue 回帧<br/>conn.go:199-223"]
    D3 --> A1

    style B2 fill:#ffe6e6
    style B3 fill:#ffe6e6
```

### 3.2 逐段：现在有没有指标？

| # | 段 | 进程 | 介质 | 现有指标 | trace 才能给的 |
|---|---|---|---|---|---|
| 1 | `gw.recv`（读帧 + 解析） | gateway | CPU | ❌ 无（只有总时长） | 解析耗时、帧大小 |
| 2 | `gw.uplink`（含等 ack） | gateway | gRPC | ✅ `gateway_uplink_duration_seconds` | 与 biz 内部的差值 = 网络+调度 |
| 3 | `biz.alloc`（合并 Lua） | biz | Redis | ✅ `redis_cmd_duration_seconds{cmd="evalsha"}`（**含取连接**） | 单条耗时、是否走了 fallback |
| 4 | `biz.pg.acquire` | biz | 池 | ⚠️ `db_pool_acquire_wait_seconds_total`（**只有累计，无直方图**） | **逐条的排队时长**（就是段前空隙） |
| 5 | `biz.pg.insert` | biz | PG | ✅ `db_query_duration_seconds{model="messages"}` | 与 fsync/索引维护的拆分 |
| 6 | `biz.idem_set` | biz | Redis | ✅ `redis_cmd_duration_seconds{cmd="set"}` | — |
| 7 | `biz.presence.x2` | biz | Redis | ✅ `redis_cmd_duration_seconds{cmd="pipeline"}`（**两条被聚合成一个 cmd 标签**） | 两次分别多长 |
| 8 | `biz.downlink.*` | biz | gRPC / Redis | ⚠️ `server_downlink_direct_total` / `fallback_total`（**只有计数**） | 单次发送耗时、失败原因 |
| 9 | `gw.ack` | gateway | CPU | ❌ 无 | 回帧排队（send buffer 满会逐出） |
| — | **段间空隙** | — | — | ❌ **完全没有** | **本方案最关键的一项**（§六的 −2.80 ms 全靠它） |
| — | **业务拒绝语义（429/403）** | — | — | ❌ 被折叠成 `upstream_error`（见 [10 清单](./10-剩余工作清单.md) P0） | 拒绝原因分布 |

### 3.3 两个"必须有"的字段

| 字段 | 为什么必须 |
|---|---|
| `client_msg_id` | 客户端用它收敛 pending；trace 用它关联"客户端看到的那一条"与"服务端的这一段"。**本期直接把它当 traceID 用**（诊断附录 §2.3），省了一次 ID 生成。 |
| `peer.service` / `net.peer.name` | 区分"这次慢是 Redis 还是 PG"；不打这个标签，span 名字一样时无法归因到具体后端。 |

---

## 四、第一号设计约束：PG acquire 没有 span

### 4.1 事实

**pgx 的 `TraceQueryStart` 在连接已经取得之后才触发。** 也就是说：

```
pool.Acquire()  ──────────────►  拿到连接
                                    │
                                    ├─ TraceQueryStart  ← 从这里才开始计时
                                    ├─ ... 发送 SQL / 等结果 ...
                                    └─ TraceQueryEnd
```

代码位置：`biz/internal/db/observability.go:31-38`（queryTracer 实现）、`biz/internal/db/db.go:181-190`。

而 go-redis 的 `ProcessHook` **包住了 `withConn`**，所以 Redis 的计时**含取连接**。两者口径不同（诊断附录 §5-2 把它列为"必须说明"的坑）。

### 4.2 因此：acquire 只能从"空隙"里推断

本期实际做法（`诊断方法附录-trace埋点.md` §2.3）：

> `PG acquire` 没有也不会有一个"段"——它正好落在 `evalsha → pg:messages` 的**空隙**里。把空隙单独统计，比硬造一个 acquire 字段更准。

实测这条空隙的形态（合并臂 24,478 条）：p50 **4.97 ms**、p90 11.40、p99 19.23、max 83.09；**双峰**（32.5% 落 0–1 ms，其余摊到 2–20 ms）——这正是 32 条连接池的排队形状，且与 `db_pool_acquire_wait` 均值 5.64 ms 互证。

### 4.3 三种补上 acquire 的做法（本方案要选一个）

| 做法 | 改动面 | 精度 | 代价 | 评价 |
|---|---|---|---|---|
| **A. 用"空隙"推断**（本期做法） | 0（不碰代码） | 中（会把段间 CPU 时间也算进去） | 0 | ✅ P1 采用：够用且零风险 |
| **B. 包一层 pool wrapper**：`Acquire()` 前后自己记 span | 小（一个包装类型） | **高**（真正分开 acquire 与 query） | 需替换所有 `db.PG()` 调用点的返回类型，或让 `PG()` 返回接口 | P2 采用：把 acquire 变成一等 span |
| **C. 给 pgxpool 加直方图指标**（`AcquireDuration` 分桶） | 小（`observability.go` 加一个 histogram） | 中（只有分布，没有单条） | 低 | **建议独立做**，与 trace 无关：现在只有累计均值，p50 只能"用均值代入"（诊断报告 §9-2 列为局限） |

> **本方案的硬约束**：任何"段时长之和 ≈ 端到端"的校验，都必须显式声明"`pg` 段不含 acquire、`redis` 段含取连接"。**混着加会得出 >100% 的覆盖率**（诊断报告 §4.1 专门写了"不重复计数"的处理）。

---

## 五、三种实现路线对比与推荐

### 5.1 对比表

| 维度 | **a) 环境变量开关的进程内 JSONL 埋点**（本期用的） | **b) OTel SDK + OTLP** | **c) 自研轻量 span**（context + 采样 + 异步落盘） |
|---|---|---|---|
| **改动面** | 极低（仓库外副本，产品代码零改动） | 中（引入 3–5 个依赖、初始化 SDK、包 4–6 个调用点） | 中高（自己实现 span 树、导出器、采样器、传播格式） |
| **单条开销** | 低（每消息 5–7 次 `time.Now()` + 一把互斥锁） | 中（SDK 有 attributes 分配、批处理） | 低（可做到与 a 同级） |
| **采样** | 无（全采） | ✅ 头部 + 尾部（collector 侧） | 需自己实现 |
| **标准 span 语义** | ❌（自定义 `{name,s,e}`） | ✅（`gen_ai.*` / `db.*` 等语义约定直接可用） | ❌ |
| **可接后端** | ❌（只能本地分析脚本） | ✅ Jaeger / Tempo / 任何 OTLP 后端 | ❌（要自己写 UI 或导出） |
| **生产可用性** | ❌ **只能诊断用**（写 `/tmp`、全量、无背压、进程内 JSON 序列化） | ✅ | ⚠️（取决于实现质量） |
| **跨进程传播** | ❌（本期只做 biz 内部） | ✅（W3C `traceparent` + gRPC metadata 拦截器） | 需自己实现 |
| **维护成本** | 高（每次都要复制仓库、手加打点） | 低（标准件） | **最高**（自己造轮子，且只有自己会维护） |
| **适合** | 一次性根因定位 | **产品能力** | 有特殊约束（不能引依赖 / 不能联网）时 |

### 5.2 推荐：**先上 b 的裁剪版**

> **OTel SDK + 头部采样 1% + 慢请求强制采样（尾部），不接全量。**

理由（逐条对应上表）：

1. **不要重复造 span 树与传播**：c 路线的"自己实现"包括 span 生命周期、context 传递、采样决策、导出队列、背压、协议编码——每一件都有已知的坑，而且**只有写它的人会维护**。
2. **不要一次上全量**：本期实测全量埋点把 p99 抬了 **+26%**（§六）；1% 采样下这个成本按比例降到可忽略，而"慢请求强制采样"能保住最需要看的那 1%。
3. **裁掉的东西要写清楚**（否则会变成"上了 OTel 但没用"）：
   - **不接 metrics exporter**（已有的 Prometheus 保留，避免两套口径打架）；
   - **不采全量 attributes**（只留 `client_msg_id`、`db.model`、`redis.cmd`、`peer.service`、`conversation_id_hash`）；
   - **不做日志关联**（P3 之后再说）。
4. **b 的短板可以用 a 补**：遇到必须"全量、逐条、离线深挖"的根因分析（例如本期 §六的队列守恒），仍然可以临时用 a 的 `/tmp` 副本跑一轮——**两者并存，不冲突**。

### 5.3 为什么不是"先上 c 再逐渐标准化"

| 顾虑 | 现实 |
|---|---|
| "引 OTel 会增加依赖/包体积" | 三个依赖（`otel/sdk`、`otlptracegrpc`、`otelgrpc`），且**关闭态零开销**（不初始化 provider 时 SDK 是空实现） |
| "OTel 太重，性能扛不住" | 全量才 +26%；1% 采样 + 批处理导出，成本在噪声内（§6.3 给估算方法） |
| "自研更可控" | 可控的是"代码"，不可控的是"语义与生态"——自研的 span 无法被任何现成后端直接消费 |

---

## 六、采样与开销控制

### 6.1 本期实测：全量埋点贵在哪

同二进制、同参数，只切 `DIAGTRACE_FILE`：

| 指标 | 关 | 开 | 变化 |
|---|---|---|---|
| 发送 / ack / 错误 | 24,700 / 24,700 / 0 | 同 | — |
| p50 | 25.0 | 24.0 | **0（噪声内）** |
| p95 | 34 | 34 | 0 |
| **p99** | 42 | 53 | **+26%** |
| p999 | 105 | 127 | +21% |
| 服务端 p50 | 23.7 | 22.0 | −1.7（噪声内） |

来源：`26-11-21-p50分解诊断/p50分解诊断报告.md` §11.5。

**形态解读（很重要）**：p50/p95 **不动**，只有尾部涨。原因：

| 成本项 | 为什么只打尾部 |
|---|---|
| 每消息一把互斥锁 | 无竞争时是纳秒级；**有竞争时会在少数消息上排队**，表现为长尾 |
| 5–7 次 `time.Now()` | 单次几十纳秒；累积在热点路径上会放大小概率的调度抖动 |
| 每 2 s 一次 JSON 序列化 | 周期性，落在哪个消息上不固定 → 偶发尖峰 |

> 结论：**"p50 不动"不能作为"埋点无开销"的证据**。必须看 p99/p999。

### 6.2 采样与开销的估算方法（可复制）

**（1）单条埋点成本的量级估算**

```
每消息事件数 ≈ 5–7（本期实测 leaf 段 5.02 / 7.03，按臂不同）
每事件成本 ≈ 一次 time.Now() ×2 + 一次 append ≈ 100–200 ns
序列化成本 ≈ 每 2 s 把 N 条记录序列化一次，均摊到每条
⇒ 单条成本 ≈ 1 µs 量级（不含锁竞争）
```

**（2）开销与采样率的关系（线性，但有前提）**

```
Δp99 ≈ 采样率 × 单条埋点对尾部的放大
```

前提：埋点成本是**常数**（不随消息内容变化）。若埋点里有"按消息大小分配缓冲"这类操作，则不再线性。

本期全量（采样率 100%）→ Δp99 = +26%（约 +11 ms）。按线性折算：

| 采样率 | 预期 Δp99 | 每秒 trace 数（990 msg/s） | 每天存储（按 ~1 KB/条） |
|---|---|---|---|
| 100% | +26% | 990 | ~85 GB |
| 10% | ~+2.6% | 99 | ~8.5 GB |
| **1%** | **~+0.26%**（噪声内） | **~10** | **~0.85 GB** |
| 0.1% | ~+0.03% | ~1 | ~85 MB |

> **必须承认的局限**：线性折算没有实测支撑（本期只测了 100% 与 0% 两点）。P1 上线时应补测 1% 与 10% 两档，把这张表变成实测表。

### 6.3 四条控制手段

| 手段 | 做什么 | 解决什么 | 代价 |
|---|---|---|---|
| **头部采样** | 入口按 `traceparent` 的 sampled 位决定；默认 **1%** | 绝大多数流量零成本 | 漏掉偶发慢请求 |
| **慢请求强制采样（尾部）** | 链路结束时看总时长：**> p99 阈值（如 60 ms）→ 无论头部是否采样，都强制保留** | 保住长尾 | 需要缓冲（见下） |
| **单条 trace 字节预算** | 限制 span 数（如 ≤32）与 attributes 数（如 ≤16），超出截断并打 `truncated=true` | 防止一条病态链路打爆存储 | 信息可能不全 |
| **异步批量导出 + 背压丢弃** | 导出队列（如 2048 条）满时**直接丢**，绝不阻塞业务线程 | 观测不能拖垮被观测系统 | 会丢 span（可计数 `trace_dropped_total`） |

**尾采样的实现位置**：OTel Collector 的 `tailsamplingprocessor`（中心化），或进程内"先缓存 span、链路结束再决定"（简单但每副本要内存）。**本项目建议 P3 时用 Collector**——因为 biz 是多副本，进程内尾采样只能看到本副本的那一半链路。

### 6.4 一条必须写进配置的规则

> **采样率变更会让历史对比失效。** 把采样率写进 trace 的 resource attributes（如 `deployment.sampling_rate=0.01`），并在看板上标注；否则"昨天 p99 的 trace 有 3,000 条、今天只有 30 条"会被误读成"流量掉了"。

---

## 七、链路上下文传播：跨两个进程怎么串起来

### 7.1 传播路径

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端
    participant G as gateway
    participant B as biz
    participant R as Redis
    participant P as PG

    C->>G: WS 帧 {type:"message.send", data:{clientMsgId}}
    Note over G: 生成 traceID<br/>（或沿用帧内 traceparent，若客户端带）
    G->>G: span: gw.recv
    G->>B: gRPC Stream 帧 + metadata<br/>traceparent: 00-<traceID>-<spanID>-01
    Note over B: 从 metadata 提取 traceID<br/>作为本进程的 parent
    B->>B: span: biz.alloc
    B->>R: EVALSHA（合并 Lua）
    R-->>B: {limited, deduped, seq}
    B->>P: INSERT ... RETURNING
    P-->>B: row
    B->>R: SET NX（幂等标记）
    B->>R: pipeline ×1（presence 定位）
    B->>B: span: biz.downlink.direct
    B-->>G: gRPC ack（同一流）
    G->>C: WS ack 帧
```

### 7.2 三个传播点（逐点给实现方式）

| # | 传播点 | 载体 | 实现 | 坑 |
|---|---|---|---|---|
| 1 | **客户端 → gateway** | WS 帧（可选） | 读取帧内 `traceparent` 字段（若存在），否则新建 traceID。**不要强制客户端实现**——移动端老版本不会带。 | WS 没有标准头，只能放 payload；放 head 需要改握手协议 |
| 2 | **gateway → biz** | gRPC metadata | `otelgrpc.NewClientHandler()` / `NewServerHandler()`，或手写 interceptor 注入 `traceparent` | 本项目已用 metadata 传 `x-gateway-token` / `x-replica-id`（`gateway/internal/upstream/grpc.go:45-47`、`biz/internal/realtime/edge.go:116-124`），**加一个 key 即可，不引入新机制** |
| 3 | **biz → 存储** | SQL 注释 / Redis 命令 | PG：`/*trace=<traceID>*/` 前缀 或 pgx tracer 关联；Redis：key 里**不要**加 traceID（会毁掉键的可复用性），只在本进程 span 里记 | SQL 注释会改变 query 文本 → **`pg_stat_statements` 会把它们算成不同语句**（归一化通常能吃掉注释，但要在验证时确认） |

### 7.3 下行是另一条链路，不能与上行相加

`server_downlink_direct_total` 计的是"写进下行流成功"，`gateway_downlink_total{result="delivered"}` 计的是"写进连接发送缓冲"。两者都不是"用户收到了"。**trace 在下行侧的 span 只能到"enqueue 成功"，不能声称"已送达"**（这是 [问题 04](./04-定向下行缺投递回执.md) 的架构缺口，trace 不能补）。

---

## 八、隐私与合规

### 8.1 硬规则：消息正文永不入 trace

| 字段 | 允许记 | 禁止记 | 理由 |
|---|---|---|---|
| `content` | **长度**（`content_bytes`） | 原文、前 N 字符、hash 原文 | 正文是用户隐私；trace 通常保留期更长、访问面更宽 |
| `conversation_id` | **哈希**（如 `sha256(conv)[:8]`，配盐） | 原文 | 会话 ID 可枚举（`single_<uid>_<uid>`），泄露即泄露社交关系 |
| `sender_id` / `user_id` | 明文（内部 ID，不含 PII）或哈希 | 手机号/邮箱等 | — |
| `client_msg_id` | 明文 | — | 客户端自带，无 PII，且是关联键 |
| `mentions` | **个数** | 被 @ 的 ID 列表 | 社交关系 |
| `file_info` | 类型 + 字节数 | URL（可能含签名） | URL 常带临时凭证 |

### 8.2 保留期与访问控制

| 项 | 建议 |
|---|---|
| 保留期 | 采样后的 trace **7 天**（足够排查"上周三为什么慢"）；诊断用的全量 JSONL **24 小时**且只在本机 |
| 访问控制 | trace 后端只对 SRE/后端开放；**不接入客服/运营系统**（否则等于给了读隐私的旁路） |
| 脱敏时机 | **在 SDK 的 attribute 层做**（写入前），不是在后端做——后端做意味着明文已经过网络 |
| 审计 | 谁查了哪条 trace 要留日志（traceID 本身不敏感，但关联的会话哈希是） |

### 8.3 与合规的关系

本项目的正文是用户数据，且会话 ID 可枚举（见 [问题 08](./08-读接口缺成员授权.md)）。把"正文长度 + 会话哈希"放进 trace 是**可接受的观测**；把正文放进去等于**新建一条无授权的读取路径**。

---

## 九、落地三期与验收标准

### 9.1 P1：biz 内部 4 段 + 关闭态零开销

| 项 | 内容 |
|---|---|
| 范围 | `biz.alloc`（合并 Lua）、`biz.pg.<model>`（按 model 分开）、`biz.idem_set`、`biz.presence`（两条分开） |
| 不做 | gateway 侧、跨进程传播、后端导出 |
| 输出 | 本地 JSONL（`TRACE_FILE` 环境变量；**未设置时所有打点函数立即 `return`，连 `time.Now()` 都不调**） |
| 关闭态零开销的证据 | 同二进制切开关，p50/p95/p99 三项差异均在 A/A 底噪内（本期已做到 p50 0、p95 0） |
| **验收标准** | ① 关闭态：p50/p95/p99 与"完全不含 trace 代码"的构建无差异（< A/A 底噪 5% / 2.3%）；② 开启态：`Σ段时长 ÷ 端到端墙钟` 落在 **70%–85%**（本期实测 77.0%）；③ 相邻段逆序率 < 1%（本期 0.1%） |

**为什么先做 P1**：它已经把"段间空隙"暴露出来了——本期最有价值的发现（−3.71 + 2.80 = −0.91）**只靠 P1 的范围就能得到**。P2/P3 是"更好用"，不是"才能用"。

### 9.2 P2：打通 gateway → biz 的 traceID

| 项 | 内容 |
|---|---|
| 范围 | gateway 生成/透传 `traceparent`；biz 从 gRPC metadata 提取；`gw.recv` / `gw.uplink` / `gw.ack` 三个 span |
| 关键改动 | `gateway/internal/upstream/grpc.go` 的 metadata 注入处加一个 key（已有 `x-replica-id`/`x-gateway-token` 机制可复用）；biz `edge.go:116-124` 的 metadata 解析处提取 |
| **验收标准** | ① 同一条消息在两侧的 trace 能拼成一棵树（父子关系正确率 100%）；② `gw.uplink − biz 总时长` 的差值 p50 ≈ 2–3 ms（本期 metrics 口径的实测差值，见读写池报告 §9）；③ 关闭态仍然零开销（同 P1-①） |

**P2 的真正价值**：能把"客户端看到的 24 ms"与"服务端内部的 22 ms"之间的 2 ms 定位到"gRPC 传输"还是"gateway 调度"——现在只能靠两个不同口径的指标相减。

### 9.3 P3：接 OTLP 后端 + 慢请求尾采样

| 项 | 内容 |
|---|---|
| 范围 | OTel SDK 初始化（1% 头部采样）；OTLP → Collector；Collector 侧 `tailsamplingprocessor`（>60 ms 强制保留）；看板（按 `db.model` / `redis.cmd` / `peer.service` 聚合） |
| **验收标准** | ① 1% 采样下 p99 开销 < 1%（**必须实测**，见 §6.2 的局限）；② 慢请求（>60 ms）的 trace 捕获率 ≥ 95%（按 metrics 的 p99 计数对照）；③ 导出队列满时业务 p99 无变化（背压丢弃生效，`trace_dropped_total` 有值）；④ 存储增长 < 1 GB/天（按 1% 采样） |

### 9.4 三期的时间与依赖

```mermaid
flowchart LR
    P1["P1 biz 内 4 段<br/>（1–2 人日）"] --> P2["P2 跨进程 traceID<br/>（1–2 人日）"]
    P2 --> P3["P3 OTLP + 尾采样<br/>（3–5 人日，含 Collector 部署）"]

    P1 -.依赖.-> D1["无（不引依赖）"]
    P2 -.依赖.-> D2["P1 的 span 命名与字段定型"]
    P3 -.依赖.-> D3["P2 的 traceID 传播<br/>+ 一个 Collector 部署位"]
```

> 人日为**预估**，非实测；P1 的 1–2 天含"关闭态零开销"的验证轮次。

---

## 十、坑与本期实测

### 10.1 未完成记录 → 墙钟为负（本期实测均值 **−157 ms**）

**现象**：`Begin` 时把记录放进全局 `pending`，2 s ticker 把"已完成"的记录落盘。若过滤条件写错（只判 `E != 0` 而没判 `E > S`），未完成记录会被写入，统计时 `E − S` 为**负数**。

**本期实测**：均值 **−157 ms**（整个统计被污染，一度以为采集脚本写错了）。

**正确做法**：

```go
// 落盘前必须过滤
if rec.E <= rec.S { continue }   // 未完成 或 时钟回跳
```

**更稳的做法**：不要用墙钟，用**相对进程启动的单调时钟**（本期 `Event{S,E float64}` 就是相对毫秒），从根上避免 NTP 回跳。

### 10.2 重启 → counter 归零

换臂必然重启进程，`server_*` / `db_*` 累计值随进程归零。`rate()` / `increase()` 在重置点会给出**尖峰甚至负值**。

**规则**：短窗口（<60 s）一律用**累计计数器的差值**（两次 instant query 相减，或跑完 `curl /metrics` 读差值）；`increase()` 只用于趋势。

**本期踩坑**：`increase([14s])` 把真值 3.000 报成 **2.457（偏低 18%）**，差点误判"合并脚本没生效"（`压测分析SOPV3.md` §7.2、`合并Lua优化压测报告.md` §2.3）。

### 10.3 pipeline 的子命令：客户端 1 次、服务端 N 次

一次 `redis.Pipeline()` 里有 2 条命令：

| 口径 | 计到几次 |
|---|---|
| 客户端 hook（`redis_cmd_duration_seconds{cmd="pipeline"}`） | **1 次往返、1 个 cmd 标签** |
| 服务端 `INFO commandstats` / `total_commands_processed` | **2 次命令** |

**后果**：用指标 count 当"服务端负载"会**低估**（本期 1000 msg/s × ~10 命令/条 = 10,151 ops/s，而客户端指标只看到 ~5 次/条）。

**规则**：报"往返数"用客户端口径；报"服务端负载"用服务端口径（pod 侧 `total_commands_processed` 差值）。两者不要混。

### 10.4 trace 副本 ≠ 生产二进制

本期所有 trace 都在 `/tmp/biz-diag2` 的副本里，加了：
- `internal/diagtrace` 包（每消息一把互斥锁）；
- 4 处打点；
- 每 2 s 一次 JSON 序列化。

所以：

| 能比 | 不能比 |
|---|---|
| **同一个副本内** 两臂的差值（−3.71 / +2.80 / −0.91） | 绝对毫秒与生产二进制直接比 |
| 段与段的比例（PG 47.4%） | "生产环境 p50 就是 23.38 ms" |

诊断报告 §11.6-3 已明确：**"两臂同副本，差值可用，绝对值不可与生产二进制直接比。"**

### 10.5 采样率变化 → 历史对比失效

见 §6.4：把采样率写进 resource attributes，并在看板标注。

### 10.6 还有两个容易忽略的

| 坑 | 现象 | 对策 |
|---|---|---|
| `pg:` 与 `redis:` 口径不同 | 前者不含 acquire、后者含；相加会 >100% | span 命名上体现（`biz.pg.insert` vs `biz.redis.alloc`），并在文档里写死 |
| 段间空隙被当成"CPU 时间" | 空隙里既有 acquire 排队，也有"goroutine 被调度走" | 本期证据：除 `evalsha→pg` 外其余 5 处 gap 全部 **0.00 ms**，说明没有被调度走（诊断附录 §3.1） |

---

## 十一、关联

| 文档 | 关系 |
|---|---|
| [13 VM 环境下优化无法量化的原理](../技术分析/13-VM环境下优化无法量化的原理.md) | 本文的数据"为什么解读成那样"（地板、队列守恒） |
| [10 剩余工作清单](./10-剩余工作清单.md) | 本方案的 P1/P2 与清单里的 P0（429）有重叠：都要动 `ack` 语义 |
| [诊断方法附录-trace埋点](../../../../监测设施/测试报告/26-11-21-p50分解诊断/诊断方法附录-trace埋点.md) | **可复用的实施步骤**（埋点包、4 处位置、判读规则、5 个坑） |
| [p50 分解诊断报告](../../../../监测设施/测试报告/26-11-21-p50分解诊断/p50分解诊断报告.md) | P1 范围内的全部实测（§11 是本文的主要数据源） |
| [00 吞吐上限分析 §4.6](../00-消息吞吐上限分析与提升技术方案.md) | "瓶颈段口径"的公式；trace 是验证它的唯一手段 |

---

## 后续优化

后续优化:把 P1 的 4 段做成**编译期可选**而不是运行时环境变量 —— 环境变量的判断本身在热点路径上（一次 `os.Getenv` 缓存后是读全局变量，但仍有一次分支）；用 build tag（`-tags diagtrace`）可以做到**生产二进制里根本没有这段代码**，比"关闭态零开销"更强。

后续优化:补测 1% 与 10% 两档采样开销 —— 现在 §6.2 的线性折算是**推算**，只有 0% 与 100% 两个实测点。P3 上线前必须有 1% 的实测 p99 差值，否则"1% 采样开销可忽略"是未验证断言。

后续优化:给 `db_pool_acquire_wait` 补直方图 —— 现在只有累计 `AcquireDuration`（`biz/internal/db/observability.go`），导致 acquire 的 p50 只能"用均值代入"（`p50分解诊断报告.md` §9-2 已认领）。这是与 trace 独立的、成本更低的改进。

后续优化:trace 与 metrics 的**交叉校验做成例行检查** —— 每期压测后自动比对 `Σ(span 时长)/条` 与 `server_message_duration_seconds_mean`，若偏差 >5% 说明有段漏打点（诊断附录 §3.1 的"若 >40% 说明有段没打点"是这个思路的粗版）。
