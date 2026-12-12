-- 0014_agent_bots:Agent 深度融合 S1 底座(users 加 bot 类型 + agent-server 开关同步薄表)
--
-- 1) users.type:区分真实用户与机器账号(user/bot),默认 'user' 存量行不变;
-- 2) users.bot_group_id:type='bot' 时指向所属群(每群一个 bot,身份设计见
--    docs/技术方案/Agent服务/数字替身 方案 §3.4);
-- 3) user_agent_switches:agent-server 经内部端点同步过来的用户开关薄表,事件派发器
--    据此决定是否推送 user_mentioned / message_created 事件(默认全关,零成本)。

ALTER TABLE "users" ADD COLUMN "type" VARCHAR(16) NOT NULL DEFAULT 'user';
ALTER TABLE "users" ADD COLUMN "bot_group_id" BIGINT;

CREATE INDEX "users_bot_group_id_idx" ON "users"("bot_group_id");

COMMENT ON COLUMN "users"."type" IS '账号类型:user(真实用户)/bot(群助手机器账号)';
COMMENT ON COLUMN "users"."bot_group_id" IS 'type=bot 时所属群 id(每群一个 bot)';

CREATE TABLE "user_agent_switches" (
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
