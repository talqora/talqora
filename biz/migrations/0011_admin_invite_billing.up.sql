-- 0011_admin_invite_billing:管理员标记 + 邀请码注册 + 每日 token 计费额度
-- 需求:注册必须邀请码;管理员页面(邀请码管理/token 管理);每账号每日 AI 费用限额。

-- 1) users:管理员标记 + 每日费用限额(0 = 不限额,正数 = 限额)
ALTER TABLE "users" ADD COLUMN "is_admin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "daily_cost_limit" NUMERIC(18,6) NOT NULL DEFAULT 0;

-- 2) 邀请码表:管理员一键生成;注册时校验成功后原子标记为 used(废弃)
CREATE TABLE "invite_codes" (
    "id" BIGSERIAL NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'active',
    "created_by" BIGINT,
    "used_by" BIGINT,
    "created_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_at" TIMESTAMPTZ(0),

    CONSTRAINT "invite_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invite_codes_code_key" ON "invite_codes"("code");
CREATE INDEX "invite_codes_status_idx" ON "invite_codes"("status", "created_at" DESC);

-- 3) 每日 token 用量(按 (user_id, 日期) 聚合;费用 = tokens × 单价,单价由 biz 侧配置)
CREATE TABLE "token_usage_daily" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "usage_date" DATE NOT NULL DEFAULT CURRENT_DATE,
    "prompt_tokens" BIGINT NOT NULL DEFAULT 0,
    "completion_tokens" BIGINT NOT NULL DEFAULT 0,
    "cost" NUMERIC(18,6) NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "token_usage_daily_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "token_usage_daily_user_date_key" UNIQUE ("user_id", "usage_date")
);

CREATE INDEX "token_usage_daily_date_idx" ON "token_usage_daily"("usage_date");
