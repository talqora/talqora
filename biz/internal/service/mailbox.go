// Package service 的 mailbox.go:设备邮箱写侧(dseq 分配 + 入箱),网关读侧见 gateway/internal/mailbox。
//
// 键结构(与网关 mailbox 包完全一致,两侧共享同一套 Redis):
//
//	gw:inbox:<userId>:<deviceId>   ZSET  member=帧JSON(帧顶层带 dseq),score=dseq
//	gw:devices:<userId>            ZSET  member=deviceId, score=最近活跃时间(ms)
//	gw:dseq:<userId>:<deviceId>    string  每设备单调 dseq 计数器
package service

import (
	"context"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/our-chat/biz/internal/db"
)

const (
	// InboxTTL 邮箱保留窗口:超过后缺口不再重放,客户端走 REST 重同步兜底。
	InboxTTL = 10 * time.Minute
	// InboxMax 邮箱最大条目(环形缓冲,写入时按条数修剪)。
	InboxMax = 500
	// DevicesTTL 设备全集保留窗口:24h 内出现过的设备都是邮箱投递目标。
	DevicesTTL = 24 * time.Hour
)

func inboxKey(userID int64, deviceID string) string {
	return "gw:inbox:" + strconv.FormatInt(userID, 10) + ":" + deviceID
}

func devicesKey(userID int64) string {
	return "gw:devices:" + strconv.FormatInt(userID, 10)
}

func dseqKey(userID int64, deviceID string) string {
	return "gw:dseq:" + strconv.FormatInt(userID, 10) + ":" + deviceID
}

// InboxTypes 进邮箱的瞬态帧类型:呼叫域事件(消息/好友/提及等由 resync 的 REST 兜底,不进邮箱)。
// call:ice 高频且错过无意义,刻意排除(重放旧 ICE 候选反而有害)。
var InboxTypes = map[string]bool{
	"call:start":             true,
	"call:accept":            true,
	"call:reject":            true,
	"call:end":               true,
	"call:rejoin":            true,
	"call:busy":              true,
	"call:handled":           true,
	"call:peer-reconnecting": true,
	"call:missed":            true,
}

// IsInboxType 帧类型是否进设备邮箱。
func IsInboxType(typ string) bool { return InboxTypes[typ] }

// DevicesOf 读该用户 24h 内出现过的全部设备(邮箱投递目标集;离线设备也收,靠 resume 重放)。
func DevicesOf(ctx context.Context, userID int64) ([]string, error) {
	return db.Redis().ZRange(ctx, devicesKey(userID), 0, -1).Result()
}

// AssignDseq 为某设备分配下一个下行 dseq(全局单调,跨副本安全)。
func AssignDseq(ctx context.Context, userID int64, deviceID string) (int64, error) {
	return db.Redis().Incr(ctx, dseqKey(userID, deviceID)).Result()
}

// 【IM-26】把一帧写进设备邮箱并做环形修剪,保证断连期间最新的 InboxMax 条不丢。
//
// 【执行流程】开一个 TxPipeline(多条命令打包,一次往返)写三步:ZADD 到 gw:inbox:<uid>:<dev>,
// member 是完整帧 JSON、score 是调用方用 AssignDseq(对 gw:dseq:<uid>:<dev> 做 INCR)分配到的 dseq;
// 再 ZRemRangeByRank 删掉 rank 0..len-InboxMax-1 的旧条目(条目没超上限时结束下标为负,是空区间不删);
// 最后 Expire 续 10 分钟:超过这个保留窗口的缺口不再重放,客户端改走 REST 重同步兜底。
func AppendInbox(ctx context.Context, userID int64, deviceID string, dseq int64, frame []byte) error {
	pipe := db.Redis().TxPipeline()
	pipe.ZAdd(ctx, inboxKey(userID, deviceID), redis.Z{Score: float64(dseq), Member: string(frame)})
	// 保留最新 InboxMax 条:删除 rank 在 0..(len-InboxMax-1) 的旧条目。len≤InboxMax 时 start 为负,不删。
	pipe.ZRemRangeByRank(ctx, inboxKey(userID, deviceID), 0, -(InboxMax + 1))
	pipe.Expire(ctx, inboxKey(userID, deviceID), InboxTTL)
	_, err := pipe.Exec(ctx)
	return err
}
