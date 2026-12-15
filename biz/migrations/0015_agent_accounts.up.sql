-- 0015_agent_accounts:用户自建 Agent 的 biz 身份映射(新模型,不做兼容迁移)
--
-- 1) agent_accounts:agent_id(agent-server 权威主键) ↔ bot 用户(users.id) ↔ 所有者,
--    是 biz 侧判定「谁拥有该 Agent / 邀请权限」的唯一依据;
--    一个 Agent 对应一个 type='bot' 用户,可加入多个群(权限只看 group_members);
-- 2) 删除旧群助手专用列 users.bot_group_id(连同索引)与旧用户开关薄表
--    user_agent_switches(主动引擎/聊天索引已整体删除,不再有按用户维度的 agent 开关)。

CREATE TABLE "agent_accounts" (
    "agent_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "owner_user_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_accounts_pkey" PRIMARY KEY ("agent_id"),
    CONSTRAINT "agent_accounts_user_id_key" UNIQUE ("user_id"),
    CONSTRAINT "agent_accounts_user_id_fkey" FOREIGN KEY ("user_id")
        REFERENCES "users"("id"),
    CONSTRAINT "agent_accounts_owner_user_id_fkey" FOREIGN KEY ("owner_user_id")
        REFERENCES "users"("id")
);

CREATE INDEX "agent_accounts_owner_user_id_idx" ON "agent_accounts"("owner_user_id");

COMMENT ON TABLE "agent_accounts" IS '用户自建 Agent 的 biz bot 账号映射:agent_id ↔ bot 用户 ↔ 所有者';
COMMENT ON COLUMN "agent_accounts"."agent_id" IS 'agent-server 侧 agents.id(provision 幂等键)';
COMMENT ON COLUMN "agent_accounts"."user_id" IS 'Agent 的 biz bot 用户(users.type=bot)';
COMMENT ON COLUMN "agent_accounts"."owner_user_id" IS 'Agent 所有者(真实用户)';

DROP TABLE IF EXISTS "user_agent_switches";
DROP INDEX IF EXISTS "users_bot_group_id_idx";
ALTER TABLE "users" DROP COLUMN IF EXISTS "bot_group_id";
