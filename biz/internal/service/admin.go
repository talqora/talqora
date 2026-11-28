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

// SetUserDailyCostLimit 设置每日费用限额(nil = 不限额)。
func SetUserDailyCostLimit(ctx context.Context, userID int64, limit *float64) error {
	if limit != nil && *limit < 0 {
		return fmt.Errorf("限额不能为负数")
	}
	return adminRepo.SetDailyCostLimit(ctx, userID, limit)
}

// QuotaStatus 额度检查结果。
type QuotaStatus struct {
	Allowed        bool     `json:"allowed"`
	UsedCost       float64  `json:"usedCost"`
	DailyCostLimit *float64 `json:"dailyCostLimit"` // nil = 不限额
}

// CheckQuota 只读检查:今日费用是否已达上限(无限额 = 永远放行)。
func CheckQuota(ctx context.Context, userID int64) (QuotaStatus, error) {
	limit, err := adminRepo.GetUserDailyCostLimit(ctx, userID)
	if err != nil {
		return QuotaStatus{}, err
	}
	used := 0.0
	if d, err := adminRepo.GetDailyUsage(ctx, userID); err != nil {
		return QuotaStatus{}, err
	} else if d != nil {
		used = d.Cost
	}
	return QuotaStatus{
		Allowed:        limit == nil || used < *limit,
		UsedCost:       used,
		DailyCostLimit: limit,
	}, nil
}

// ReportTokenUsage 把一次 AI 调用的 tokens 折价累加进今日用量,并返回累加后的额度状态。
// 「不允许超过」语义:累加后费用 >= 限额即不再放行后续调用。
func ReportTokenUsage(ctx context.Context, userID int64, promptTokens, completionTokens int64) (QuotaStatus, error) {
	cost := ComputeCost(promptTokens, completionTokens)
	d, err := adminRepo.UpsertUsage(ctx, userID, promptTokens, completionTokens, cost)
	if err != nil {
		return QuotaStatus{}, err
	}
	limit, err := adminRepo.GetUserDailyCostLimit(ctx, userID)
	if err != nil {
		return QuotaStatus{}, err
	}
	return QuotaStatus{
		Allowed:        limit == nil || d.Cost < *limit,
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
