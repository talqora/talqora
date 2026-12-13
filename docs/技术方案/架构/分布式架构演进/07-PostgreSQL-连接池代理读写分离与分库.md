# 07 · PostgreSQL：连接池代理、读写分离与分库

> 结论：**PG 是当前第一个真正撞墙的资源，不是 CPU、不是网关。**
> 单副本 48 条连接（32 写 + 16 读），`max_connections=100`，两个副本就 96 条；第三个副本直接越界。与此同时，读池和写池连的是同一个库，只隔离了队头阻塞，没有增加任何读容量。
> 改造顺序：**PgBouncer（解连接数）→ 只读副本 + 读路径治理（解读容量）→ 读模型（解跨片查询）→ 按会话分库（解写容量）。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 单实例 `postgres:16-alpine`，`max_connections` 未显式调高（默认 100） | `docker/docker-compose.prod.yml:19-39` |
| biz 写池 32、读池 16，全预热 | `biz/internal/db/db.go:99-136` |
| 未配置 `PG_READONLY_URL` 时，读池连同一个库、只是独立池对象 | `db.go:49-65` |
| 连接预算注释：单副本 48，两副本 96 ≈ 上限 | `db.go:118-120` |
| `messages` 按 `HASH(conversation_id)` 64 分区 | `biz/migrations/0007_messages_partition.up.sql:26-92` |
| `messages` 每个分区 4 份索引：主键、`idx_messages_conv_seq`、`uq_messages_conv_seq`、`uniq_msg_idem` | `0007:102-105`、`0009:21-42` |
| `idx_messages_conv_ts` / `idx_messages_sender_ts` 已删 | `0010_drop_unused_message_indexes.up.sql:10-11` |
| `user_conversations` 只有 `(user_id, conversation_id)` 唯一索引，无 `(user_id,last_activity)` | `0001_initial.up.sql:261` |
| 会话列表 `ORDER BY last_activity DESC` 无 LIMIT、无分页 | `biz/internal/repo/chat.go:25-45` |
| `lastMessages` 用 `DISTINCT ON (conversation_id)` | `repo/chat.go:141-149` |
| 好友搜索 `ILIKE '%kw%'` 前导通配符 | `repo/friend.go:113-118` |
| 已读人数两个 `COUNT(*)` 子查询 | `service/read.go:124-131` |
| 管理端用户列表全表 + 聚合 + 无分页 | `repo/admin.go:186-217` |
| agent-server 有独立 PG（schema `rag`；game 已下线，schema 保留），同一宿主机 | `agent-server/docker/docker-compose.prod.yml:88-106` |
| 既有吞吐结论：瓶颈是每条消息持有连接做 3 次往返，不是 CPU | `docs/技术方案/IM/2026.11性能优化/00-消息吞吐上限分析与提升技术方案.md` §2–§4 |

### 1.1 连接预算

```
单副本：32（写）+ 16（读）= 48
两副本：96
PG max_connections：100
→ 第 3 个副本 = 144，直接越界
→ agent-server 的 PG 是独立实例，不占这 100，但同一台机器抢 CPU/IO
```

**这是“多副本”最硬的阻塞：不先解连接数，biz 副本数就只能停在 2。**

---

## 2. 瓶颈分解

| # | 瓶颈 | 表现 | 根因 |
|---|---|---|---|
| D1 | 连接数 | 3 副本越界 | 应用直连 PG，每副本固定 48 |
| D2 | 单主写 | 写吞吐受单库 fsync/CPU 限制 | 无分库 |
| D3 | 读与写共用主库 | 慢读（会话列表、管理端）拖慢写 | 读池同库，只隔离队头不增容量 |
| D4 | 跨分区扫描 | `lastMessages` 按会话逐个索引查找 + 归并 | 会话列表与消息不同键 |
| D5 | 排序/全表 | `user_conversations` 无排序索引；好友前导通配符；管理端全表 | 索引/查询未按访问模式设计 |
| D6 | 迁移/DDL | 分区表建索引不支持 `CONCURRENTLY`；大表 DDL 锁 | 分区表限制 + 单库 |

> 关键理解：**D1 是“能不能扩”的问题，D3/D4/D5 是“扩了也慢”的问题。** 只上 PgBouncer 不加读副本，慢读仍会打满主库；只加读副本不治理查询，副本也会被慢 SQL 打满。

---

## 3. 目标架构

```mermaid
flowchart TD
    subgraph APP["应用"]
        A1["biz-api-1"]
        A2["biz-api-2"]
        R1["biz-rt-1"]
        R2["biz-rt-2"]
    end
    subgraph POOL["连接池代理"]
        PB["PgBouncer<br/>transaction pooling"]
    end
    subgraph PG["PostgreSQL"]
        P[("主库<br/>写 + 强一致读")]
        S1[("只读副本 1")]
        S2[("只读副本 2")]
        P -->|"流复制"| S1
        P --> S2
    end
    subgraph SHARD["消息分片（P3）"]
        M1[("消息库 1<br/>分区 0-15")]
        M2[("消息库 2<br/>分区 16-31")]
        M3[("消息库 3<br/>分区 32-47")]
        M4[("消息库 4<br/>分区 48-63")]
    end
    A1 --> PB
    A2 --> PB
    R1 --> PB
    R2 --> PB
    PB -->|"写 / 强一致读"| P
    PB -->|"只读查询"| S1
    PB --> S2
    P -.->|"按会话路由"| M1
    P -.-> M2
    P -.-> M3
    P -.-> M4
```

### 3.1 PgBouncer：先解连接数

| 模式 | 连接复用粒度 | 优点 | 限制 |
|---|---|---|---|
| Session | 整个会话 | 兼容性最好 | 复用率低，接近直连 |
| **Transaction** | 每个事务 | 复用率高，适合无状态请求 | 会话级特性受限（prepared statement、临时表、`SET`、`LISTEN`、游标） |
| Statement | 每条语句 | 复用率最高 | 多语句事务不安全 |

**推荐 Transaction pooling**，但必须处理 pgx 的 prepared statement：

- pgx 默认会缓存 prepared statement（`statement_cache_capacity` > 0），在 transaction pooling 下可能落到不同后端连接，导致 `prepared statement does not exist`。
- 方案 A：pgx 连接串加 `default_query_exec_mode=simple_protocol`（放弃服务端预处理，简单但多一次解析）。
- 方案 B：`statement_cache_capacity=0`（禁用客户端缓存）。
- 方案 C：PgBouncer 1.21+ 的 prepared statement 支持（`max_prepared_statements`），需实测。
- 方案 D：`pool_mode=session` 只给需要会话特性的服务（如迁移、管理端）。

连接预算示例：

```
应用侧：每副本 16 条到 PgBouncer（10 写 + 6 读）
PgBouncer → PG：default_pool_size=60，max_db_connections=80
PG max_connections=200（留运维/复制/迁移余量）
→ 可支持 8–10 个应用副本
```

> 注意：PgBouncer 自身也要高可用（两个实例 + VIP/HAProxy），否则它成为新的单点。

### 3.2 只读副本与读路径

| 读类型 | 走主库 | 走副本 | 说明 |
|---|---|---|---|
| 发消息前校验成员 | ✅ | | 需要最新关系 |
| 刚写入后的读（发送者回看） | ✅ | | 避免复制延迟导致“自己看不到” |
| 会话历史分页（旧消息） | | ✅ | 允许秒级延迟 |
| 会话列表 / 好友列表 | | ✅ | 允许秒级延迟 |
| 管理端报表 | | ✅ | 允许分钟级延迟 |
| 强一致读（权限、余额、计费） | ✅ | | 不能读旧值 |

实现方式：
- `store.RO()` 已经存在（`db.go:49-65`），配置 `PG_READONLY_URL` 即可指向副本。
- 增加“读后写一致性”保护：同一请求内刚写过，后续读强制走主库；或按 `user_id` 做短窗口粘性（Redis `stick:{uid}=primary EX 2`）。
- 复制延迟监控：`pg_last_wal_receive_lsn` / `pg_last_wal_replay_lsn`；超过阈值自动把读切回主库（熔断）。

### 3.3 先治理查询，再加副本

| 查询 | 现状 | 改造 | 收益 |
|---|---|---|---|
| 会话列表 | 无 LIMIT、无排序索引 | 加 `(user_id, last_activity DESC)` 索引；强制分页 `limit≤100` | 避免全量排序 |
| `lastMessages` | `DISTINCT ON` 跨会话 | P2 建 `conversation_last_message` 读模型；P3 分库后必须 | 去掉跨分区归并 |
| 好友搜索 | `ILIKE '%kw%'` | `pg_trgm` GIN 索引，或独立搜索服务 | 避免全表扫 |
| 已读人数 | 两个 COUNT | 加 `(conversation_id, last_read_seq)` 索引；或 Redis 计数器 | 降低聚合成本 |
| 管理端列表 | 全表 + 聚合 | 分页 + 物化视图/离线报表 | 避免拖垮主库 |
| 群成员列表 | 全量无分页 | 分页 + 成员数缓存 | 500 人群可控 |
| 鉴权中间件 | 每请求 1 次 users 查询 | 短 TTL 缓存（Redis/本地） | 降低高频点查 |

### 3.4 读模型：解决“消息按会话、列表按用户”的键冲突

这是分库前必须做的一步。

```
messages                 key = conversation_id   → 消息分片
user_conversations       key = user_id           → 核心库（用户分片）
conversation_last_message key = conversation_id  → 与消息同分片
```

`conversation_last_message` 由消息写入事务/Outbox 异步更新：

```sql
CREATE TABLE conversation_last_message (
  conversation_id VARCHAR(100) PRIMARY KEY,
  last_seq BIGINT NOT NULL,
  last_message_id BIGINT NOT NULL,
  sender_id BIGINT NOT NULL,
  preview TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
```

会话列表查询变成：
1. 从核心库取 `user_conversations`（user 分片）。
2. 按 `conversation_id` 批量查 `conversation_last_message`（可能在多个消息分片）。
3. 内存合并、排序、分页。

或者把 `conversation_last_message` 冗余到 Redis（按 conversationId），读时 MGET；分片后仍可批量。

### 3.5 按会话分库

当前 64 个哈希分区已经是逻辑分片；分库只需建立映射：

```
partition = hash(conversation_id) % 64
db        = partition_map[partition]   // 64 → 4 库，每库 16 分区
```

| 问题 | 方案 |
|---|---|
| 全局消息 ID | `BIGSERIAL` 每库独立会碰撞 → Snowflake / UUIDv7 / 中央号段分配 |
| 跨库查询 | 只允许按 conversationId 的单库查询；用户维度走读模型 |
| 迁移 | 每库独立迁移版本；先建新库 → 双写 → 回填 → 切读 → 停旧写 |
| 扩缩容 | 固定 64 逻辑分区，移动分区 = 逻辑复制 + 校验 + 切映射；不重新哈希 |
| 热点分区 | 单会话热点仍落单库；靠组提交 + 垂直扩；不做会话内子分片（破坏 seq 单调） |
| 备份 | 每库独立 PITR；跨库一致性快照需协调 |
| 事务 | 禁止跨库事务；跨库一致性用 Outbox/Saga（见 11） |

**分库方案对比**：

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **应用层固定分区映射** | 可控、无新组件、与现有 64 分区对齐 | 需自己实现路由/迁移 | **P3 首选** |
| Citus（PG 分布式扩展） | SQL 兼容、自动分片 | 运维复杂、版本绑定、跨片查询仍要设计 | 团队有 PG 专家再评估 |
| 引入 NewSQL（TiDB/OceanBase） | 自动分片、强一致 | 迁移成本高、延迟特征变化 | 不推荐当前阶段 |
| 消息专用存储（Cassandra/Scylla） | 写扩展强 | 多一套存储、跨存储一致性、查询能力弱 | 既有文档已评估“暂不做” |

### 3.6 高可用与备份

| 能力 | 方案 |
|---|---|
| 主库故障转移 | Patroni / repmgr + etcd；或云托管多可用区 |
| 同步复制 | 至少一个同步副本（`synchronous_commit=on` + `synchronous_standby_names`），保证 RPO=0 |
| 连接路由 | HAProxy/PgBouncer 指向当前主；应用只连代理 |
| 备份 | pgBackRest/WAL-G 全量 + WAL 归档；每日全量 + PITR |
| 恢复演练 | 每季度从备份恢复一次，校验 RTO/RPO |
| 大表 DDL | `CONCURRENTLY` 不适用于分区表 → 逐分区建索引后 `ATTACH`；用 expand-contract |

> `synchronous_commit=off` 能立刻提升吞吐，但已 ack 的消息在崩溃时可能丢最后几百毫秒，违反“落库即真相”。**不要用**；组提交用减少 fsync 次数拿收益，不牺牲持久性。

---

## 4. 容量模型

```
单库写上限 ≈ min(
  fsync 能力（组提交后每批一次）,
  CPU（每消息解析/索引维护）,
  连接池并发
)
```

| 阶段 | 单库/集群 | 说明 |
|---|---|---|
| 现状 | 2,800 msg/s | 连接池 32 + 3 次往返 |
| PgBouncer + autocommit | ~7,000 msg/s | 连接不再是瓶颈，单语句成本仍在 |
| 组提交 | 12,000–20,000 msg/s | 每批一次 fsync |
| 4 库分片 | 50,000–80,000 msg/s | 按会话分片，近线性 |
| 8 库 + 组提交 | 100,000+ msg/s | 受网络/CPU/运维复杂度约束 |

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 部署 PgBouncer（transaction pooling）双实例 | 无 | 8 副本 × 16 连接不越界 |
| 2 | pgx 关闭 prepared statement 缓存或启用 PgBouncer 支持 | 1 | 无 `prepared statement does not exist` |
| 3 | 加只读副本，配置 `PG_READONLY_URL` | 1 | 读 QPS 分流 ≥ 60%；复制延迟 < 1s |
| 4 | 读后写一致性保护 + 延迟熔断 | 3 | 发送者回看无缺失 |
| 5 | 查询治理：会话列表索引/分页、好友 trigram、管理端分页 | 无 | 慢查询 P99 < 100ms |
| 6 | `conversation_last_message` 读模型 | 04 outbox | 会话列表不再 `DISTINCT ON` |
| 7 | 分区→库映射 + 全局 ID + 双写迁移 | 6 | 分片后线性度 ≥ 0.8×N |
| 8 | Patroni/托管 HA + PITR | 1 | 主故障 60s 内切换，RPO=0 |

### 5.1 验收口径

- 连接：10 个应用副本经 PgBouncer，PG 后端连接 ≤ 100。
- 读：副本承接 ≥ 60% 读请求；复制延迟 P99 < 1s；超阈值自动回主。
- 写：组提交后单库 ≥ 12k msg/s；4 库 ≥ 50k msg/s。
- 故障：主库切换业务错误 < 0.5%，无消息丢失。
- 查询：无 > 500ms 的常规请求；管理端不拖垮主库。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| 单实例 PG | `docker/docker-compose.prod.yml:19-39` |
| 写池 32 / 读池 16 | `biz/internal/db/db.go:99-136` |
| 读池同库 | `biz/internal/db/db.go:49-65` |
| 连接预算 | `biz/internal/db/db.go:118-120` |
| 64 分区 | `biz/migrations/0007_messages_partition.up.sql:26-92` |
| 4 份索引 | `0007:102-105`、`0009:21-42`、`0010:10-11` |
| `user_conversations` 索引 | `0001_initial.up.sql:261` |
| 会话列表无分页 | `biz/internal/repo/chat.go:25-45` |
| `lastMessages` DISTINCT ON | `biz/internal/repo/chat.go:141-149` |
| 好友前导通配符 | `biz/internal/repo/friend.go:113-118` |
| 已读 COUNT | `biz/internal/service/read.go:124-131` |
| 管理端全表 | `biz/internal/repo/admin.go:186-217` |
| agent 独立 PG | `agent-server/docker/docker-compose.prod.yml:88-106` |

> 未验证项：PgBouncer 与 pgx 的 prepared statement 兼容性需在目标版本实测；Citus/NewSQL 的迁移成本未做 PoC，本文只给选型维度。
