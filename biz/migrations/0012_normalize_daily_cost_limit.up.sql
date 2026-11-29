-- 0012:归一化每日费用限额列(0 = 不限额)。
-- 背景:0011 早期版本(daily_cost_limit 可空且无默认)已应用到部分环境(如现网),
-- golang-migrate 不会重跑已应用版本;这里把列统一改成 NOT NULL DEFAULT 0,
-- 并把历史 NULL 合并为 0。对新环境是幂等 no-op。
UPDATE "users" SET "daily_cost_limit" = 0 WHERE "daily_cost_limit" IS NULL;
ALTER TABLE "users" ALTER COLUMN "daily_cost_limit" SET DEFAULT 0;
ALTER TABLE "users" ALTER COLUMN "daily_cost_limit" SET NOT NULL;
