-- 0016_cleanup_legacy_group_bots: 清理旧群助手遗留的 bot 账号与群成员脏数据
--
-- 背景:旧实现「每群一个群助手」会为每个群创建 users(type='bot', username='agent_bot_<gid>',
-- nickname='群助手') 并写入 group_members。0014 加了相关列,0015 删除了旧列/旧开关表,
-- 但没有清理旧 bot 账号与群成员关系,导致群资料成员网格中仍长期显示「群助手」Agent 成员。
--
-- 清理范围严格限定:
--   1) users.type='bot' 且 username LIKE 'agent_bot_%' (旧群助手命名;新用户自建 Agent 账号
--      名为 agent_user_<...> 且必有 agent_accounts 映射);
--   2) 不在 agent_accounts 中有映射(避免误删新模型 Agent)。
-- 采用与 agent_account 注销一致的软删:删 group_members 关系 + users.status='deleted',
-- 保留 users 行以兼容历史消息 sender_id 外键/展示。

DELETE FROM "group_members" gm
USING "users" u
WHERE gm."user_id" = u."id"
  AND u."type" = 'bot'
  AND u."username" LIKE 'agent_bot_%'
  AND NOT EXISTS (
      SELECT 1 FROM "agent_accounts" aa WHERE aa."user_id" = u."id"
  );

UPDATE "users" u
SET "status" = 'deleted',
    "updated_at" = CURRENT_TIMESTAMP
WHERE u."type" = 'bot'
  AND u."username" LIKE 'agent_bot_%'
  AND u."status" <> 'deleted'
  AND NOT EXISTS (
      SELECT 1 FROM "agent_accounts" aa WHERE aa."user_id" = u."id"
  );
