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

// 【AV-07】向被叫的未接来电队列追加一条记录,并裁剪为最多 20 条、24 小时过期。
//
// 【执行流程】键 call:missed:<被叫 userId> 是 Redis LIST(列表);用 TxPipeline 管道(把多条命令打包
// 一次网络往返,但出错不回滚)依次执行 RPUSH 追加 JSON 载荷、LTRIM 保留下标 0..19 共 20 条、
// EXPIRE 设置 24h TTL(过期时间);最后 Exec 统一发送并返回错误。
func RecordMissedCall(ctx context.Context, calleeID int64, payload []byte) error {
	pipe := db.Redis().TxPipeline()
	key := missedKey(calleeID)
	pipe.RPush(ctx, key, string(payload))
	pipe.LTrim(ctx, key, 0, missedMax-1)
	pipe.Expire(ctx, key, missedTTL)
	_, err := pipe.Exec(ctx)
	return err
}

// 【AV-23】读取用户的未接来电队列(最多 20 条)。
//
// 【执行流程】对键 call:missed:<userId> 执行 LRANGE 0..missedMax-1 取列表前 20 项,
// 再逐项把 Redis 返回的字符串转成 []byte 返回给上层(出错返回 err)。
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

// 【AV-21】用配置值装配 ringing 超时时长(≤0 视为未配置,保持默认 30 秒)。
//
// 【执行流程】传入时长 d 大于 0 时,把全局变量 ringTimeoutMs 改成 d 的毫秒数;否则不修改。
func SetRingTimeout(d time.Duration) {
	if d > 0 {
		ringTimeoutMs = d.Milliseconds()
	}
}

// 【AV-22】返回当前 ringing 超时时长(默认 30 秒,可由 SetRingTimeout 装配)。
//
// 【执行流程】把全局毫秒值 ringTimeoutMs 转成 time.Duration 返回给调用方。
func RingTimeout() time.Duration { return time.Duration(ringTimeoutMs) * time.Millisecond }
