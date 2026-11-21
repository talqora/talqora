-- seq 唯一约束(26-11-15 报告问题 01 / 方案 A:安全网)
--
-- 背景:messages 只有 PRIMARY KEY (id, conversation_id),没有任何约束拦得住重复的
-- (conversation_id, seq),于是发号器误判写下的 21 万组重号静默入库,直到有人主动
-- 跑聚合查询才发现。本迁移做两件事:
--   1) 确定性清洗存量重复:每组保留 id 最小那条的 seq,其余按 id 顺序重排到该会话
--      max(seq) 之后(seq 只需单调,不需连续;跳号无害);
--   2) 建唯一索引 uq_messages_conv_seq,把"静默重号"变成显式 23505。
--
-- 执行顺序(必须遵守):
--   a. 先发布带「撞 23505 换号重试 + RecoverSeqKey」的代码(message.go);
--   b. 再执行本迁移(阻塞式建索引,须在维护窗口;分区表不支持 CREATE INDEX CONCURRENTLY);
--   c. 执行后建议清掉 Redis 的 conv:seq:* 键(SCAN + DEL),让每个会话首次取号走
--      「GREATEST(next_seq, max(seq)) + SEQ_LOAD_MARGIN」装载,避免与本次重排出的
--      高位 seq 相撞(即使不清,冲突重试也会自愈,只是多一次 23505)。
--
-- 注意:清洗会改变部分历史消息的 seq(只向上追加),客户端若按 lastSyncedSeq 差值
-- 计算未读,可能出现一次性"未读暴增",需在维护窗口公告并让客户端全量同步一次。

-- 1) 清洗:重复组内 rn > 1 的行重排到该会话 base 之后
WITH dup AS (
    SELECT id, conversation_id, seq,
           row_number() OVER (PARTITION BY conversation_id, seq ORDER BY id) AS rn
    FROM messages
), mx AS (
    SELECT conversation_id, max(seq) AS base FROM messages GROUP BY 1
), renum AS (
    SELECT d.id,
           m.base + row_number() OVER (PARTITION BY d.conversation_id ORDER BY d.id) AS new_seq
    FROM dup d
    JOIN mx m USING (conversation_id)
    WHERE d.rn > 1
)
UPDATE messages m
SET seq = r.new_seq
FROM renum r
WHERE m.id = r.id;

-- 2) 唯一索引:列必须包含分区键 conversation_id(已在列内)
--    父表建索引会自动传播到 64 个分区;子索引名由 PG 自动生成,故代码侧按
--    「23505 且约束名不含 idem」识别 seq 冲突,而不是精确匹配本索引名。
CREATE UNIQUE INDEX uq_messages_conv_seq ON messages (conversation_id, seq);
