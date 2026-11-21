-- 索引瘦身(方向 H,报告 §5.5):messages 每次 INSERT 都要维护每个索引。
-- 0007 建了 4 个,加上 0009 的唯一索引共 5 份维护成本。
--
--  - idx_messages_conv_ts(conversation_id, timestamp DESC):
--    唯一消费方是 AllMessages(无 limit 全量升序),该路径已在「问题03」移除
--    (默认走 seq DESC 分页 + 反转为升序),故不再需要;
--  - idx_messages_sender_ts(sender_id, timestamp DESC):全仓无消费方。
--
-- 保留:idx_messages_conv_seq(/sync 增量补拉、分页) 与 uq_messages_conv_seq(正确性兜底)。
DROP INDEX IF EXISTS idx_messages_conv_ts;
DROP INDEX IF EXISTS idx_messages_sender_ts;
