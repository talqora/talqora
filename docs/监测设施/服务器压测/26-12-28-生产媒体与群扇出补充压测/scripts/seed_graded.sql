BEGIN;
INSERT INTO users (username, email, phone, password, nickname, avatar, bio, gender, status, last_seen, created_at, updated_at, is_admin, daily_cost_limit, ai_enabled, type)
SELECT 'lt_grade_' || g, 'lt_grade_' || g || '@probe.local', NULL, u.password, 'ltgrade' || g, '', '', u.gender, u.status, NULL, now(), now(), false, 0, false, 'user'
FROM users u CROSS JOIN generate_series(0, 1599) g
WHERE u.id = (SELECT min(id) FROM users)
ON CONFLICT (username) DO NOTHING;
CREATE TEMP TABLE g_idx AS
SELECT substring(username from '^lt_grade_([0-9]+)$')::int AS idx, id, username
FROM users WHERE username ~ '^lt_grade_[0-9]+$';
SELECT count(*) AS seeded_users, min(id), max(id) FROM g_idx;
-- 500-member fanout group (users 0..499)
INSERT INTO user_groups (id, name, owner_id, max_members, group_type)
SELECT 9000011, 'lt_grade_fanout_500', id, 500, 'private'::"GroupType" FROM g_idx WHERE idx=0
ON CONFLICT (id) DO NOTHING;
INSERT INTO group_members (group_id, user_id, role)
SELECT 9000011, id, CASE WHEN idx=0 THEN 'owner'::"MemberRole" ELSE 'member'::"MemberRole" END
FROM g_idx WHERE idx <= 499
ON CONFLICT (group_id, user_id) DO NOTHING;
-- 60 conference groups x16 (group 9000012+j -> users j*16..j*16+15)
INSERT INTO user_groups (id, name, owner_id, max_members, group_type)
SELECT 9000012 + j, 'lt_grade_conf_' || j, m.id, 500, 'private'::"GroupType"
FROM generate_series(0,59) j JOIN g_idx m ON m.idx = j*16
ON CONFLICT (id) DO NOTHING;
INSERT INTO group_members (group_id, user_id, role)
SELECT 9000012 + (idx / 16), id,
       CASE WHEN idx % 16 = 0 THEN 'owner'::"MemberRole" ELSE 'member'::"MemberRole" END
FROM g_idx WHERE idx BETWEEN 0 AND 959
ON CONFLICT (group_id, user_id) DO NOTHING;
-- conversations for all synthetic groups
INSERT INTO conversations (id, conv_type, title)
SELECT 'group_' || id, 'group', name FROM user_groups WHERE id BETWEEN 9000011 AND 9000071
ON CONFLICT (id) DO NOTHING;
INSERT INTO user_conversations (user_id, conversation_id)
SELECT gm.user_id, 'group_' || gm.group_id
FROM group_members gm
WHERE gm.group_id BETWEEN 9000011 AND 9000071
ON CONFLICT (user_id, conversation_id) DO NOTHING;
COMMIT;
SELECT (SELECT count(*) FROM users WHERE username ~ '^lt_grade_[0-9]+$') AS users,
       (SELECT count(*) FROM user_groups WHERE id BETWEEN 9000011 AND 9000071) AS groups,
       (SELECT count(*) FROM group_members WHERE group_id BETWEEN 9000011 AND 9000071) AS members,
       (SELECT count(*) FROM conversations WHERE id LIKE 'group_90000%') AS convs,
       (SELECT count(*) FROM user_conversations WHERE conversation_id LIKE 'group_90000%') AS uconv;
