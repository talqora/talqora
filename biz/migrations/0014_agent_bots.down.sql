-- 0014_agent_bots 回滚:删除开关薄表与 bot 类型列(均为加法,可安全回退)。
DROP TABLE IF EXISTS "user_agent_switches";
DROP INDEX IF EXISTS "users_bot_group_id_idx";
ALTER TABLE "users" DROP COLUMN IF EXISTS "bot_group_id";
ALTER TABLE "users" DROP COLUMN IF EXISTS "type";
