-- 0015_agent_accounts 回滚:删除 agent_accounts,恢复 0014 的旧列与旧开关表。
DROP TABLE IF EXISTS "agent_accounts";

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bot_group_id" BIGINT;
CREATE INDEX IF NOT EXISTS "users_bot_group_id_idx" ON "users"("bot_group_id");
COMMENT ON COLUMN "users"."bot_group_id" IS 'type=bot 时所属群 id(每群一个 bot)';

CREATE TABLE IF NOT EXISTS "user_agent_switches" (
    "user_id" BIGINT NOT NULL,
    "proactive_enabled" BOOLEAN NOT NULL DEFAULT false,
    "chat_index_enabled" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_agent_switches_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "user_agent_switches_user_id_fkey" FOREIGN KEY ("user_id")
        REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMENT ON COLUMN "user_agent_switches"."proactive_enabled" IS '主动感知开关:有人 @ 该用户时推 user_mentioned 事件';
COMMENT ON COLUMN "user_agent_switches"."chat_index_enabled" IS '聊天索引开关:其参与会话的消息推 message_created 事件';
