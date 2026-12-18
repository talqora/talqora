-- 全量群消息 outbox:与消息落库同事务写入,供 agent-server 全量覆盖流水线消费
CREATE TABLE IF NOT EXISTS message_outbox (
    id BIGSERIAL PRIMARY KEY,
    event_id UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    server_msg_id BIGINT NOT NULL,
    op TEXT NOT NULL,
    version INT NOT NULL DEFAULT 1,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ,
    UNIQUE (conversation_id, server_msg_id, op, version)
);

CREATE INDEX IF NOT EXISTS ix_message_outbox_unpublished
    ON message_outbox (id) WHERE published_at IS NULL;
