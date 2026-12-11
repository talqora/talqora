// admin.go:管理域业务逻辑——邀请码生成与消费注册、token 计费(单价/上报/额度校验)、管理员账号 seed。
package service

import (
	"context"
	"crypto/rand"
	"encoding/base32"
	"fmt"
	"math"
	"strings"
	"sync/atomic"

	"github.com/our-chat/biz/internal/repo"
)

var adminRepo = repo.NewAdminRepo()

// 计费单价(每 1K tokens 的美元价),启动时由 config 注入;默认与 config 默认一致。
var tokenPricing = struct {
	promptPer1K     atomic.Value // float64
	completionPer1K atomic.Value // float64
}{}

func init() {
	SetTokenPricing(0.001, 0.002)
}

// SetTokenPricing 注入计费单价(biz 启动时调用,进程生命周期不变)。
func SetTokenPricing(promptPer1K, completionPer1K float64) {
	tokenPricing.promptPer1K.Store(promptPer1K)
	tokenPricing.completionPer1K.Store(completionPer1K)
}

func promptPrice() float64     { return tokenPricing.promptPer1K.Load().(float64) }
func completionPrice() float64 { return tokenPricing.completionPer1K.Load().(float64) }

// ComputeCost tokens → 费用(USD):(prompt/1K × 单价)+(completion/1K × 单价),四舍五入到 6 位小数。
func ComputeCost(promptTokens, completionTokens int64) float64 {
	cost := float64(promptTokens)/1000*promptPrice() + float64(completionTokens)/1000*completionPrice()
	return math.Round(cost*1e6) / 1e6
}

// GenerateInviteCode 生成邀请码:12 字节熵 → base32(20 字符)→ 4-4-4-4-4 分段大写。
// 熵 96 bit,不可枚举;分段提升可读性。
func GenerateInviteCode() (string, error) {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	raw := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b)
	var parts []string
	for i := 0; i < len(raw); i += 4 {
		parts = append(parts, raw[i:min(i+4, len(raw))])
	}
	return strings.Join(parts, "-"), nil
}

// CreateInviteCode 生成并落库一个邀请码(管理员一键生成)。
func CreateInviteCode(ctx context.Context, createdBy int64) (repo.InviteCodeRow, error) {
	for attempt := 0; attempt < 3; attempt++ {
		code, err := GenerateInviteCode()
		if err != nil {
			return repo.InviteCodeRow{}, err
		}
		row, err := adminRepo.CreateInviteCode(ctx, code, createdBy)
		if err == nil {
			return row, nil
		}
		if err != repo.ErrConflict {
			return repo.InviteCodeRow{}, err
		}
		// 碰撞(96 bit 熵,概率可忽略)重试
	}
	return repo.InviteCodeRow{}, fmt.Errorf("邀请码生成碰撞次数过多")
}

// ListInviteCodes 分页查邀请码(status 空=全部)。
func ListInviteCodes(ctx context.Context, status string, limit, offset int) ([]repo.InviteCodeRow, int64, error) {
	return adminRepo.ListInviteCodes(ctx, status, limit, offset)
}

// RegisterWithInviteCode 校验并消费邀请码 + 创建用户(事务原子)。
func RegisterWithInviteCode(ctx context.Context, code string, in repo.NewUser) (repo.CreatedUser, error) {
	return adminRepo.RegisterWithInviteCode(ctx, code, in)
}

// ListUsersWithUsage 管理员 token 管理页数据。
func ListUsersWithUsage(ctx context.Context) ([]repo.UserUsageRow, error) {
	return adminRepo.ListUsersWithUsage(ctx)
}

// minPositiveLimit 列是 NUMERIC(18,6):小于 0.000001 的正数会被四舍五入成 0,
// 语义上变成「不限额」,静默放大风险(管理员以为设了极小额度,实际不限)。
// 因此 < 0.000001 的正数直接拒绝,要求显式用 0 表示不限额。
const minPositiveLimit = 0.000001

// SetUserDailyCostLimit 设置每日费用限额并开通 AI(0 或 nil = 不限额,正数 = 限额;负数/过小拒绝)。
func SetUserDailyCostLimit(ctx context.Context, userID int64, limit *float64) error {
	if limit == nil {
		zero := 0.0
		limit = &zero
	} else if *limit < 0 {
		return fmt.Errorf("限额不能为负数")
	} else if *limit > 0 && *limit < minPositiveLimit {
		return fmt.Errorf("限额过小:最小可设为 0.000001(0 表示不限额)")
	} else {
		// 归一化到 6 位小数,避免与 NUMERIC(18,6) 精度不一致
		normalized := math.Round(*limit*1e6) / 1e6
		limit = &normalized
	}
	return adminRepo.SetDailyCostLimit(ctx, userID, limit)
}

// SetUserAIEnabled 开通/禁用某个账号的 AI 使用权限(禁用不影响已记录的历史用量)。
func SetUserAIEnabled(ctx context.Context, userID int64, enabled bool) error {
	if userID <= 0 {
		return fmt.Errorf("用户 id 非法")
	}
	return adminRepo.SetUserAIEnabled(ctx, userID, enabled)
}

// QuotaStatus 额度检查结果。
type QuotaStatus struct {
	Allowed        bool     `json:"allowed"`
	AIEnabled      bool     `json:"aiEnabled"`
	UsedCost       float64  `json:"usedCost"`
	DailyCostLimit *float64 `json:"dailyCostLimit"` // 0 = 不限额
}

// quotaAllowed 额度判定:
//   - 用户不存在或未开通 AI(ai_enabled=false)→ 拒绝(新注册账号默认走这里);
//   - 限额为 0 / NULL → 开通后不限额;
//   - 限额为正数 → 今日费用未达限额才放行。
func quotaAllowed(st *repo.UserBillingState, used float64) bool {
	if st == nil || !st.AIEnabled {
		return false
	}
	return st.DailyCostLimit == nil || *st.DailyCostLimit <= 0 || used < *st.DailyCostLimit
}

// CheckQuota 只读检查:账号是否开通 AI 且今日费用未达上限。
func CheckQuota(ctx context.Context, userID int64) (QuotaStatus, error) {
	st, err := adminRepo.GetUserBillingState(ctx, userID)
	if err != nil {
		return QuotaStatus{}, err
	}
	if st == nil {
		return QuotaStatus{Allowed: false}, nil
	}
	used := 0.0
	if d, err := adminRepo.GetDailyUsage(ctx, userID); err != nil {
		return QuotaStatus{}, err
	} else if d != nil {
		used = d.Cost
	}
	return QuotaStatus{
		Allowed:        quotaAllowed(st, used),
		AIEnabled:      st.AIEnabled,
		UsedCost:       used,
		DailyCostLimit: st.DailyCostLimit,
	}, nil
}

// ReportTokenUsage 把一次 AI 调用的 tokens 折价累加进今日用量,并返回累加后的额度状态。
// 「不允许超过」语义:累加后费用 >= 限额即不再放行后续调用(限额为 0 = 不限额)。
func ReportTokenUsage(ctx context.Context, userID int64, promptTokens, completionTokens int64) (QuotaStatus, error) {
	cost := ComputeCost(promptTokens, completionTokens)
	d, err := adminRepo.UpsertUsage(ctx, userID, promptTokens, completionTokens, cost)
	if err != nil {
		return QuotaStatus{}, err
	}
	st, err := adminRepo.GetUserBillingState(ctx, userID)
	if err != nil {
		return QuotaStatus{}, err
	}
	allowed := quotaAllowed(st, d.Cost)
	enabled := st != nil && st.AIEnabled
	var limit *float64
	if st != nil {
		limit = st.DailyCostLimit
	}
	return QuotaStatus{
		Allowed:        allowed,
		AIEnabled:      enabled,
		UsedCost:       d.Cost,
		DailyCostLimit: limit,
	}, nil
}

// SeedAdminAccount 启动时 seed 管理员账号(env:ADMIN_USERNAME/ADMIN_PASSWORD):
// 不存在则建号;存在则同步最新密码与管理员标记(GitHub Secret 轮换后重启即生效)。
func SeedAdminAccount(ctx context.Context, username, password string) error {
	if username == "" || password == "" {
		return nil
	}
	hashed, err := HashPassword(password)
	if err != nil {
		return err
	}
	return adminRepo.UpsertAdminAccount(ctx, username, hashed)
}
