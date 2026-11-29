# 26-11-29 设备邮箱投递目标集为何不能复用 presence — 复盘

> 结论先行:**presence 是「在线注册表」(60s TTL 心跳续约、离线即摘除),而设备邮箱需要「离线也收」的目标集;两者生命周期相反,复用 presence 会让「断连期间错过的来电」根本写不进邮箱——邮箱功能直接失效。** 正确做法:独立维护 `gw:devices`(24h 活跃窗口、离线不摘除)作投递目标集,presence 继续只服务「在线判定」。

---

## 1. 背景:初稿方案的错误倾向

实现「断连期间帧进邮箱」时,最自然的偷懒是复用现成的 presence 设备列表:

```
presence:<uid> ZSET  member=deviceId, score=过期时刻(60s 心跳续约)
```

读它得到「用户有哪些设备」,对每个设备写邮箱。初稿确实是这么设想的。

## 2. 为什么复用 presence 是错的(推演)

关键在**时序**:

1. 用户切后台 → 心跳停摆(浏览器冻结);
2. 60s 后 presence 过期,**设备从 presence 被摘除**;
3. 此刻好友来电 → `PublishDownlink(callee, "call:start")` → 读 presence 拿设备集 → **空**;
4. 帧无人可投、也无处入箱 → 用户回来时邮箱空空,来电永久丢失。

即:**邮箱最需要工作的场景(设备离线),恰恰是 presence 里没有该设备的场景。** presence 的语义是「谁此刻在线」,邮箱需要的是「谁可能稍后回来」——两个完全不同的生命周期。

## 3. 修复:独立的设备全集

`gateway/internal/presence/presence.go:38-62`:

```go
// 设备全集(gw:devices)与 presence 不同:TTL 24h、离线不摘除,是设备邮箱的投递目标集——
// 断连/后台的设备仍能收到瞬态帧进邮箱,重连时由 resume 重放。
func (r *Registry) Register(ctx context.Context, userID int64, deviceID, socketID string) error {
	pipe := r.rdb.TxPipeline()
	pipe.ZAdd(ctx, zkey(userID), redis.Z{Score: r.expireAt(), Member: deviceID})
	pipe.HSet(ctx, mkey(userID), deviceID, r.replica+":"+socketID)
	r.touchDevice(pipe, ctx, userID, deviceID)   // ← presence 之外,再写设备全集
	_, err := pipe.Exec(ctx)
	return err
}

func (r *Registry) touchDevice(pipe redis.Pipeliner, ctx context.Context, userID int64, deviceID string) {
	key := mailbox.DevicesKey(userID)
	pipe.ZAdd(ctx, key, redis.Z{Score: float64(time.Now().UnixMilli()), Member: deviceID})
	pipe.Expire(ctx, key, mailbox.DevicesTTL)   // 24h,随活跃续期
}
```

biz 投递侧读的就是这个全集(`biz/internal/service/mailbox.go` 的 `DevicesOf` → `ZRANGE gw:devices:<uid> 0 -1`)。

## 4. 对比表

| 维度 | presence | gw:devices(设备全集) |
|---|---|---|
| TTL | 60s 心跳续期 | 24h 活跃续期 |
| 离线语义 | 摘除(「不在线」) | 保留(「近期出现过」) |
| 服务对象 | 在线判定 / 副本寻址 / 群扇出过滤 | 设备邮箱投递目标集 |
| 规模 | 在线设备(少) | 近期设备(略多,仍是个位数) |

## 5. 教训(检查清单)

1. **复用任何注册表前,先对齐生命周期**:「此刻有效」与「稍后仍要」是两种数据,TTL 决定了一者的缺失正是另一者的主场。
2. **邮箱/队列类功能的目标集必须是「可能回来的实体」**,不能用在线注册表——这几乎成了分布式实时系统的通用规则(Discord/LiveKit 的会话/邮箱也不挂在 presence 上)。
3. 新增键的成本远低于「复用错键导致的偶发丢消息」:一个 ZSET 两个命令(Register/Refresh 各 +2),换来语义正确,划算。
