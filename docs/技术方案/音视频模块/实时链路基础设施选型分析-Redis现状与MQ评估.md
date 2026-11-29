# 实时链路基础设施选型分析 — Redis 现状盘点与 MQ 引入评估

> 范围:回答「现在的消息与通话重连都是由 Redis 投送状态的吗?换 MQ 会不会更好」,并给出可决策的详细分析。
> 结论先行:**不是。** 实时链路里 Redis 承担的是七类「状态原语」职责(投递总线、presence、通话会话、发号、幂等、限流、业务辅助),而**消息内容的权威在 PostgreSQL,不在 Redis**;换 MQ(Kafka/NATS/RabbitMQ)对这七类职责几乎全部不匹配,唯一"长得像消息流"的下行投递总线换成 MQ 反而增加延迟与复杂度、且解决不了「客户端离线收不到」这个真问题。MQ 的正确引入时机是未来出现「旁路事件流 / 事件溯源 / 离线消息规模化」时,而不是现在。

---

## 0. 术语表(先读)

| 术语 | 含义 |
|---|---|
| **状态原语(state primitive)** | 以「读写某个键/计数器/有序集合」为核心语义的存储用法:INCR、TTL、ZRANGEBYSCORE、Lua 原子脚本。 |
| **消息流(message stream)** | 以「生产者发布 → 持久化 → 消费者订阅/重放」为核心语义的用法:topic、分区、offset、消费组。 |
| **权威(源真)** | 数据「丢了还能找回」的唯一来源。本文反复对比:消息权威在哪、会话权威在哪、推送只是通知通道。 |
| **瞬时帧(ephemeral frame)** | 时效只有几秒的下行推送(来电、消息通知):错过即失去意义,持久化它没有价值。 |
| **presence** | 连接在线注册表:`presence:<uid>` ZSET(score=过期时刻)+ meta HASH,60s 心跳续约。 |
| **发号(seq allocation)** | 会话内消息序号分配:`conv:seq:<convId>` Redis INCR,PG 的 `conversations.next_seq` 仅作初始装载与 checkpoint 兜底。 |
| **定向下行(direct downlink)** | 业务层按 `presence.replica` 把下行帧直接写进持有该连接的网关副本的 gRPC 流,替代全副本 pub/sub 广播。 |
| **NACK 补投** | 网关发现本地无目标连接时回报业务层,业务层按 traceID 找回兜底载荷改走 pub/sub 广播。 |
| **消费组(consumer group)** | MQ 语义:一组消费者瓜分一条流,一条消息只被组内一个消费者处理。 |
| **fail-open** | 保护性组件故障时放行而非拒绝(如限流在 Redis 故障时放行)。 |

---

## 1. 现状盘点:Redis 在实时链路的全部职责(逐条代码证据)

先把事实钉死——实时链路里 Redis 的**每一处**用途,以及它**不是**什么:

### 1.0 先纠正一个常见误解:消息内容不存 Redis

消息落库走 PostgreSQL(`biz/internal/db/db.go:23-37`:pgxpool 写池/只读池 + Redis `rdb` + S3 三个存储并列):

```70:71:talqora/biz/internal/service/message.go
	if _, err := db.PG().Exec(ctx,
		"INSERT INTO conversations (id, conv_type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
```

```160:166:talqora/biz/internal/service/message.go
const insertMessageSQL = `
	INSERT INTO messages
		(conversation_id, sender_id, seq, client_msg_id, content, type, status, mentions, extra, file_info)
	VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, $8, $9)
	ON CONFLICT (conversation_id, sender_id, client_msg_id) DO NOTHING
	RETURNING id, conversation_id, sender_id, seq, client_msg_id, content, type, status,
```

**消息的权威 = PG(`messages` 表),幂等的最后一道门是 PG 唯一索引。Redis 只负责「发号 + 前置幂等 + 限流」这三件加速器,丢了也能从 PG 恢复。**

### 1.1 Redis 七类职责全景

| # | 职责 | 键/通道 | 用法 | 代码证据 |
|---|---|---|---|---|
| ① | 下行投递总线(兜底) | `gw:downlink` | pub/sub 广播,网关订阅代投 | `biz/internal/service/downlink.go:127-131`;`gateway/internal/backplane/backplane.go:34-63` |
| ①' | 下行投递(定向主通道) | gRPC 下行流 | 按 `presence.replica` 直接写网关副本的流,pub/sub 仅兜底 | `biz/internal/realtime/directdownlink.go:51-72`;`biz/internal/service/downlink.go:135-182` |
| ② | presence 在线注册表 | `presence:<uid>` ZSET + `:meta` HASH | 60s TTL 心跳续约、`ZRANGEBYSCORE` 判在线、meta 记 `replica:socketId` | `gateway/internal/presence/presence.go:36-56`;`biz/internal/service/presence.go:37-59` |
| ③ | 通话会话权威 | `call:session:<id>`、`call:user:<id>` | JSON 会话 + 忙线索引 + **Lua 原子裁决** + graceEpoch 竞态控制 | `biz/internal/service/call.go:82-107` |
| ④ | 会话内消息发号 | `conv:seq:<convId>` | INCR 快路径;键缺失 Lua「装载 PG 初值 + INCR」;定期 checkpoint 回 PG;PG 唯一索引兜底 | `biz/internal/service/seq.go:38-44, 143-167, 351-386` |
| ⑤ | 幂等去重(前置) | `msg:idem:<conv>:<sender>:<clientMsgId>` | SETNX 5min TTL + 进程内 `idemLocal` 快查;PG 唯一约束是最后防线 | `biz/internal/service/seq.go:291-323` |
| ⑥ | 会话热点限流 | `conv:rate:<convId>` | INCR + 首值 EXPIRE 的滑动窗计数,**fail-open** | `biz/internal/service/ratelimit.go:33-58` |
| ⑦ | 业务辅助 | `device sync` 位点等 | per-device 位点记录 | `biz/internal/api/sync_routes.go:99-108` |

> 待新增(见《音视频链路-后台挂起恢复与可靠投递方案》§6.4):`gw:devices:<uid>`(设备全集)、`gw:dseq:<uid>:<dev>`(计数器)、`gw:inbox:<uid>:<dev>`(设备邮箱)、`call:missed:<uid>`(未接队列)——全部是**状态原语**形态,无一例外。

### 1.2 观察:这七类里没有一个是「消息流」

按语义给它们分类:

```mermaid
flowchart TD
    subgraph S["状态原语(Redis 主场)"]
        A[② presence:TTL+排序集合]
        B[③ 通话会话:Lua 原子+epoch]
        C[④ 发号:INCR+装载+checkpoint]
        D[⑤ 幂等:SETNX+TTL]
        E[⑥ 限流:INCR 滑动窗]
        F[⑦ 位点:KV]
    end
    subgraph T["瞬时投递(看似消息流)"]
        G["① gw:downlink pub/sub + ①' 定向 gRPC 流"]
    end
    subgraph P["权威持久化(PostgreSQL 主场)"]
        H[消息 messages 表]
        I[会话 conversations / user_conversations]
    end
    G -->|"扇出目标来自 A,帧内容来自 H"| S
    G -.->|"只通知,不承载权威"| P
```

**关键认知:七类职责里,唯一「长得像消息流」的只有 ①;而它恰恰是时效最短、最不该持久化的一环。**

---

## 2. 判定框架:什么负载适合 Redis,什么适合 MQ

先立框架,再逐项套用。Redis 与 MQ 的根本分野不在「谁更快」,而在**语义模型**:

| 维度 | Redis(状态原语) | MQ(消息流) |
|---|---|---|
| 核心抽象 | 键/值/计数器/有序集合,读改写是主操作 | topic/分区/offset,生产-消费是主操作 |
| 时间语义 | **当下状态**:TTL 过期、心跳续约、ZRANGEBYSCORE 判活 | **历史事件流**:按 offset 重放、顺序保证、留存策略 |
| 一致性武器 | **Lua 原子脚本**(读改写一体)、SETNX | 分区内有序 + 消费组 at-least-once |
| 寻址方式 | 按 key 直接 O(1)/O(logN) 读写 | 按 topic 订阅,按 offset 拉取 |
| 典型延迟 | 亚毫秒(内存,无落盘要求) | 毫秒~几十毫秒(至少 broker 一跳 + 批量/落盘) |
| 容量代价 | 内存,键数敏感 | 磁盘,吞吐敏感 |
| 过期/清理 | TTL、ZREMRANGEBYRANK 内建 | 留存策略(log compaction / retention),粗粒度 |

判断口诀:**「系统需要记住当下,并高频小粒度读改写」→ Redis;「需要记住发生过的一切,顺序消费/重放」→ MQ。**

---

## 3. 逐项评估:把七类职责换成 MQ 会怎样

### 3.1 ② presence — 换成 MQ 不可行

- 语义:每 25s 心跳 `ZADD` 续期、60s 未续期即「离线」、读取方要 O(1) 判定「某用户此刻是否在线」并拿到「连在哪个副本」。
- MQ 视角:presence 是「当下状态」不是「事件流」;要用 MQ 表达,得消费一条心跳流来重建状态,任何消费者都慢于真实状态一拍,且「离线判定」本质是**时间驱动的过期**(TTL),MQ 的留存策略是粗粒度的时间窗口,表达不了「60s 精确过期」。
- 结论:**presence 天生是 Redis ZSET + TTL 的形状**,MQ 无对应物。

### 3.2 ③ 通话会话 — 换成 MQ 不可行,且会丢原子性

- 语义:`tryCreateLua` 用一段 Lua 把「查忙线 → 写会话 → 写双方忙线索引」做成**一个原子操作**(`biz/internal/service/call.go:82-91`),这是修过真实竞态 bug 的(N 侧 GET-then-SET 曾导致双接);grace 恢复用 `graceEpoch` 自增使跨副本的在途定时器失效(`call.go:156-173`)。
- MQ 视角:跨键的原子读改写、CAS 式 epoch 比较,MQ 一概没有——它是「追加流」,不是「可原子读改写的状态」。
- 结论:**会话权威需要的是「原子状态机」,Redis Lua 恰好是它;MQ 是流,不提供事务性读改写。**

### 3.3 ④⑤⑥ 发号/幂等/限流 — 换成 MQ 是杀鸡用牛刀且变慢

- 语义:每条消息 1 次 Redis 往返完成「限流判定 + 幂等判定 + 发号」(`allocScript`,`seq.go:224-234`,方向 C 把 3 RTT 合并成 1);Redis 故障时**降级 DB 行锁**(`seq.go:163-165`),幂等最终靠 PG 唯一索引兜底(`message.go:164`)。
- MQ 视角:发号 = 高频 INCR,限流 = 滑动窗计数,幂等 = SETNX——全是 O(1) 键操作。换成 Kafka 意味着每条消息走一次 broker 往返拿分区 offset 当号?顺序、吞吐都对不上「单会话严格单调 + 跳号无害」的需求;MQ 至少慢一个数量级。
- 结论:**这是 Redis 计数器/TTL 的标准用法,当前「1 往返搞定三件事」是最优解。**

### 3.4 ⑦ 业务辅助位点 — KV 属性,无关 MQ

不展开:per-device 位点是 KV,连讨论价值都没有。

### 3.5 ① 下行投递总线 — 唯一值得认真讨论的一项,结论仍是「不换」

这是唯一「长得像消息流」的:业务层 publish 帧 → 网关订阅 → 投给客户端连接。逐点对比:

#### 3.5.1 延迟

- 现状:定向 gRPC 流直写网关副本(亚毫秒);pub/sub 兜底也是内存广播(亚毫秒)。`backplane.go` 注释里压测口径是「路由 + 入队」按毫秒级观察(`gateway/internal/backplane/backplane.go:55-60`)。
- 换 Kafka:每帧至少 broker 一跳 + 批量窗口(默认 linger.ms 数毫秒)+ 消费者轮询间隔,端到端普遍 +5~50ms,且引入新的故障面。**IM 消息的实时感(<100ms)是核心体验,没有理由为它付这个成本。**

#### 3.5.2 寻址模型错配

- 现状的目标集:一条帧要投给「用户 U 的所有设备(跨副本)」,而「U 的在线设备连在哪些副本」来自 presence,60s 一变的**高频变化拓扑**。
- MQ 消费组语义:「一个 topic 一组消费者瓜分消息」——但这里**每个网关副本都可能有 U 的连接,也可能都没有**;「按连接拓扑瞬时寻址」不是消费组的形状。要用 Kafka 表达,得要么每个用户一个 topic(百万用户 = 百万 topic,运维灾难),要么一个 topic 让所有网关全量过滤(等于把定向投递退化成全量广播,还慢)。

#### 3.5.3 MQ 解决不了真正的痛点

上一轮讨论的痛点是「**客户端离线/后台收不到,回前台不恢复**」。MQ 持久化 1000 条离线帧存在 broker 里,用户回前台**照样没人替他收**——broker 不能替一个没有 TCP 连接的浏览器收消息。真正的解法是《后台挂起恢复与可靠投递方案》里的**设备邮箱 + Resume 重放 + REST resync**,而那个邮箱是 per-device 的「近期小环形缓冲 + 单调计数器」,**恰好又是 Redis ZSET 的形状**(§4 详述)。

#### 3.5.4 结论

投递总线不换 MQ。**当前 pub/sub 的「不持久、错过即弃」不是缺陷而是设计**——帧的权威在 PG/会话在 Redis,通知通道本就不该背持久化。

### 3.6 汇总表

| 职责 | 换 MQ? | 结论 |
|---|---|---|
| ① 下行投递 | ✗ | 瞬时低延迟扇出 + 拓扑高频变化,MQ 增延迟且寻址模型错配;MQ 也救不了离线客户端 |
| ② presence | ✗ | TTL + 排序集合,MQ 无对应物 |
| ③ 通话会话 | ✗ | 跨键 Lua 原子 + epoch 竞态控制,MQ 无事务性读改写 |
| ④ 发号 | ✗ | O(1) INCR + 降级路径,已是最优 |
| ⑤ 幂等 | ✗ | SETNX + TTL |
| ⑥ 限流 | ✗ | 滑动窗计数 + fail-open |
| ⑦ 位点 | ✗ | KV |

**七类全不换。** 这不是「团队不会用 MQ」,而是这七类负载的语义模型根本不在 MQ 的领域里。

---

## 4. 新方案(邮箱/dseq/missed)的存储选型论证

《后台挂起恢复方案》新增四个键,一并论证为什么仍选 Redis 而不是 MQ:

| 新键 | 语义 | 为什么是 Redis | MQ 的代价 |
|---|---|---|---|
| `gw:devices:<uid>` | 24h 活跃设备全集 ZSET | 与 presence 同构,天然 ZADD/续期/过期 | 无 |
| `gw:dseq:<uid>:<dev>` | 每设备单调计数器 | INCR 是唯一需要 | Kafka 无计数原语,得外挂存储 |
| `gw:inbox:<uid>:<dev>` | 近期帧环形缓冲(500 条/10min) | **按 score 取缺口 `ZRANGEBYSCORE (lastDseq +inf`** 正是 Resume 的核心操作;ZREMRANGEBYRANK 内建环形语义;EXPIRE 兜底 | per-device topic 爆炸;单 topic 全量过滤,重放任意设备的缺口需自建索引 |
| `call:missed:<uid>` | 最近 20 条未接来电 LIST | RPUSH/LRANGE/TTL 内建 | 同上 |

**关键点:Resume 协议的本质是「按 dseq 做一次有上下界的范围读取」**——这是有序集合的原生操作。MQ 的 offset 重放是从「任意 offset 到最新」的顺序扫描,方向一致,但 MQ 是按 **topic/分区** 组织的,我们的键是「用户 × 设备」两维——**百万级分区在 MQ 是不可运维的,而在 Redis 是普通的键**。MQ 的 offset 重放适合「所有消费者共享一条权威流」,我们的场景是「每个设备一条私有小流」,这是 Redis 分内之事。

> 一句话:**MQ 重放的是「世界的顺序」,我们重放的是「你错过的十几帧」——粒度差五个数量级。**

---

## 5. MQ 的正确引入时机与入口(不是"永不",是"何时、从哪个门进")

### 5.1 三个引入信号(满足任一,再做 MQ 选型)

1. **旁路事件流(最可能的入口)**:出现「实时链路之外的系统」要订阅事件——如 Web Push 推送服务(Service Worker 通知)、运营/审计/数据分析、多系统集成。此时正确做法不是把主投递换成 MQ,而是**在 biz 落库成功处旁路 publish 一条事件进 Kafka**,主链路纹丝不动。
2. **事件溯源/审计**:通话记录长期化(call_logs)、消息全量审计需要「不可变历史流」。注意:当前这些的权威在 PG(可查、有索引),只有要求「按时间顺序不可变追加 + 大规模消费」时 MQ 才优于 PG。
3. **离线消息规模化**:若未来在线用户数 × 离线队列深度大到 Redis 内存扛不住(见 §5.2 量级估算),把 `gw:inbox` 的**存储层**换成 Kafka 按 user 分区的日志是合理选项——但那是替换**邮箱的存储实现**,不是替换投递语义,Resume 协议(客户端带 lastDseq、网关重放)不变。

### 5.2 量级估算(假设参数,供判断「Redis 还能扛多久」)

- 假设:1 万同时在线、峰值 1000 msg/s、每设备邮箱保留 500 帧 × 平均 512B。
- Redis 内存:presence ≈ 1 万 × 2 键 × ~100B ≈ 2MB;inbox ≈ 1 万设备 × 500 × 512B ≈ 2.5GB(极端满载,实际远低);seq/幂等/限流 ≈ 每活跃会话 3 键 ≈ 几十 MB。**合计单实例 4GB 内存级别,离瓶颈差一个数量级。**
- 到「10 万在线、5000 msg/s」才需要:Redis 分片(按 userId 哈希)或把 inbox 换磁盘存储。**现阶段引入 MQ 是纯粹的复杂度预付。**

### 5.3 演进路线图

```mermaid
flowchart TD
    N0["当前:PG=权威 + Redis=状态/投递<br/>(七类职责,单实例足矣)"] --> N1{出现引入信号?}
    N1 -- "旁路事件流(Web Push/审计/分析)" --> N2["旁路 Kafka:落库成功后 publish 事件<br/>主链路零改动"]
    N1 -- "离线队列内存承压" --> N3["inbox 存储层换 Kafka per-user 分区<br/>Resume 协议不变"]
    N1 -- "无" --> N0
    N2 --> N4["消费者:Web Push 服务 / 数据管道"]
    N3 --> N5["网关从 broker 重放缺口(同 dseq 语义)"]
    style N2 stroke:#2a2
    style N3 stroke:#2a2
```

---

## 6. 风险与权衡(诚实说明)

1. **本分析的前提是「当前量级」**:§5.2 的量级假设若与真实部署差异巨大(如百万级在线),结论的「不换」需要重新评估——但到那时该动的是邮箱存储层(§5.1 信号 3),而非投递总线与状态职责。
2. **Redis 单点风险的应对已内建**:发号有 PG 降级 + checkpoint + 唯一索引三重防线(`seq.go`);限流 fail-open;presence 丢了只会让在线判定短暂失真、由 pub/sub 兜底投递。这些**降级路径是选型成立的一部分**——若换 MQ,这些路径全部要重新设计。
3. **pub/sub 不持久是特性不是缺陷**:任何「想要不丢帧」的需求,正确落点都是设备邮箱/消息权威,而不是给投递总线加持久化(见《后台挂起恢复方案》§4.1 设计原则)。
4. **MQ 引入的隐性成本**:多一套集群的运维、监控、容量规划,对当前 2~3 人规模是纯负担。

---

## 7. 结论(可复述版)

1. 消息权威在 **PostgreSQL**;Redis 承担七类**状态原语**职责;**没有任何一类是「消息流」语义**。
2. 唯一像消息流的下行投递总线,其价值在**瞬时低延迟**,MQ 的持久化语义纯增耗,且**解决不了客户端离线收不到**的真问题(那是设备邮箱 + resync 的事)。
3. 新方案(邮箱/dseq/missed)全是「每设备私有小流 + 计数器 + 范围读取」,**是 Redis 的原生形状**;MQ 的百万级 topic 不可运维。
4. MQ 的入场券是三个未来信号:**旁路事件流(最可能)、事件溯源、离线消息规模化**——届时从「旁路」进入,主链路不动。

---

## 8. 代码证据索引

| 事实 | 证据 |
|---|---|
| 消息权威在 PG(pgxpool),非 Redis | `biz/internal/db/db.go:23-37` |
| 消息落库 + PG 唯一索引幂等 | `biz/internal/service/message.go:160-166` |
| 发号 Redis INCR + PG 装载 + 降级行锁 | `biz/internal/service/seq.go:38-44, 143-167` |
| 限流+幂等+发号合并单 Lua(1 RTT) | `biz/internal/service/seq.go:224-234` |
| 幂等 SETNX 5min + 本地缓存 | `biz/internal/service/seq.go:291-323` |
| 会话限流 INCR 滑动窗 fail-open | `biz/internal/service/ratelimit.go:33-58` |
| 通话会话 Lua 原子裁决 + graceEpoch | `biz/internal/service/call.go:82-107, 156-173` |
| presence 注册表(写侧) | `gateway/internal/presence/presence.go:36-56` |
| presence 读侧(在线判定/副本寻址) | `biz/internal/service/presence.go:37-59, 113-125` |
| 定向 gRPC 下行流(主通道) | `biz/internal/realtime/directdownlink.go:51-72` |
| pub/sub 兜底 + NACK 补投 | `biz/internal/service/downlink.go:56-99, 127-131` |
| 网关 pub/sub 订阅代投 | `gateway/internal/backplane/backplane.go:34-63` |
| 新方案新增键(邮箱/dseq 论证依据) | 《音视频链路-后台挂起恢复与可靠投递方案》§5.1、§6.4 |
