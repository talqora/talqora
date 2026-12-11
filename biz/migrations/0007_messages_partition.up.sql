-- messages 分区设计(0007)
--
-- 一、目标:分区买的是"维护性",不是"写入吞吐"
--   - 单表膨胀后,建索引/VACUUM/归档都要整表处理;分区后可以按分区做,粒度更小、锁更短;
--   - 等值查询能裁剪到单个分区,扫描量和索引高度都下降(会话列表 lastMessages 实测约 11 倍);
--   - 为未来"分区 → 物理库"的分库铺路:64 个逻辑分片可直接映射到 2/4 个 PG 实例。
--   明确不解决:同一会话的写入热点(同会话仍落同一分区),也不会右移系统吞吐拐点。
--   写入吞吐由发号、事务形态、连接池决定,不要指望加分区解决——实测 2800 msg/s 拐点未变。
--
-- 二、分区键为什么是 conversation_id
--   消息的读模式几乎都带会话 ID:历史分页、增量补拉、取会话最新一条。按它哈希能把
--   "同一会话的消息"聚在同一分区,等值查询稳定裁剪;按时间分会让"某会话最新一条"扫遍
--   所有分区;按 sender_id 分则根本无法按会话读。
--   查询纪律:访问 messages 的 SQL 必须带 conversation_id(等值或 ANY),否则退化成
--   64 个分区全扫。当前只有三处访问:分页、/sync 增量、lastMessages。
--
-- 三、为什么是 64 个分区
--   分区数在"单分区别太大"与"跨分区查询别太贵"之间折中:太少,单分区仍会膨胀;
--   太多,每次跨分区查询的 Append/规划开销线性上升(64 已经是跨会话查询的成本上限)。
--   哈希取模 64 也便于未来按 partition_id % N 映射到多个物理库。
--
-- 四、schema 的硬约束(不是设计选择,是 PG 规定)
--   - 唯一约束/主键必须包含分区键,所以主键是 (id, conversation_id);
--     id 仍由分区表共享的 BIGSERIAL 序列产生,全局唯一。
--   - 在分区主表上 CREATE INDEX 会自动传播到各分区;但 CREATE INDEX CONCURRENTLY /
--     DROP INDEX CONCURRENTLY 不支持分区表——线上建索引要逐分区 CONCURRENTLY 建子索引,
--     再 ALTER INDEX ... ATTACH PARTITION(父子索引列/顺序/操作符类/谓词必须完全一致)。
--   - INSERT 必须提供 conversation_id(路由键),否则 PG 无法 tuple routing,直接报错。
--
-- 五、迁移步骤与可回滚
--   建分区表 → 建 64 分区 → 旧索引改名释放名字 → 建索引 → 回填 → 序列对齐 →
--   同事务原子 RENAME 切换 → 旧表保留一个周期(down 可切回)。
--   实测:359 万行回填 + 原子切换;切换后 lastMessages 约 11 倍。
--
-- 六、这是原生声明式分区,不是应用层分表
--   应用层分表要自己维护"表名路由"和跨表查询;这里 SQL 仍然写 messages,
--   由 PG 根据 conversation_id 完成 tuple routing(写)与分区裁剪(读),业务代码零改动。
--   代价是分区键/分区数被 schema 锁死:改分区键要整表重写,新增分区要 DDL。
--   何时才需要应用层分表/路由:① 跨物理实例(分库,最主要理由);② 数据库原生分区
--   能力不足或需要跨引擎可移植;③ 租户级强隔离(独立备份/配额)。仅"单实例 + PG +
--   按会话拆数据"这一场景,原生分区在裁剪、全局索引、运维上都更好,不需要应用层分表。
--   未来单实例写带宽见顶时,再在"分区 → 物理库"这一层加应用层路由;64 个逻辑分区
--   就是天然的分片单元。

-- 1) 分区表(与 0001_initial messages 同结构,主键含分区键)
CREATE TABLE messages_partitioned (
    "id" BIGSERIAL NOT NULL,
    "conversation_id" VARCHAR(100) NOT NULL,
    "sender_id" BIGINT NOT NULL,
    "content" TEXT NOT NULL,
    "type" VARCHAR(32) NOT NULL DEFAULT 'text',
    "status" VARCHAR(32) NOT NULL DEFAULT 'sent',
    "mentions" JSONB NOT NULL DEFAULT '[]',
    "is_edited" BOOLEAN NOT NULL DEFAULT false,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,
    "extra" JSONB NOT NULL DEFAULT '{}',
    "file_info" JSONB NOT NULL DEFAULT '{}',
    "edit_history" JSONB NOT NULL DEFAULT '[]',
    "timestamp" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "client_msg_id" VARCHAR(64),
    "seq" BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY ("id", "conversation_id")
) PARTITION BY HASH (conversation_id);

-- 2) 64 个分区
CREATE TABLE messages_p00 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 0);
CREATE TABLE messages_p01 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 1);
CREATE TABLE messages_p02 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 2);
CREATE TABLE messages_p03 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 3);
CREATE TABLE messages_p04 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 4);
CREATE TABLE messages_p05 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 5);
CREATE TABLE messages_p06 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 6);
CREATE TABLE messages_p07 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 7);
CREATE TABLE messages_p08 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 8);
CREATE TABLE messages_p09 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 9);
CREATE TABLE messages_p10 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 10);
CREATE TABLE messages_p11 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 11);
CREATE TABLE messages_p12 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 12);
CREATE TABLE messages_p13 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 13);
CREATE TABLE messages_p14 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 14);
CREATE TABLE messages_p15 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 15);
CREATE TABLE messages_p16 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 16);
CREATE TABLE messages_p17 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 17);
CREATE TABLE messages_p18 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 18);
CREATE TABLE messages_p19 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 19);
CREATE TABLE messages_p20 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 20);
CREATE TABLE messages_p21 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 21);
CREATE TABLE messages_p22 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 22);
CREATE TABLE messages_p23 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 23);
CREATE TABLE messages_p24 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 24);
CREATE TABLE messages_p25 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 25);
CREATE TABLE messages_p26 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 26);
CREATE TABLE messages_p27 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 27);
CREATE TABLE messages_p28 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 28);
CREATE TABLE messages_p29 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 29);
CREATE TABLE messages_p30 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 30);
CREATE TABLE messages_p31 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 31);
CREATE TABLE messages_p32 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 32);
CREATE TABLE messages_p33 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 33);
CREATE TABLE messages_p34 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 34);
CREATE TABLE messages_p35 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 35);
CREATE TABLE messages_p36 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 36);
CREATE TABLE messages_p37 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 37);
CREATE TABLE messages_p38 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 38);
CREATE TABLE messages_p39 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 39);
CREATE TABLE messages_p40 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 40);
CREATE TABLE messages_p41 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 41);
CREATE TABLE messages_p42 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 42);
CREATE TABLE messages_p43 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 43);
CREATE TABLE messages_p44 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 44);
CREATE TABLE messages_p45 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 45);
CREATE TABLE messages_p46 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 46);
CREATE TABLE messages_p47 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 47);
CREATE TABLE messages_p48 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 48);
CREATE TABLE messages_p49 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 49);
CREATE TABLE messages_p50 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 50);
CREATE TABLE messages_p51 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 51);
CREATE TABLE messages_p52 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 52);
CREATE TABLE messages_p53 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 53);
CREATE TABLE messages_p54 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 54);
CREATE TABLE messages_p55 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 55);
CREATE TABLE messages_p56 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 56);
CREATE TABLE messages_p57 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 57);
CREATE TABLE messages_p58 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 58);
CREATE TABLE messages_p59 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 59);
CREATE TABLE messages_p60 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 60);
CREATE TABLE messages_p61 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 61);
CREATE TABLE messages_p62 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 62);
CREATE TABLE messages_p63 PARTITION OF messages_partitioned FOR VALUES WITH (MODULUS 64, REMAINDER 63);

-- 3) 释放旧索引名(索引名 schema 级唯一,旧表 rename 不会带走索引名;
--    切换前把旧索引改挂 legacy 前缀,分区表才能复用原名称)
ALTER INDEX "idx_messages_conv_seq" RENAME TO "idx_messages_legacy_conv_seq";
ALTER INDEX "idx_messages_conv_ts" RENAME TO "idx_messages_legacy_conv_ts";
ALTER INDEX "idx_messages_sender_ts" RENAME TO "idx_messages_legacy_sender_ts";
ALTER INDEX "uniq_msg_idem" RENAME TO "uniq_msg_idem_legacy";

-- 4) 索引(分区主表建,自动传播到各分区;名称与 0001/0002 一致)
--
-- 后续变更(0010):idx_messages_conv_ts 与 idx_messages_sender_ts 已被删除。
--   - conv_ts 的唯一消费方是"无 limit 全量升序"接口,该路径已改为 seq 分页;
--   - sender_ts 全仓无消费方。
-- 每条 INSERT 因此少维护两棵 B-tree,实测释放 172.3 MiB 索引空间;
-- 性能差异(0.3~1.4%)低于测量分辨率,收益记为"降低写放大与维护面",不声称吞吐提升。
CREATE INDEX "idx_messages_conv_seq" ON messages_partitioned("conversation_id", "seq" DESC);
CREATE INDEX "idx_messages_conv_ts" ON messages_partitioned("conversation_id", "timestamp" DESC);
CREATE INDEX "idx_messages_sender_ts" ON messages_partitioned("sender_id", "timestamp" DESC);
CREATE UNIQUE INDEX "uniq_msg_idem" ON messages_partitioned("conversation_id", "sender_id", "client_msg_id");

-- 5) 回填存量(一次性 INSERT SELECT;开发库百万行级,数分钟量级)
INSERT INTO messages_partitioned (
    id, conversation_id, sender_id, content, type, status, mentions, is_edited, is_deleted,
    extra, file_info, edit_history, timestamp, created_at, updated_at, client_msg_id, seq
)
SELECT id, conversation_id, sender_id, content, type, status, mentions, is_edited, is_deleted,
    extra, file_info, edit_history, timestamp, created_at, updated_at, client_msg_id, seq
FROM messages;

-- 6) 序列对齐(新表 BIGSERIAL 独立序列)
SELECT setval(pg_get_serial_sequence('messages_partitioned', 'id'), COALESCE((SELECT max(id) FROM messages), 1));

-- 7) 原子切换(同事务;旧表保留供 down 回滚,运维确认稳定后手动清理)
ALTER TABLE messages RENAME TO messages_legacy;
ALTER TABLE messages_partitioned RENAME TO messages;
