-- 0013:注册不再强制邀请码;新注册账号默认无 AI 使用权限。
--
-- 用独立开关表达「是否允许使用 AI」,而不是复用 daily_cost_limit:
-- daily_cost_limit = 0 的既有语义是「不限额」,若把它改解读成「无额度」,会让存量账号
-- 在升级瞬间集体失去 AI 能力。这里约定:
--   ai_enabled = true  + daily_cost_limit = 0  → 不限额度(存量账号原行为)
--   ai_enabled = true  + daily_cost_limit > 0  → 每日限额
--   ai_enabled = false                          → 不允许调用 AI(新注册默认)
--
-- 先带 DEFAULT true 加列(PG 11+ 只记录缺省值,不重写表),再把列默认值改成 false:
-- 存量行保持 true,此后 INSERT 不显式赋值时得到 false。
ALTER TABLE "users" ADD COLUMN "ai_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "users" ALTER COLUMN "ai_enabled" SET DEFAULT false;

COMMENT ON COLUMN "users"."ai_enabled" IS '是否允许使用 AI 功能;新注册账号默认 false,由管理员在 Token 管理页开通';
