-- 回滚只删唯一索引;存量 seq 重排是单向的(向下无法还原原始编号,且没有必要:
-- seq 只要求会话内单调,重排后的值仍然单调)。
DROP INDEX IF EXISTS uq_messages_conv_seq;
