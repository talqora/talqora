// admin.go:管理域数据访问——邀请码(生成/列表/注册时消费)、每日 token 用量、用户额度、管理员账号 seed。
package repo

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/our-chat/biz/internal/db"
)

// 邀请码消费/校验的错误哨兵(注册链路据此返回 400 细分文案)。
var (
	ErrInviteNotFound = errors.New("invite not found")
	ErrInviteUsed     = errors.New("invite used")
)

// InviteCodeRow 邀请码行(列表输出用)。
type InviteCodeRow struct {
	ID        int64
	Code      string
	Status    string
	CreatedBy *int64
	UsedBy    *int64
	CreatedAt time.Time
	UsedAt    *time.Time
}

// UserUsageRow 管理员 token 管理页的用户行:资料 + 额度 + 今日/累计用量。
type UserUsageRow struct {
	ID                    int64
	Username              string
	Email                 *string
	IsAdmin               bool
	AIEnabled             bool     // 是否允许使用 AI(新注册默认 false)
	DailyCostLimit        *float64 // 0 = 不限额,正数 = 限额
	TodayPromptTokens     int64
	TodayCompletionTokens int64
	TodayCost             float64
	TotalPromptTokens     int64
	TotalCompletionTokens int64
	TotalCost             float64
	CreatedAt             time.Time
}

// UserBillingState 用户的 AI 计费状态(额度校验用)。
type UserBillingState struct {
	AIEnabled      bool
	DailyCostLimit *float64 // 0 = 不限额,正数 = 限额
}

// DailyUsage 某用户某天的用量快照。
type DailyUsage struct {
	PromptTokens     int64
	CompletionTokens int64
	Cost             float64
}

// AdminRepo 管理域写路径与查询。
type AdminRepo interface {
	// CreateInviteCode 落库一个 active 邀请码。
	CreateInviteCode(ctx context.Context, code string, createdBy int64) (InviteCodeRow, error)
	// ListInviteCodes 按状态(空=全部)分页查邀请码。
	ListInviteCodes(ctx context.Context, status string, limit, offset int) ([]InviteCodeRow, int64, error)
	// RegisterWithInviteCode 事务内:原子占用邀请码 + 创建用户(防并发复用同一邀请码)。
	RegisterWithInviteCode(ctx context.Context, code string, in NewUser) (CreatedUser, error)
	// ListUsersWithUsage 全量用户 + 今日/累计用量。
	ListUsersWithUsage(ctx context.Context) ([]UserUsageRow, error)
	// SetDailyCostLimit 设置用户每日费用限额(0 = 不限额),并同时开通 AI 使用权限。
	SetDailyCostLimit(ctx context.Context, userID int64, limit *float64) error
	// SetUserAIEnabled 开通/禁用用户的 AI 使用权限。
	SetUserAIEnabled(ctx context.Context, userID int64, enabled bool) error
	// GetUserBillingState 读用户的 AI 开关与每日限额(用户不存在返回 nil)。
	GetUserBillingState(ctx context.Context, userID int64) (*UserBillingState, error)
	// UpsertUsage 把本次用量累加进今日行,返回累加后的今日用量。
	UpsertUsage(ctx context.Context, userID int64, promptTokens, completionTokens int64, cost float64) (DailyUsage, error)
	// GetDailyUsage 读今日用量(无记录返回 0 值,nil)。
	GetDailyUsage(ctx context.Context, userID int64) (*DailyUsage, error)
	// UpsertAdminAccount seed/更新管理员账号(用户名唯一冲突时重设密码并置管理员标记)。
	UpsertAdminAccount(ctx context.Context, username, passwordHash string) error
}

type adminRepo struct{}

func NewAdminRepo() AdminRepo { return adminRepo{} }

func (adminRepo) CreateInviteCode(ctx context.Context, code string, createdBy int64) (InviteCodeRow, error) {
	var r InviteCodeRow
	err := db.PG().QueryRow(ctx, `
		INSERT INTO invite_codes (code, status, created_by)
		VALUES ($1, 'active', $2)
		RETURNING id, code, status, created_by, used_by, created_at, used_at`,
		code, createdBy,
	).Scan(&r.ID, &r.Code, &r.Status, &r.CreatedBy, &r.UsedBy, &r.CreatedAt, &r.UsedAt)
	if isUniqueViolation(err) {
		return InviteCodeRow{}, ErrConflict
	}
	return r, err
}

func (adminRepo) ListInviteCodes(ctx context.Context, status string, limit, offset int) ([]InviteCodeRow, int64, error) {
	where := ""
	args := []any{}
	if status != "" {
		where = "WHERE status = $1"
		args = append(args, status)
	}
	var total int64
	if err := db.RO().QueryRow(ctx, "SELECT count(*) FROM invite_codes "+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, limit, offset)
	rows, err := db.RO().Query(ctx, `
		SELECT id, code, status, created_by, used_by, created_at, used_at
		FROM invite_codes `+where+`
		ORDER BY id DESC
		LIMIT $`+itoa(len(args)-1)+` OFFSET $`+itoa(len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []InviteCodeRow{}
	for rows.Next() {
		var r InviteCodeRow
		if err := rows.Scan(&r.ID, &r.Code, &r.Status, &r.CreatedBy, &r.UsedBy, &r.CreatedAt, &r.UsedAt); err != nil {
			return nil, 0, err
		}
		out = append(out, r)
	}
	return out, total, rows.Err()
}

// RegisterWithInviteCode 邀请码消费 + 用户创建的原子事务:
// 1) UPDATE ... WHERE status='active' 行锁式占用(并发下同一邀请码只有一个事务能拿到行);
// 2) 创建用户;3) 回填 used_by/used_at。任一步失败整体回滚。
func (adminRepo) RegisterWithInviteCode(ctx context.Context, code string, in NewUser) (CreatedUser, error) {
	tx, err := db.PG().Begin(ctx)
	if err != nil {
		return CreatedUser{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var inviteID int64
	err = tx.QueryRow(ctx, `
		UPDATE invite_codes SET status = 'used'
		WHERE code = $1 AND status = 'active'
		RETURNING id`, code).Scan(&inviteID)
	if errors.Is(err, pgx.ErrNoRows) {
		// 区分:不存在 or 已使用(文案不同)
		var s string
		if serr := tx.QueryRow(ctx, "SELECT status FROM invite_codes WHERE code = $1", code).Scan(&s); serr == nil {
			return CreatedUser{}, ErrInviteUsed
		}
		return CreatedUser{}, ErrInviteNotFound
	}
	if err != nil {
		return CreatedUser{}, err
	}

	var u CreatedUser
	err = tx.QueryRow(ctx, `
		INSERT INTO users (username, email, phone, password, nickname, avatar, bio, status, last_seen)
		VALUES ($1, $2, $3, $4, $5, $6, $7, 'online', now())
		RETURNING id, username, email, phone, status, created_at`,
		in.Username, in.Email, in.Phone, in.Password, in.Nickname, in.Avatar, in.Bio,
	).Scan(&u.ID, &u.Username, &u.Email, &u.Phone, &u.Status, &u.CreatedAt)
	if isUniqueViolation(err) {
		return CreatedUser{}, ErrConflict
	}
	if err != nil {
		return CreatedUser{}, err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE invite_codes SET used_by = $1, used_at = now() WHERE id = $2`, u.ID, inviteID); err != nil {
		return CreatedUser{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CreatedUser{}, err
	}
	return u, nil
}

func (adminRepo) ListUsersWithUsage(ctx context.Context) ([]UserUsageRow, error) {
	rows, err := db.RO().Query(ctx, `
		SELECT u.id, u.username, u.email, u.is_admin, u.ai_enabled, u.daily_cost_limit,
		       COALESCE(t.prompt_tokens, 0), COALESCE(t.completion_tokens, 0), COALESCE(t.cost, 0),
		       COALESCE(tot.tp, 0), COALESCE(tot.tc, 0), COALESCE(tot.cost, 0),
		       u.created_at
		FROM users u
		LEFT JOIN token_usage_daily t ON t.user_id = u.id AND t.usage_date = CURRENT_DATE
		LEFT JOIN (
			SELECT user_id, SUM(prompt_tokens) AS tp, SUM(completion_tokens) AS tc, SUM(cost) AS cost
			FROM token_usage_daily GROUP BY user_id
		) tot ON tot.user_id = u.id
		WHERE u.status <> 'deleted'
		ORDER BY COALESCE(tot.cost, 0) DESC, u.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []UserUsageRow{}
	for rows.Next() {
		var r UserUsageRow
		if err := rows.Scan(&r.ID, &r.Username, &r.Email, &r.IsAdmin, &r.AIEnabled, &r.DailyCostLimit,
			&r.TodayPromptTokens, &r.TodayCompletionTokens, &r.TodayCost,
			&r.TotalPromptTokens, &r.TotalCompletionTokens, &r.TotalCost, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// SetDailyCostLimit 设置每日限额并同时开通 AI:
// 管理员显式给某个账号设额度,即视为授权该账号使用 AI。
func (adminRepo) SetDailyCostLimit(ctx context.Context, userID int64, limit *float64) error {
	_, err := db.PG().Exec(ctx,
		"UPDATE users SET daily_cost_limit = $2, ai_enabled = true WHERE id = $1", userID, limit)
	return err
}

func (adminRepo) SetUserAIEnabled(ctx context.Context, userID int64, enabled bool) error {
	_, err := db.PG().Exec(ctx,
		"UPDATE users SET ai_enabled = $2 WHERE id = $1", userID, enabled)
	return err
}

// GetUserBillingState 走写库:AI 开关属于权限校验,管理员开通/禁用后必须立即生效,
// 不能读只读副本(跨库复制延迟会让「禁用」短时间内仍放行)。
func (adminRepo) GetUserBillingState(ctx context.Context, userID int64) (*UserBillingState, error) {
	var st UserBillingState
	err := db.PG().QueryRow(ctx,
		"SELECT ai_enabled, daily_cost_limit FROM users WHERE id = $1", userID,
	).Scan(&st.AIEnabled, &st.DailyCostLimit)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &st, nil
}

func (adminRepo) UpsertUsage(ctx context.Context, userID int64, promptTokens, completionTokens int64, cost float64) (DailyUsage, error) {
	var d DailyUsage
	err := db.PG().QueryRow(ctx, `
		INSERT INTO token_usage_daily (user_id, usage_date, prompt_tokens, completion_tokens, cost)
		VALUES ($1, CURRENT_DATE, $2, $3, $4)
		ON CONFLICT (user_id, usage_date) DO UPDATE SET
			prompt_tokens = token_usage_daily.prompt_tokens + EXCLUDED.prompt_tokens,
			completion_tokens = token_usage_daily.completion_tokens + EXCLUDED.completion_tokens,
			cost = token_usage_daily.cost + EXCLUDED.cost,
			updated_at = now()
		RETURNING prompt_tokens, completion_tokens, cost`,
		userID, promptTokens, completionTokens, cost,
	).Scan(&d.PromptTokens, &d.CompletionTokens, &d.Cost)
	return d, err
}

func (adminRepo) GetDailyUsage(ctx context.Context, userID int64) (*DailyUsage, error) {
	var d DailyUsage
	err := db.RO().QueryRow(ctx, `
		SELECT prompt_tokens, completion_tokens, cost
		FROM token_usage_daily WHERE user_id = $1 AND usage_date = CURRENT_DATE`, userID,
	).Scan(&d.PromptTokens, &d.CompletionTokens, &d.Cost)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &d, nil
}

func (adminRepo) UpsertAdminAccount(ctx context.Context, username, passwordHash string) error {
	_, err := db.PG().Exec(ctx, `
		INSERT INTO users (username, email, phone, password, nickname, status, is_admin)
		VALUES ($1, NULL, NULL, $2, $1, 'online', true)
		ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_admin = true`,
		username, passwordHash)
	return err
}
