package service

import (
	"context"

	"github.com/our-chat/biz/internal/db"
)

// agent_assistant.go:S6 主动引擎的提醒通道——全局「Agent 助手」bot。
//
// 与官方账号 10301(涂将)同模式:固定 id 的机器账号,type='bot' 但无
// bot_group_id(区别于群助手,权限圈是「任意用户与它的单聊会话」)。
// 提醒消息以它身份发到 single_10302_<uid>,用户会话列表自然出现该会话。

// AgentAssistantID 全局 Agent 助手 bot 的固定 id(与 10301 官方账号同段)。
const AgentAssistantID int64 = 10302

// AgentAssistantUsername 助手的 username(不可登录,仅内部标识)。
const AgentAssistantUsername = "agent_assistant"

// SeedAgentAssistant 启动时确保助手 bot 存在(id 固定 10302;幂等)。
// 密码为随机 bcrypt 占位:登录/搜索已按 type='bot' 过滤,不可登录。
func SeedAgentAssistant(ctx context.Context) error {
	pw, err := HashPassword(newUUID())
	if err != nil {
		return err
	}
	if _, err := db.PG().Exec(ctx, `
		INSERT INTO users (id, username, password, nickname, status, type)
		VALUES ($1, $2, $3, 'Agent助手', 'offline', 'bot')
		ON CONFLICT (id) DO NOTHING`,
		AgentAssistantID, AgentAssistantUsername, pw); err != nil {
		return err
	}
	// 防撞号:后续自增 id 从 10302 之后继续(同 0008 官方账号的哨兵约定)
	_, err = db.PG().Exec(ctx,
		`SELECT setval('users_id_seq', GREATEST((SELECT MAX(id) FROM users), 10302))`)
	return err
}

// AssistantConvID 助手与某用户的单聊会话 id(single_<小>_<大>,与 SingleConvID 同约定)。
func AssistantConvID(userID int64) string {
	return SingleConvID(AgentAssistantID, userID)
}
