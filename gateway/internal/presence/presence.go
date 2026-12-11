// Package presence 把网关持有的连接镜像进 biz 共用的 Redis 注册表,
// 让 biz 的读扩散(filterOnline)把网关上的在线用户也算进在线子集。
//
// 键结构必须与 biz 侧完全一致,否则两侧互相看不见对方的连接:
//
//	presence:{userId}        ZSET  member=deviceId, score=过期时刻(ms)
//	presence:{userId}:meta   HASH  field=deviceId,  value="{replica}:{socketId}"
package presence

import (
	"context"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/our-chat/gateway/internal/mailbox"
	"github.com/our-chat/gateway/internal/metrics"
)

type Registry struct {
	rdb     *redis.Client
	ttl     time.Duration
	replica string
}

func New(rdb *redis.Client, ttl time.Duration, replica string) *Registry {
	return &Registry{rdb: rdb, ttl: ttl, replica: replica}
}

func zkey(userID int64) string { return "presence:" + strconv.FormatInt(userID, 10) }
func mkey(userID int64) string { return "presence:" + strconv.FormatInt(userID, 10) + ":meta" }

func (r *Registry) expireAt() float64 {
	return float64(time.Now().Add(r.ttl).UnixMilli())
}

// Register 上线:登记设备并写 meta,同时把设备纳入「设备全集」。
// 设备全集(gw:devices)与 presence 不同:TTL 24h、离线不摘除,是设备邮箱的投递目标集——
// 断连/后台的设备仍能收到瞬态帧进邮箱,重连时由 resume 重放。
func (r *Registry) Register(ctx context.Context, userID int64, deviceID, socketID string) (err error) {
	start := time.Now()
	defer func() { metrics.ObservePresence("register", err, time.Since(start)) }()
	pipe := r.rdb.TxPipeline()
	pipe.ZAdd(ctx, zkey(userID), redis.Z{Score: r.expireAt(), Member: deviceID})
	pipe.HSet(ctx, mkey(userID), deviceID, r.replica+":"+socketID)
	r.touchDevice(pipe, ctx, userID, deviceID)
	_, err = pipe.Exec(ctx)
	return err
}

// Refresh 心跳续约:推后 presence 过期时刻(不动 meta),并续期设备全集活跃时间。
func (r *Registry) Refresh(ctx context.Context, userID int64, deviceID string) (err error) {
	start := time.Now()
	defer func() { metrics.ObservePresence("refresh", err, time.Since(start)) }()
	pipe := r.rdb.TxPipeline()
	pipe.ZAdd(ctx, zkey(userID), redis.Z{Score: r.expireAt(), Member: deviceID})
	r.touchDevice(pipe, ctx, userID, deviceID)
	_, err = pipe.Exec(ctx)
	return err
}

// touchDevice 把设备写进 gw:devices(score=活跃时间),TTL 随写入续期。
func (r *Registry) touchDevice(pipe redis.Pipeliner, ctx context.Context, userID int64, deviceID string) {
	key := mailbox.DevicesKey(userID)
	pipe.ZAdd(ctx, key, redis.Z{Score: float64(time.Now().UnixMilli()), Member: deviceID})
	pipe.Expire(ctx, key, mailbox.DevicesTTL)
}

// Remove 优雅断开:即时摘除设备与 meta(非优雅断开靠 biz 读取时的惰性过期兜底)。
func (r *Registry) Remove(ctx context.Context, userID int64, deviceID string) (err error) {
	start := time.Now()
	defer func() { metrics.ObservePresence("remove", err, time.Since(start)) }()
	pipe := r.rdb.TxPipeline()
	pipe.ZRem(ctx, zkey(userID), deviceID)
	pipe.HDel(ctx, mkey(userID), deviceID)
	_, err = pipe.Exec(ctx)
	return err
}
