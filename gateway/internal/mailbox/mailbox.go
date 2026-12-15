// Package mailbox 是设备邮箱的网关读侧:Resume 重放与已确认帧修剪。
// 写侧在 biz(service/mailbox.go):dseq 分配 + ZADD 入箱。两侧键名必须一致(见常量注释)。
//
// 键结构:
//
//	gw:inbox:<userId>:<deviceId>   ZSET  member=帧JSON(帧顶层带 dseq),score=dseq
//	gw:devices:<userId>            ZSET  member=deviceId, score=最近活跃时间(ms)
package mailbox

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	// InboxTTL 邮箱保留窗口:设备断连超过该时长后,缺口不再重放,客户端走 REST 重同步兜底。
	InboxTTL = 10 * time.Minute
	// InboxMax 邮箱最大条目(环形缓冲,biz 写入时按条数修剪)。
	InboxMax = 500
	// DevicesTTL 设备全集保留窗口:24h 内出现过的设备都收邮箱帧,断连后重连仍可重放。
	DevicesTTL = 24 * time.Hour
)

// InboxKey 与 biz/internal/service/mailbox.go 的 inboxKey 一致(两侧共享同一套 Redis)。
func InboxKey(userID int64, deviceID string) string {
	return "gw:inbox:" + strconv.FormatInt(userID, 10) + ":" + deviceID
}

// DevicesKey 与 biz 侧 devicesKey 一致。
func DevicesKey(userID int64) string {
	return "gw:devices:" + strconv.FormatInt(userID, 10)
}

// Redis 是邮箱读侧的 Redis 实现(网关只读邮箱;写侧在 biz)。
type Redis struct {
	rdb *redis.Client
}

func NewRedis(rdb *redis.Client) *Redis { return &Redis{rdb: rdb} }

// 【IM-09】从设备邮箱取出客户端还没收到的缺口帧(按 dseq 升序),并告诉调用方重放到了哪个 dseq。
//
// 【执行流程】after 是客户端已确认收到的最大 dseq(本次不含它):after>0 时把下界拼成开区间
// "(after",after<=0 时用 "-inf" 表示从头取。这里用 ZRangeByScoreWithScores 而不是
// ZRangeByScore,是因为除 member(完整帧 JSON)外还要拿回 score(即 dseq)来算 upto,
// 否则得解析 JSON 或额外调 ZSCORE。读失败原样返回错误并保留 after 作 upto;
// 遍历结果时 upto 跟着 score 走(无缺口时仍等于 after),调用方据此回 resume.done。
func (r *Redis) Replay(ctx context.Context, userID int64, deviceID string, after int64) ([][]byte, int64, error) {
	min := "-inf"
	if after > 0 {
		min = fmt.Sprintf("(%d", after)
	}
	res, err := r.rdb.ZRangeByScoreWithScores(ctx, InboxKey(userID, deviceID),
		&redis.ZRangeBy{Min: min, Max: "+inf"}).Result()
	if err != nil {
		return nil, after, err
	}
	frames := make([][]byte, 0, len(res))
	upto := after
	for _, z := range res {
		if s, ok := z.Member.(string); ok {
			frames = append(frames, []byte(s))
		}
		upto = int64(z.Score)
	}
	return frames, upto, nil
}

// Trim 删除 dseq ≤ upto 的帧(客户端已确认,不再需要)。闭区间:upto 那条已被确认收到。
func (r *Redis) Trim(ctx context.Context, userID int64, deviceID string, upto int64) error {
	if upto <= 0 {
		return nil
	}
	return r.rdb.ZRemRangeByScore(ctx, InboxKey(userID, deviceID), "-inf", strconv.FormatInt(upto, 10)).Err()
}
