-- 回滚:按 0007 的定义重建两个索引(分区主表建,自动传播到各分区)。
CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages ("conversation_id", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_ts ON messages ("sender_id", "timestamp" DESC);
