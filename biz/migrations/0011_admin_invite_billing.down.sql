DROP TABLE IF EXISTS "token_usage_daily";
DROP TABLE IF EXISTS "invite_codes";
ALTER TABLE "users" DROP COLUMN IF EXISTS "is_admin";
ALTER TABLE "users" DROP COLUMN IF EXISTS "daily_cost_limit";
