# 监测设施 · 压测分析 SOP V4（全 Go + 全链路 Trace）

> **用法**：新一期压测先完整读本文档，再按 §6 执行；V4 是当前**唯一执行版**。
> 承接 V1（Node/Go 对比）→ V2（全 Go 单边）→ V3（事实修正、统计口径、S8 容量）→ **V4（把 OTel Trace / Tempo / Loki / exemplar 纳入压测与报告）**。
> V3 保留为历史基线，不删除；V4 对 trace 采样/开销给出方法护栏，但**主分析是业务链路归因**，trace 自身指标只做数据质量。
>
> **V4.0（2026-12-11）**：接入 OTel Trace / Tempo / Loki / exemplar，用 trace 做业务链路分段归因。
> **V4.1（2026-12-11，重要修正）**：**Trace 是诊断工具，不是被测对象**。报告的主结论必须是“业务链路哪一段慢、为什么慢、哪个场景先饱和”，而不是“trace 数量、span 数量、trace 完整率”。完整率/错误率只作为数据质量门禁；不达标时先修观测数据，不能用它代替业务结论。
> **V4.2（2026-12-28，实战增补）**：补充**音视频（1v1 P2P/TURN + 群会议 LiveKit SFU）与群扇出/@提及/多设备**场景；新增**生产 10Mbps 出网带宽拐点**、**trace-on 开销可超 A/A 底噪**、**outbox→agent 事件推送 ≤50 events/s 积压**实测约束；要求每轮同时核对**指标缺口**（LiveKit/Coturn metrics、会议/通话时延、WS 群发 broadcast_recipients、outbox 积压）并在报告披露。详见文末「V4.2 实战增补」。
> **V4.3（2026-12-28，分级加压强制修正）**：**单点测试不再算“压测”**；每个容量场景必须做分级阶梯（≥4 档，含 Knee 后至少 1 档 Cliff）并给出 Knee/Cliff/第一瓶颈；未找到拐点必须显式标注“压力不足/受测试端限制，不宣称容量上限”。服务器压测统一归档 `docs/监测设施/服务器压测/`，准入与目录规范见 `服务器压测/README.md`；26-12-28 新增群扇出（Knee 4→6 msg/s、Cliff 8 msg/s）与会议控制面（Knee 6→12 房、Cliff 48–60 房）分级拐点，通话控制面/LiveKit 媒体未到服务器拐点需如实标注。详见文末「V4.3」。

## 修订记录（V4 相对 V3）

| 类别 | 变更 | 原因 |
|---|---|---|
| **新增** | Trace 全链路进入压测：`gateway.message.send → forward → biz.uplink → persist/db/redis/fanout → downlink → ack` | 只测 metrics 无法定位“慢在哪一段” |
| **新增** | **两条轨道**：容量轨道 trace-off（或低采样），trace 轨道 full sampling | 100% trace 有 CPU/内存/磁盘开销，不能和容量数字混在一起 |
| **方法护栏** | Trace 开销 A/B：同场景 trace-off vs trace-full；必须用同机同参数 | 只用于确认容量数字未被 trace 开销污染，不是本期主分析 |
| **新增** | Trace 业务分段分析：用 span 的 **self time（扣掉子 span）** 计算各业务段对根延迟的贡献；对比 fast/slow trace 找尾部瓶颈 | 引入 trace 的目的就是回答“慢在哪一段”，不是统计 trace 本身 |
| **数据质量门禁** | Trace 完整性校验：核心 span 缺失率、错误 span、日志 `trace_id` 关联 | 只用于判断分析样本是否可信，不作为报告主结论 |
| **新增** | Collector/Tempo/Loki/磁盘/队列检查；tail sampling 的 10s decision_wait | 观测栈自身会丢数据或拖慢压测 |
| **修正** | 客户端 `traceparent` flags=01 会强制 head sample；**不能只把 `OTEL_TRACE_SAMPLE_RATIO` 调低来省 trace 开销** | 父采样优先于 ratio；容量测试应显式关 SDK 或改客户端 flags |
| **修正** | 生产/开发 trace 采样分别定义：容量 0/低采样；trace 验证 full；生产 head 100% + tail 5–10% | 避免把 dev full sampling 当成生产配置 |

---

## 一、角色与红线（逐条执行）

你是性能测试工程师，对 `our-chat` 全 Go 实时消息链路做压测。硬性要求：

1. **不改产品代码**。允许改 `perf/`、`docs/监测设施/`、`docker/monitoring/`；biz/gateway/web 的 trace 埋点已固定，本期只验证，不在压测中途改埋点。
2. **口径必须声明**：本轮是“容量测试”还是“trace 验证”；trace 是 off、head 采样还是 full。报告每个数字旁必须能看出属于哪条轨道。
3. **容量与 trace 分开跑**。100% trace 的 p99 不能直接当作容量上限；trace 开销必须通过 A/B 得出。
3.1 **报告主结论必须是业务链路/性能**：例如“p99 从 40ms 涨到 180ms，主要增量在 `db.pool.acquire`，不是 `db.query`”。trace 数量、span 数量、完整率只能放在“数据质量”小节，不能当主结论。
4. **trace 完整性必须从 Tempo 验证**，不能只看 gateway 日志“有 trace_id”。至少检查核心 span 是否齐全、是否有 error span、是否能从 trace_id 查到日志。
5. **同机、同参数、同 payload、同客户端语义**。压测端必须保留 ack 匹配、5s 超时同键重发×3、25s 心跳、断线重连。
6. **A/A 底噪**：正式比较前同场景复跑两次；小于底噪的差异不构成结论。
7. **证据可追溯**：每个结论锚定 `data/*.json`、Prometheus 查询值、Tempo trace ID 或源码 `file:line`；禁止脑补。
8. **观测栈不能污染结论**：Collector/Tempo/Loki 的 CPU、内存、磁盘、队列与业务进程同机竞争；必须记录并说明。
9. **报告深色模式**：沿用 V3 的 `color-scheme`/`prefers-color-scheme`/SVG 颜色要求；Grafana 必须是真实页面截图，不能拿 Prometheus 快照代替。
10. **分级加压铁律（V4.3 新增）**：任何标为“压测/容量”的结论必须来自分级阶梯并给出 Knee/Cliff；单点功能/连通性只叫“验证”，不得写“压测通过/达标/容量上限”。每场景至少 4 档、Knee 后至少再压 1 档（安全允许）或达到安全边界后如实写“未找到拐点”；禁止用“资源不高/全部通过”替代拐点分析。长测 >60s 必须发应用层 heartbeat 续 presence；通话测试测前清合成用户 24h 设备集；1s cgroup+eth 采样；报告第一屏必放分级总表（细则见 `服务器压测/README.md` 与 `监测指标/测试场景与检查点规范.md §1.1`）。

---

## 二、拓扑：业务链路 + Trace 链路

```mermaid
flowchart LR
    H["harness / web<br/>traceparent flags=01"] -->|WS| GW["gateway :8090<br/>ws.connection<br/>gateway.message.send"]
    GW -->|gRPC UplinkFrame.traceparent| B["biz :3007/:3008<br/>biz.uplink"]
    B --> R[("Redis<br/>限流/幂等/发号/presence")]
    B --> PG[("PostgreSQL<br/>messages 分区")]
    B -->|DownlinkFrame.traceparent| GW
    GW -->|WS| H

    GW -. OTLP :4318 .-> C["OTel Collector<br/>tail_sampling"]
    B -. OTLP :4318 .-> C
    C -->|OTLP| T["Tempo :3200<br/>trace 存储"]
    B -. JSON 日志 .-> L["Loki :3100<br/>日志存储"]
    GW -. JSON 日志 .-> L
    P["Prometheus :9090<br/>metrics + exemplar"] -. exemplar trace_id .-> T
    G["Grafana :3001<br/>overview/tracing/logs/slo"] --> P
    G --> T
    G --> L
```

要点：

- Trace 从 **gateway** 开始；harness/web 只注入 `traceparent`，没有客户端 span。报告必须声明这个边界。
- `gateway.message.send` 是消息根 span；`gateway.message.forward` 是网关→biz 的传输段；`biz.uplink` 是 biz 入口；`gateway.downlink` 是下行路由；`gateway.downlink.write` 才是 socket 写。
- 日志通过 `logx` handler 自动注入 `trace_id/span_id`；TRACE 与 LOG 的关联不依赖 Loki label（`trace_id` 仍是 JSON 正文）。
- Prometheus exemplar 把指标尖峰关联到 `trace_id`；它不是 trace 存储，不能替代 Tempo。

### 2.1 当前 span 清单（源码事实）

| 段 | span | 说明 |
|---|---|---|
| 连接生命周期 | `ws.connection` | 与握手 HTTP span 用 link 关联；不是每条消息的 parent |
| 网关收帧 | `gateway.message.send` | 消息 trace 根；含整段网关处理 |
| 网关→biz | `gateway.message.forward` | gRPC/HTTP 上行传输 |
| biz 入口 | `biz.uplink` | 业务处理入口 |
| 成员 | `biz.members` | 会话成员查询 |
| 落库 | `biz.persist_message` | PG 持久化 |
| 连接池 | `db.pool.acquire` | 写池排队 |
| SQL | `db.query` | pgx 查询（BEGIN/COMMIT 只保留 span，不再计入查询直方图） |
| 发号/幂等 | `biz.alloc_seq`、`biz.idempotency.check/mark` | Redis Lua / 幂等 |
| Redis | `redis.*` | 每条 Redis 命令 |
| 扇出 | `biz.fanout`、`biz.downlink.fanout` | 群聊/多用户下行 |
| 下行发送 | `biz.downlink.publish`、`biz.downlink.send` | presence 直发/回退 |
| 网关下行 | `gateway.downlink` | 路由到目标连接 |
| socket 写 | `gateway.downlink.write` | 真正 `WriteMessage` |
| ack | `gateway.message.ack` | 把 biz ack 回投客户端 |

---

## 三、客户端协议（压测端必须一致）

1. 上行信封 `{type:'message.send', traceparent, data:{clientMsgId, conversationId, content, type:'text'}}`。
2. `traceparent` 使用 W3C 格式：`00-<32hex traceId>-<16hex spanId>-01`；**当前 harness 固定 flags=01**。
3. ack 按 `clientMsgId` 匹配；5s 超时同键重发，最多 3 次；错误帧带 `clientMsgId` 才能收敛 pending。
4. 25s 心跳续约 presence；断线指数退避重连；重连后继续发消息。
5. 重试复用同一 `traceparent`，因此同一消息的重试 span 可能在同一 trace 下出现多次；这是预期，不是重复落库（服务端幂等兜底）。

> **采样陷阱**：客户端 flags=01 是“父已采样”，gateway 的 `ParentBased` 会强制采样该消息，即使 `OTEL_TRACE_SAMPLE_RATIO` 很低。要跑 trace-off 容量，必须 `OTEL_SDK_DISABLED=true`（或改客户端 flags），不能只把 ratio 设 0。

---

## 四、指标与 Trace 信号

### 4.1 业务 metrics（沿用 V3）

| 面 | 指标 | 用途 |
|---|---|---|
| 连接 | `gateway_connections`、`gateway_handshakes_total`、`gateway_evicted_total` | 连接水位/握手/背压 |
| 上行 | `gateway_uplink_total{result}`、`gateway_uplink_duration_seconds` | 上行成败；该直方图是“收帧→ack”，含 biz |
| 消息 | `server_message_in_total`、`server_message_out_total{result}`、`server_message_duration_seconds` | biz 收发与处理 |
| 下行 | `server_downlink_direct_total`、`server_downlink_fallback_total`、`gateway_downlink_total`、`gateway_downlink_duration_seconds` | direct/fallback；downlink 只到入队 |
| DB | `db_query_duration_seconds{model,operation}`、`db_pool_acquire_*` | 按表分线 + 池等待 |
| Redis | `redis_cmd_duration_seconds`、`redis_errors_total` | 命令级延迟/错误 |
| 运行时 | `go_goroutines`、`go_gc_duration_seconds`、RSS/CPU（`ps`） | 并发/内存/CPU |

### 4.2 Trace 作为业务链路诊断证据

| 证据 | 来源 | 业务用途 |
|---|---|---|
| trace 数量 | Tempo `/api/search` | 仅确认样本量足够做统计，不是业务结论 |
| 核心 span 完整率 | `perf/trace-load-analyze.py` | 数据质量门禁；低于 99% 先修观测/采样，不进入归因 |
| span 错误率 | Tempo span `status=ERROR` | 与客户端错误、业务错误对齐；定位失败段 |
| 阶段耗时 / self time | 同一批 trace 的 span duration | **主分析**：算各业务段对根延迟的贡献、fast vs slow trace 差异 |
| 日志关联 | Loki `trace_id` | 给慢段补上下文（错误、参数、重试） |
| 日志关联 | Loki `trace_id` | 抽样 10 条 trace，至少能关联到一条关键日志 |
| Collector 健康 | `otelcol_receiver_accepted_spans`、`otelcol_exporter_sent_spans`、`otelcol_exporter_send_failed_spans`、`otelcol_processor_dropped_spans` | 失败/丢弃为 0；非 0 必须解释 |
| Tempo/Loki | `up{job=...}`、`/ready` | 全 up；Tempo/Loki 不因压测写保护 |

### 4.3 Trace 采样档位（V4 强制）

| 档位 | App | Collector tail | 使用场景 |
|---|---|---|---|
| **trace-off** | `OTEL_SDK_DISABLED=true` | 不产生 | 容量基线、S8 极限；不制造 span 开销 |
| **capacity (optional)** | `OTEL_SDK_DISABLED=false`，客户端采样 flags 按比例（需改 harness） | 5–10% | 只在“要带少量 trace 的容量轮”使用；当前 harness 未实现客户端比例采样 |
| **trace-full** | `OTEL_SDK_DISABLED=false`、`OTEL_TRACE_SAMPLE_RATIO=1.0` | dev 100%；prod 5–10% | trace 完整性、阶段分解、开销 A/B 的 on 臂 |
| **prod target** | head 100% | tail 5–10% + 错误/慢全采 | 生产目标；不要用 dev 100% tail 直接当生产 |

> V4 的容量结论默认来自 **trace-off**；trace-full 的数字单独列，不能混入容量表。

---

## 五、核心链路覆盖矩阵（V4 版）

| # | 链路 | 场景 | Trace 证据 | 状态 |
|---|---|---|---|---|
| T1 | 连接建立/鉴权/生命周期 | S0–S7 | `ws.connection` + `gateway_handshakes_total` | ✅ |
| T2 | 上行到 ack | S1–S5 | `gateway.message.send`、`forward`、`biz.uplink`、`ack` | ✅ |
| T3 | 落库 + DB 池 | S3/S5 | `persist_message`、`db.pool.acquire`、`db.query` | ✅ |
| T4 | 发号/幂等 | 全部 | `biz.alloc_seq`、`biz.idempotency.*` | ✅ |
| T5 | 定向下行 + fallback | S1/S3/D4 | `biz.downlink.send`、`gateway.downlink`、`downlink.write` | ✅ |
| T6 | 群扇出 | fanout 专项 | `biz.fanout`、`biz.downlink.fanout` | ⚠️ 需专门场景 |
| T7 | 日志关联 | 抽样 | Loki `trace_id` | ✅（连接/失败日志） |
| T8 | exemplar | 指标尖峰 | Prometheus exemplar → Tempo | ⚠️ 需在 Grafana 点 exemplar 验证 |
| T9 | 错误/重试/断连 | D2/D5/D6 | error span、`gateway.message.ack`、日志 | ✅/⚠️ |
| T10 | 客户端 span | — | 无（客户端不导出 span） | ❌ 明确边界 |
| T11 | 群聊扇出 + 多设备 | — | 需专门脚本 | ❌ 未覆盖时认领 |

---

## 六、标准流程（runbook）

### 阶段 0：环境与观测栈预检（必做）

```bash
# 环境指纹
git rev-parse --short HEAD
colima status
docker run --rm alpine df -h /          # 余量 <20% 不测；Loki 磁盘 >90% 会自我保护
docker ps --format '{{.Names}}\t{{.Status}}' | grep our-chat

# 业务/观测健康
for u in localhost:8090/healthz localhost:3007/health \
         localhost:9090/-/healthy localhost:3001/api/health \
         localhost:3200/ready localhost:3100/ready; do
  printf '%s ' "$u"; curl -s -o /dev/null -w '%{http_code}\n' "http://$u"
done

# 关键 targets：biz/gateway + tempo/loki/otel-collector/alertmanager 全 up
curl -s localhost:9090/api/v1/targets | python3 -m json.tool | grep -E '"job"|"health"'

# 记录基线
docker exec our-chat-postgres psql -U postgres -d our_chat -tAc "select count(*) from messages;"
docker exec our-chat-redis redis-cli dbsize
```

记录到 `环境说明.md`：commit、CPU/内存、colima 磁盘、PG 行数、Redis dbsize、采样档位、观测栈版本、是否双副本。

**选档**：

- 容量轨道：重启 biz/gateway 时设 `OTEL_SDK_DISABLED=true`；确认 `/metrics` 不再新增 span（无法直接从业务 metrics 看，但可确认进程 env 与 Tempo 无新 trace）。
- trace 轨道：`OTEL_SDK_DISABLED=false`、`OTEL_TRACE_SAMPLE_RATIO=1.0`；Collector dev tail 100%；重启后等 10s。

### 阶段 1：冒烟 + trace 可用性（数据质量门禁）

```bash
# 1) 业务冒烟
node perf/gw-probe.mjs

# 2) 取最近 trace（Tempo ready 后等 10s，tail decision_wait）
curl -s --get localhost:3200/api/search \
  --data-urlencode 'q={ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }' \
  --data-urlencode 'limit=1'

# 3) 分析单条 trace：核心 span 齐全、0 error
python3 perf/trace-load-analyze.py \
  --start "$(( $(date +%s) - 120 ))" --end "$(( $(date +%s) + 1 ))" \
  --limit 20 --out /tmp/trace-smoke.json

# 4) 日志关联（取上一步 sample_trace_ids 之一）
#    Loki: {service_name=~"our-chat-.*"} | json | trace_id="<id>"

# 5) 小参数零错误
CONNS=20 RATE=5 DURATION=10 RAMP=20 node perf/harness-gw.mjs
```

通过标准：probe 收到 ack+下行；trace 核心 span 完整率 100%（冒烟样本）；0 个 error span；小参数 0 错误。这里只证明“trace 样本可用于业务分析”，不产出业务结论。

### 阶段 2：A/A 底噪 + trace 开销护栏

**A/A（trace-off）**

```bash
cd perf
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_off_r1 100 10 20 25
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_off_r2 100 10 20 25
```

比较两次 p50/p99；差异 <10% 才可把 >10% 的差异当结论。

**trace-full A/B（同 S1）**

重启业务到 trace-full，等 10s，再跑：

```bash
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_on_r1 100 10 20 25
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_on_r2 100 10 20 25
```

报告必须给出：

| 指标 | trace-off 中位 | trace-full 中位 | 变化 % | 是否超过 A/A 底噪 |
|---|---|---|---|---|
| RTT p50 / p99 | | | | |
| gateway CPU Δ | | | | |
| biz CPU Δ / RSS | | | | |
| Collector CPU / 丢弃 span | | | | |

> 这一节只回答“trace-full 的容量数字是否被 trace 开销污染”。**若开销超过底噪，trace-full 的 RTT 不能进入容量结论；真正的业务分析仍用 trace 分段归因。**

### 阶段 3：容量轨道（trace-off，沿用 V3）

按 V3 的 S0–S5、tp_r10..r30、S6/S7/扇出/HTTP 执行；本轮如只做 trace 专项，可缩减为 **S1/S3/S5 + 冒烟**，但报告必须明确“未跑全 11 场景”。

**容量轨道禁止 trace-full**；S8 极限必须 trace-off，否则测到的是 trace 开销与 Tempo 磁盘，而不是业务容量。

### 阶段 4：业务链路 trace 诊断（trace-full）

建议至少：

| 场景 | 参数 | 目的 | 数据 |
|---|---|---|---|
| S1 trace | 100×10×20 | 基准：各业务段 self time 占比 | `s1_trace_on_r1` |
| S3 trace | 150×20×15 | 高吞吐：哪一段先随速率变长 | `s3_trace_on_r1` |
| S5 trace | 100×5×120 | 长稳态：心跳/池等待是否累积 | `s5_trace_on_r1` |
| （可选）扇出 | 100×20 | `biz.fanout`/`downlink.fanout` 成本 | `fanout_trace` |

每个场景结束后等 **≥15s**（Collector `decision_wait=10s`）再跑：

```bash
python3 perf/trace-load-analyze.py \
  --start <startedAt/1000> --end <endedAt/1000> \
  --limit 1000 --slices 10 \
  --out docs/监测设施/测试报告/26-12-11-trace压测/data/<key>_trace_sample.json
```

> 不要只取 Tempo 搜索返回的最后 300 条：那会偏向窗口尾部；用 `--slices 10` 覆盖整个时间段，并只对完整 trace 做阶段统计。S3 实测 300 条最新样本 100% 完整，1000 条分段样本只有 79.7% 完整（缺 biz span），说明 300 条会高估数据质量。

检查：

- `trace_complete_rate`：≥99%（数据质量门禁）；缺失项只说明样本是否可信；
- `trace_error_rate`：正常 0；D2/D5 失败演练允许有，但必须与业务错误时间窗对齐；
- **业务结论**：看 `stage_self_ms` 与 `share_of_root`，回答“根延迟里哪段占比最大、slow trace 比 fast trace 多在哪一段”；
- **交叉验证**：`db.pool.acquire` 高而 `db.query` 不高 → 池排队；`biz.persist_message` 高且 `db.query` 高 → DB 执行/锁；`gateway.downlink.write` 高 → 慢客户端；
- Collector `send_failed/dropped` 为 0；Tempo/Loki 不 503。

### 阶段 5：降级/分布式演练（trace-aware）

沿用 V3 D1–D7；每项至少保留一条相关 trace 或 trace_id：

- D2 biz kill：失败窗口的 trace 是否有 `gateway.message.forward` 错误/缺失；
- D5 Redis stop：`biz.alloc_seq` 是否走 DB 降级，`biz.downlink` 是否缺失；
- D6 gateway 重启：`ws.connection` 结束、客户端重连 trace；
- D7 慢消费者：`gateway.downlink.write` 错误/`gateway_evicted_total`。

### 阶段 6：正确性校验（性能之外）

至少执行 V3 的 seq 唯一、ack/落库一致、幂等、下行覆盖；trace 轨道追加：

1. 抽样 trace 的 `clientMsgId` 与数据库行一致；
2. trace 的 `gateway.message.ack` 存在且 ack 状态成功；
3. 失败 trace 与客户端错误分类对齐（不能只统计服务端 error span）。

### 阶段 7：归档与报告

固定目录：

```text
docs/监测设施/测试报告/<日期>-trace压测/
├── 环境说明.md
├── data/
│   ├── s1_off_r1_gateway.json ...       # A/A / 容量原始轮
│   ├── s1_on_r1_gateway.json ...
│   ├── s1_trace_sample.json             # trace 分析输出
│   └── trace_index.csv                  # traceID / 场景 / 完整率 / 关键阶段
├── shots/
│   ├── S1_trace_...png
│   ├── S3_trace_...png
│   ├── talqora-tracing_...png
│   └── grafana_index.md
├── 性能对比报告.html
└── Trace压测分析报告.md
```

报告必须包含**业务链路 trace 归因专章**：根延迟 top 段、slow vs fast、排队 vs 执行、跨场景趋势、日志上下文；采样档位/trace 数量/完整率/开销放“数据质量与护栏”附录。

---

## 七、已知坑（V4 新增 + V3 必背）

### 7.1 Trace 专属

1. **客户端 flags=01 会强制 head sample**。`OTEL_TRACE_SAMPLE_RATIO=0.05` 不会把上行消息降到 5%；要关 trace 用 `OTEL_SDK_DISABLED=true`，或让客户端按比例生成 flags。
2. **Collector tail_sampling 有 10s `decision_wait`**。压测刚结束查 Tempo 可能 404，不是丢 trace；等 15s 再查。
3. **Tempo/Loki 磁盘 >90% 会自我保护**。Loki 会出现 `Ingester is shutting down`；先 `colima ssh -- df -h` / `docker system df`，清理后再测，不要把它当业务错误。
4. **full trace 不是“免费”**。每消息 20+ span，Collector CPU/内存、Tempo 磁盘、exporter 队列都会上升；容量结论必须用 trace-off。
5. **trace_id 不做 Prometheus/Loki label**。高基数会导致 index 爆炸；Loki 用 `| json` 过滤，Prometheus 用 exemplar。
6. **客户端没有 span**。trace 从 gateway 开始；不要报告“客户端端到端 trace”。
7. **downlink 有两条路径**：gRPC 直发 `downlink.channel=grpc`，Redis 回退 `pubsub`；只看一条会误判。
8. **`gateway.downlink.write` 是异步写**，parent 是 `gateway.downlink`/`gateway.message.ack`，不是 biz；不要把入队当 socket 写。
9. **日志文件路径**：dev 应用 stdout → `logs/`，容器内 Collector 读 `/var/log/ourchat`；生产用共享 `docker/logs`。路径错时 trace 有、日志没有。
10. **invalid traceparent 会回退 root**，不会 panic；不要把无效 header 当业务失败。

### 7.2 V3 必背（不重复展开）

- colima 崩溃恢复、shell env 残留、迁移 embed、gRPC 流 10s 窗口、keepalive；
- 单会话 500/s 限流；bcrypt 登录慢；`GATEWAY_MAX_CONNS`；macOS 临时端口；
- 短窗口不要用 `increase()` 做精确计数，用累计计数器差值；
- counter 重启归零；S6/S7 不要再用 `nodejs_eventloop_lag`。

---

## 八、实验设计原则

1. **单变量**：trace off/on 只改采样；容量扫描只改 CONNS 或 RATE；不要同时改。
2. **A/A 先行**：每个新环境至少 2 次同参；p99 底噪 ≥10% 时，小于该值的 trace 开销不构成结论。
3. **trace 开销 A/B**：同 S1、同用户、同 payload；两臂各 ≥2 轮；报告用中位。
4. **trace 完整性样本量**：完整率用 300 条 trace 可给粗估；如果要报 p99 阶段耗时，至少 1000 条；不足时只报 p50/p95。
5. **trace 采样与容量分离**：容量轮 trace-off；trace 轮 full；不要把两件事混成一张表。
6. **观测栈容量**：记录 Collector accepted/sent/failed/dropped、Tempo/Loki 磁盘与 readiness；观测栈饱和时，业务数字作废。
7. **分级阶梯与拐点（V4.3）**：容量场景必须按 ≥4 档递增压力（1.5–2×）逐级加压，每档记录目标/实际压力、成功率/错误分类、missing/dup、p50/p95/p99、1s 粒度宿主机 eth tx/rx 与容器 CPU/RSS、账本对账；找到 Knee 后至少再压 1 档确认 Cliff；若到安全边界仍无 Knee，必须写“未找到拐点/压力不足或受测试端限制”，不得宣称容量上限。
8. **测试数据/存活有效性**：长测（>60s）发应用心跳续 presence；通话测前清合成用户设备集与 inbox/dseq；高并发建连后等服务端 presence 注册完成；Prom 15s gauge 用 hold/settle ≥16s；1v1 `dropped/miss` 中 ICE 的 `ExceptDeviceID` 属设计内排除需单列说明。

---

## 九、分析方法

### 9.1 用 trace 做业务链路归因（主分析）

**先明确：trace 的价值是“把根延迟拆到业务段”，不是统计 trace 自身。**

1. **算 self time，不算包含时间**：对每个 span，`self = duration - 直接子 span duration`。否则 `biz.uplink` 会把 `persist/db/redis` 重复算进去，占比会超过 100%。
2. **算根延迟构成**：以 `gateway.message.send` 为根，输出各段 `self_ms` 与 `share_of_root = self / root`。先看 top 3 段，不要一上来列 20 个 span。
3. **fast vs slow 对比**：按根延迟分 fast（≤p50）与 slow（≥p95）两组，比较各段 self time 的中位数差值。slow trace 多出来的时间落在哪一段，才是尾部延迟的直接证据。
4. **区分排队与执行**：`db.pool.acquire` 是排队，`db.query` 是执行；`gateway.downlink.write` 是 socket 写/慢消费者；`gateway.message.forward` 是传输/调度。不要把它们统称“DB 慢”或“网关慢”。
5. **跨场景看趋势**：S1→S3→S5 同一段的 self time/share 怎么变；若 `db.pool.acquire` 随速率上升而 `db.query` 平稳，结论是池排队，不是 SQL 变慢。
6. **用日志补上下文**：慢 trace 的 `trace_id` 去 Loki 查错误/重试；指标尖峰用 exemplar 跳到同一条 trace。
7. **trace 完整性只做门禁**：核心 span 缺失率 >1% 时先修采集/采样；不要把“trace 完整率 99%”写成业务结论。

示例结论格式（必须长这样）：

> S3 的 p99 从 S1 的 42ms 升到 186ms；slow trace 相对 fast trace 的增量中，`db.pool.acquire` self time 中位 +71ms、`gateway.downlink.write` +12ms，`db.query` 仅 +4ms。因此尾部瓶颈是写池排队，不是 SQL 执行或 Redis。

### 9.2 必答清单（V4 新增部分）

- [ ] 本轮 trace 档位（off/full/低采样）与原因；
- [ ] **业务链路根延迟构成**：top 3 段的 self time 与 share（p50/p95）；
- [ ] **slow vs fast trace 差异**：尾部增量落在哪一段；
- [ ] **排队 vs 执行**：`db.pool.acquire` vs `db.query`、`downlink.write` 的解释；
- [ ] 跨场景趋势（S1/S3/S5）与瓶颈变化；
- [ ] trace 数量/完整率/错误率仅作为“数据质量”附注；
- [ ] 日志关联样本、Collector/Tempo/Loki 健康；
- [ ] 未覆盖链路（客户端 span、群扇出、多设备等）。

其余 V3 §9.2 的容量、分位、S8、分布式、正确性条目继续适用。

---

## 十、验收清单

- [ ] 观测栈全 up：Grafana、Prometheus、Tempo、Loki、Collector；`/ready` 200；
- [ ] 冒烟 probe + 小参数 0 错误；
- [ ] trace 冒烟：核心 span 完整率 100%、0 error（仅门禁）；
- [ ] A/A 底噪已测；
- [ ] trace-off vs trace-full 开销 A/B 已测（仅护栏）；
- [ ] 业务链路 trace 诊断 S1/S3/S5（或声明缩减）已跑，样本 ≥300；
- [ ] 完整率 ≥99%，缺失 span 已解释；
- [ ] Collector failed/dropped = 0；Tempo/Loki 无自我保护；
- [ ] 日志 `trace_id` 至少抽样关联成功；
- [ ] 容量轮未使用 full trace；S8 为 trace-off；
- [ ] 原始 `_rN.json`、trace JSON、截图、`grafana_index.md` 齐全；
- [ ] 报告有 **业务链路 trace 归因专章**（top 段、slow/fast、排队 vs 执行），不是只列 trace 数量；
- [ ] 测试后清理合成用户/presence/临时 key，磁盘余量恢复；
- [ ] **分级阶梯已执行**：每容量场景 ≥4 档，报告第一屏有分级总表与 Knee/Cliff/第一瓶颈/未找到拐点的边界原因；单点仅标“验证”；
- [ ] 长测客户端心跳、通话设备集清理、1s 资源/带宽采样、Prom hold/settle、精确基线清理均已核对（V4.3）。

---

## 十一、命令速查

```bash
# A/A / trace 开销（trace 档位由进程 env 决定）
cd perf
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_off_r1 100 10 20 25
OUT_SUBDIR=26-12-11-trace压测 node ab-run.mjs gateway s1_on_r1 100 10 20 25

# trace 抽样分析（start/end 用 data JSON 的毫秒 / 1000）
python3 perf/trace-load-analyze.py \
  --start 1796970000 --end 1796970300 --limit 300 \
  --out docs/监测设施/测试报告/26-12-11-trace压测/data/s1_trace_sample.json

# Tempo 直接查
curl -s --get localhost:3200/api/search \
  --data-urlencode 'q={ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }' \
  --data-urlencode 'limit=5'

# Collector 自身指标
curl -s 'localhost:9090/api/v1/query?query=otelcol_exporter_sent_spans'
curl -s 'localhost:9090/api/v1/query?query=otelcol_exporter_send_failed_spans'
curl -s 'localhost:9090/api/v1/query?query=otelcol_processor_dropped_spans'

# 正确性
docker exec our-chat-postgres psql -U postgres -d our_chat -c \
  "SELECT conversation_id, seq, count(*) FROM messages GROUP BY 1,2 HAVING count(*)>1 LIMIT 10;"
```

---

## 附：与 V3 的关系

V4 不推翻 V3 的容量方法与历史数据；V4 在其上增加 trace 证据链。任何一期报告必须明确：

- 哪些数字来自 trace-off 容量；
- 哪些数字来自 trace-full 验证；
- trace 开销是否超过 A/A 底噪；
- 观测栈是否影响了业务数字。

---

## 十二、V4.2 实战增补（2026-12-28）

### 12.1 新增必跑场景（详见 `监测指标/测试场景与检查点规范.md`）

1. **METHOD 方法门禁**：A/A 两轮（p99 差异≤10%）；trace-off/on 开销 A/B（超噪声需披露，容量只取 trace-off）；trace fast/slow self-time 归因（样本≥300、完整率≥99%）；观测/资源/暴露面/标签基数基线。
2. **音视频 CALL**：① 1v1 信令矩阵（正常 video/voice、reject、busy、rejoin grace+relay 标记、ring timeout 30s→`call:missed`、未授权 401、TURN 凭据、REST active/missed）；② 并发通话负载（hold≥16s 对齐 Prom 15s，`active_calls` 峰值/归零与事件增量对账）；③ 真实 WebRTC 媒体（normal + relay-only，两端 candidateType/bytes/framesDecoded>0）；④ 多人会议控制面（视频 16/语音 30 硬限、17/31 拒绝、离会释放、并发 start 仅 1 房、非成员/非 host 拒绝、会议↔通话互斥、token 15min/grants、Redis `conf:*` 清理）；⑤ LiveKit 真实 SFU 媒体（至少视频 3 人/语音 2 人验证 publish/subscribe、remote=N-1、bytes/frames>0、`ListRooms` 对账）。
3. **群扇出 GROUP-01/02/03**：产品上限 500 人（文档旧 1k/10k 超出产品边界，不再作为当前 API 场景）；500 全在线、100 在线+400 离线、多群并发 6×50；@提及（`mentions` 用**用户 ID 数组**，验证在线/离线/双设备、`mention_seq`、`/user/mentions`、`/user/messages`）；群规模 501 拒绝。
4. **AGENT-01 / 网络带宽**：观察 `message_outbox` 未发布/oldest、`rag.message_events`、`server_agent_events_*`；每轮采集容器 cgroup CPU/RSS 与宿主机 eth tx/rx，建立“消息率→Mbps→第一失效环节”模型。

### 12.2 26-12-28 生产实测结论（写入后续报告必须引用/对齐）

- **Trace 数据质量**：5 组样本 123/694/696/357/969 条，complete_rate=1.0、error_rate=0、missing={}；Collector refused/failed=0、queue=0；日志 trace_id（连接日志/业务错误日志）与 exemplar 已验证；Tempo 停机业务 0 错误。
- **Trace 开销修正**：S1 A/A 底噪 6.9/4.8/8.5%；trace-on 相对 off：p50 +6.7%（噪声内）、**p95 +60.6%、p99 +115.8%（超噪声）**；biz CPU +37%、gateway +62%、Collector 0.003→0.090 核、RSS 196→418MB。**不能默认“trace 开销在噪声内”**，必须实测并披露。
- **容量第一瓶颈可能是出网带宽**：生产 4C/7.5G 实测每消息约 1.2KB 出向；500 msg/s≈4.7–5.1Mbps、1000 msg/s≈9.8Mbps、1100 msg/s≈10.4Mbps 时 p95 4.3s/超时重试（应用/DB 指标仍快）；3000 msg/s 才叠加 DB 池 p99 2.45s。压测必须同时看宿主机 eth0 tx/rx，不能只看 biz/gateway CPU。
- **outbox→agent 吞吐**：pusher 2s×100 条顺序 HTTP（理论 ≤50 events/s）；高载 617,107 条 outbox 中 489,933（79.4%）未发布；不阻塞 WS ack 但需列为架构瓶颈并建议批量化/并发化/自适应 interval，新增积压指标。
- **媒体实测**：1v1 100 通并发信令 100/100、active_calls 0→100→0、事件 start/accept/end=100、ice=200；真实 P2P normal 与 TURN relay-only（两端 relay/UDP、RTT≈0.069s、音视频 bytes/frames>0）通过；会议视频16/语音30 容量与并发 start 竞争通过；6×16=96 人并发入会 0 错误（join p95 1.53s，受 O(N²) peer-joined/room-state 广播影响）；LiveKit 3 人视频各端 remote=2、视频帧 42+。
- **指标缺口必须披露**：LiveKit `--prometheus-port` 未启用/Prom 无 livekit+coturn job；会议无 active rooms/participants/时延指标；1v1 无信令时延/接通率；`server_broadcast_recipients` WS 路径实测 0（仅 HTTP push.go 埋点）；LiveKit `ListParticipants` 当前 grant 401；生产 pprof 默认关闭未抓取。缺口不得当正常或通过证据。
- **清理口径**：合成用户/群/会话/消息/outbox、agent `message_events`、Redis 合成键（保留真实基线键）、LiveKit rooms、`/tmp` token 文件逐项清理；生产 `.env` 备份逐字节 diff 后删除，基线行数/键数/health 复验。

### 12.3 报告新增必填项

- 轨道声明（trace-off/on）、A/A 底噪数值、trace 开销 A/B 数值与是否超噪声；
- 媒体/群扇出/outbox 结果表：通话信令矩阵/并发 active_calls 与事件对账、真实媒体 candidateType/bytes/frames、会议容量/并发 join p95、LiveKit remote 数/帧、群扇出 100% 收帧/离线补拉/@提及多设备、outbox 未发布/agent 事件；
- 资源/带宽表（cgroup CPU/RSS、宿主机 tx/rx Mbps、每消息字节与带宽拐点）；
- 指标缺口与建议（LiveKit/Coturn metrics、会议/通话指标、broadcast_recipients、outbox 积压、ListParticipants 权限等）；
- 清理/恢复前后基线对照与限制（生产安全上限、未覆盖弱网/大房间/多副本/长稳/pprof）。

---

## 十三、V4.3 分级加压与拐点强制要求（2026-12-28，必须执行）

> 背景：26-12-28 补充轮曾以单点（100 通/6×16/500 人×10 条/3 人视频）交付，被指出“不是压测/没分级/没到拐点/压力不够”。V4.3 起将“分级加压找到拐点”列为压测准入硬门槛。

### 13.1 硬条款
1. **命名与结论**：只有分级阶梯报告能叫“压测/容量结论”；单点必须叫“功能/连通性/单点边界验证”。报告第一屏必须是**分级阶梯总表**（档位、实际压力、成功/失败/missing/dup、p50/p95/p99、宿主机 eth tx 均值/1s p95/1s max、容器 CPU/RSS、第一瓶颈、判定），不得用“全部通过/达标”代替 Knee/Cliff。
2. **档位与时长**：每场景至少 4 档（低载 + ≥3 递增，1.5–2×），每档 ≥20–30s（gauge 场景 hold≥16s、结束后 `PROM_SETTLE_MS≥16s`）；找到 Knee 后至少再压 1 档确认 Cliff（风险可控时）或到安全边界停止并明确写“未找到拐点，压力不足/受测试端限制，不宣称容量上限”。
3. **Knee/Cliff 判据（满足任一，报告写触发项）**：
   - Knee：错误率 >0.1% / missing/dup / 超时重试；p95 > 基线 2× 或 >1s；p99 > 基线 3×；投入↑而有效吞吐不再增；第一瓶颈资源进入排队区（eth tx 达拐点/单核 CPU≥70%/DB pool acquire 明显抬升）。
   - Cliff：错误率 >5% 或超时/拒绝 >10%；p95 > 基线 5× 或 >5s；OOM/不可用/大量 evicted/timeout；对账不闭合。
4. **采样与数据有效性**：
   - 宿主机 `/proc/stat`+`/proc/net/dev` 与容器 cgroup **1s 采样**，按每档起止时间对齐；
   - 长测 >60s 必须发 `heartbeat` 续 presence（20–25s；仅 pong 不续）；通话测前清合成用户 `gw:devices/gw:inbox/gw:dseq/presence`（24h 旧设备会放大 fanout/fallback）；高并发建连后等 1.5s presence 注册；
   - `call:ice` 的 `ExceptDeviceID` 造成网关 dropped/NACK 属设计内，报告要单列口径，避免误判为丢帧。
5. **目录/归档规范**：服务器生产压测统一归档 `docs/监测设施/服务器压测/YYYY-MM-DD-<主题>/`，必含 主报告.md、环境说明.md、scripts/、data/、shots/；目录索引与准入细则见 [`../服务器压测/README.md`](../服务器压测/README.md)；本地 colima 优化专项仍留 `测试报告/`。
6. **清理/恢复**：报告必须列清理前后 DB 表计数/max seq、agent events、Redis dbsize/前缀、LiveKit rooms、trace-on `.env` 校验、容器健康、采样器/隧道/temp 文件清理；容量轮必须 trace-off 后还原 trace-on。

### 13.2 26-12-28 分级补测结论（写入后续报告需对齐）
- **500 人大群扇出**（1→8 msg/s）：L1–L3 零错误（4 msg/s tx 8.3Mbps/e2e p95 61ms）；**Knee 4→6 msg/s**（6 msg/s 缺 1.76%、ack p95 1.34s、e2e p95 11.6s、tx 均值 14.2/峰值 20.2Mbps）；**Cliff 8 msg/s**（缺 24.3%、ack p95 6.68s）；biz/gateway ≤0.075 核、PG/Redis ≤0.023 核，第一瓶颈为出网队列；网关最终 delivered 210,000/210,000、evicted=0。
- **会议控制面**（6→60 房×16）：6 房×16=96 人基线 0 错/join p95 1.57s；**Knee 6→12 房（192 人）**首次超时/roomsOk 11/12/join p95 4.14s；24 房 8.07s、36 房 17.6s；**Cliff 48–60 房**（51/236 错，60 房仅 49/60 started、559/960 入会）；CPU ≤0.025 核，瓶颈为 O(N²) 广播+突发出网（1s tx 峰值 20–33Mbps）。
- **1v1 通话控制面**（100→750 对/1500 WS）：**未到服务器硬拐点**；start p95 52→72→104→204ms、end 50→75→104→298ms；500 对 2 个 `call:start` 超时、750 对信令全完成但 9 个 end 后 REST fetch 失败；CPU ≤0.026 核、evicted=0；报告须标注受 1500 WS/单测试端限制。
- **LiveKit SFU 媒体**（1→8 房×3 视频，320×180@10fps/150kbps）：1–4 房（≤12 人）100% 通过（4 房 LiveKit 0.137 核/161MB、tx 3.5Mbps 均值/5.3Mbps 峰值）；6–8 房 roomsOk 5/6、4/8，页面 `readyStates=timeout/not_ready` 定位**本地 Chrome 压测端瓶颈**（服务端 CPU 均值 0.037 核、tx≤6.7Mbps）；**未找到 SFU 服务器拐点**，16 人满房视频（理论 38.4Mbps/房）需多测试端/升带宽补测。
- 归档：`docs/监测设施/服务器压测/26-12-28-生产媒体与群扇出补充压测/`（`生产媒体与群扇出补充压测报告.md`、`环境说明.md`、`data/*graded*`、`scripts/*graded*`、`graded_host_1s.csv`、`graded_cgroup_1s.csv`）；环境清理精确回到基线（5 用户/38 消息/7 会话/0 outbox/3 群/6 成员/12 uconv/8 好友/maxseq15；agent 0；Redis dbsize20；LiveKit rooms=0；trace-on 已恢复）。
