// Package service 的 missedcall.go:未接来电记录(Redis 队列,权威兜底)。
//
// 键结构:
//
//	call:missed:<userId>   LIST  最新在前(RPUSH + LTRIM 保留 20 条),TTL 24h
//
// 写入时机:ringing 超时未接、主叫在 ringing 阶段主动挂断(call:end)。
// 读取:回前台 resync 的 GET /call/missed,以及实时 call:missed 下行帧(经设备邮箱,错过也可重放)。
// 长期化(DB call_logs)属后续阶段,本队列足够闭环「回前台看到未接来电并可回拨」。
package service

import (
	"context"
	"strconv"
	"time"

	"github.com/our-chat/biz/internal/db"
)

const (
	missedMax = 20
	missedTTL = 24 * time.Hour
)

func missedKey(userID int64) string { return "call:missed:" + strconv.FormatInt(userID, 10) }

// RecordMissedCall 记一条未接来电(载荷为客户端可直接消费的 JSON:callId/caller/callType/ts)。
func RecordMissedCall(ctx context.Context, calleeID int64, payload []byte) error {
	pipe := db.Redis().TxPipeline()
	key := missedKey(calleeID)
	pipe.RPush(ctx, key, string(payload))
	pipe.LTrim(ctx, key, 0, missedMax-1)
	pipe.Expire(ctx, key, missedTTL)
	_, err := pipe.Exec(ctx)
	return err
}

// ListMissedCalls 拉取未接来电(最新在前,最多 missedMax 条)。
func ListMissedCalls(ctx context.Context, userID int64) ([][]byte, error) {
	vals, err := db.Redis().LRange(ctx, missedKey(userID), 0, missedMax-1).Result()
	if err != nil {
		return nil, err
	}
	out := make([][]byte, 0, len(vals))
	for _, v := range vals {
		out = append(out, []byte(v))
	}
	return out, nil
}

// ---- ringing 超时(呼叫可达性)----

// ringTimeoutMs ringing 阶段等待被叫接听的上限(毫秒)。
// 由 SetRingTimeout 装配(env RING_TIMEOUT_SEC),默认 30s。
var ringTimeoutMs int64 = 30_000

// SetRingTimeout 装配 ringing 超时(≤0 视为未配置,保持默认)。
func SetRingTimeout(d time.Duration) {
	if d > 0 {
		ringTimeoutMs = d.Milliseconds()
	}
}

// RingTimeout 返回 ringing 超时时长。
func RingTimeout() time.Duration { return time.Duration(ringTimeoutMs) * time.Millisecond }
