package service

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/our-chat/biz/internal/db"
)

// call.go:通话会话权威状态(Redis)。
// 忙线裁决用 Lua「GET 忙线 → SET 会话+双索引」原子完成:
// 旧的 GET-then-SET 非原子,两副本并发 call:start 会双接。

// SessionTTL 会话兜底 TTL(1h)。
const SessionTTL = 60 * 60

// GraceMS grace 宽限窗(12s)。
const GraceMS = 12_000

// CallStatus 通话状态。
type CallStatus = string

// CallSide 通话侧。
type CallSide = string

// CallSession 通话会话。
type CallSession struct {
	CallID       string  `json:"callId"`
	CallerID     int64   `json:"callerId"`
	CalleeID     int64   `json:"calleeId"`
	CallType     string  `json:"callType"`
	Status       string  `json:"status"`
	StartTime    *int64  `json:"startTime"` // 毫秒时间戳
	CallerDevice *string `json:"callerDevice"`
	CalleeDevice *string `json:"calleeDevice"`
	GraceEpoch   int64   `json:"graceEpoch"`
	ResumeStatus string  `json:"resumeStatus,omitempty"`
}

func callSessionKey(callID string) string { return "call:session:" + callID }
func callUserKey(userID int64) string     { return "call:user:" + strconv.FormatInt(userID, 10) }

// 【AV-19】读取通话会话:键 call:session:<callId> 存 JSON,不存在返回 nil。
//
// 【执行流程】向 Redis GET 会话键:redis.Nil(键不存在)直接返回 nil,nil;
// 其他错误原样返回;拿到字符串后 json.Unmarshal 成 CallSession 返回。
func GetCallSession(ctx context.Context, callID string) (*CallSession, error) {
	raw, err := db.Redis().Get(ctx, callSessionKey(callID)).Result()
	if err == redis.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var s CallSession
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		return nil, err
	}
	return &s, nil
}

func putCallSession(ctx context.Context, s *CallSession) error {
	raw, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return db.Redis().Set(ctx, callSessionKey(s.CallID), raw, SessionTTL*time.Second).Err()
}

// 【AV-20】读取用户当前通话索引:键 call:user:<userId> 存 callId,无则空串。
//
// 【执行流程】向 Redis GET 索引键:redis.Nil 视为没有通话返回 "",nil;其余错误原样返回,成功返回 callId。
func GetUserCall(ctx context.Context, userID int64) (string, error) {
	v, err := db.Redis().Get(ctx, callUserKey(userID)).Result()
	if err == redis.Nil {
		return "", nil
	}
	return v, err
}

// 【AV-03】用一段 Lua 脚本在 Redis 内原子完成"查被叫忙线 → 写会话与双方索引"。
//
// 【执行流程】Redis 单线程执行脚本期间不会插入其他命令(原子):先读 KEYS[1](被叫忙线索引 call:user:<被叫>),
// 已有值且不是本次 callId 就返回 0 表示忙线;否则依次 SET 会话键 KEYS[2](值 ARGV[2] 会话 JSON)、
// 主叫索引 KEYS[3] 与被叫索引 KEYS[1](值均为 callId),都带 EX ARGV[3] 秒级 TTL(过期时间),返回 1 表示抢锁成功。
// 旧的 GET-then-SET 先读后写非原子,两副本并发 call:start 可能双接,故改用此脚本。
var tryCreateLua = redis.NewScript(`
local busy = redis.call('GET', KEYS[1])
if busy and busy ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
return 1
`)

// 【AV-04】序列化新会话并调用 tryCreateLua 原子登记 ringing 会话与双方忙线索引。
//
// 【执行流程】先把 CallSession 序列化成 JSON,再执行 tryCreateLua:KEYS 顺序为 [被叫索引, 会话键, 主叫索引],
// 参数是 callId、会话 JSON、SessionTTL(秒);脚本返回 1 表示创建成功,返回 0 表示被叫已在别的通话(忙线),
// 调用方据此回 call:busy;Redis 执行出错则返回 err 让上层回 call:error。
func TryCreateSession(ctx context.Context, s *CallSession) (bool, error) {
	raw, err := json.Marshal(s)
	if err != nil {
		return false, err
	}
	res, err := tryCreateLua.Run(ctx, db.Redis(),
		[]string{callUserKey(s.CalleeID), callSessionKey(s.CallID), callUserKey(s.CallerID)},
		s.CallID, raw, SessionTTL).Int()
	if err != nil {
		return false, err
	}
	return res == 1, nil
}

// 【AV-09】被叫接听:把 ringing 会话置为 connected 并绑定接听设备与开始时间。
//
// 【执行流程】先 GetCallSession 读会话(不存在直接返回);仅当状态是 ringing 时写入 CalleeDevice=接听设备、
// StartTime=当前毫秒时间(已有则不覆盖);随后把 Status 置为 connected 并 putCallSession 写回(重设 1h TTL)。
func MarkAccepted(ctx context.Context, callID, calleeDevice string) (*CallSession, error) {
	s, err := GetCallSession(ctx, callID)
	if err != nil || s == nil {
		return s, err
	}
	if s.Status == "ringing" {
		s.CalleeDevice = strPtr(calleeDevice)
		if s.StartTime == nil {
			s.StartTime = int64Ptr(nowMillis())
		}
	}
	s.Status = "connected"
	return s, putCallSession(ctx, s)
}

// 【AV-13】断线方重连回来:更新己方属主设备、恢复掉线前状态并把 epoch 加一。
//
// 【执行流程】先读会话(不存在直接返回);按 side(caller/callee)把对应设备字段更新为新设备;
// 若掉线时存了 ResumeStatus 就恢复它,否则默认 connected;随后清空 ResumeStatus、GraceEpoch 自增(让旧 grace 定时失效);
// 写回会话(1h TTL)后,用 Expire 把主叫与被叫的忙线索引 TTL 一并续到 1h。
func MarkRejoined(ctx context.Context, callID string, side CallSide, device string) (*CallSession, error) {
	s, err := GetCallSession(ctx, callID)
	if err != nil || s == nil {
		return s, err
	}
	if side == "caller" {
		s.CallerDevice = strPtr(device)
	} else {
		s.CalleeDevice = strPtr(device)
	}
	if s.ResumeStatus != "" {
		s.Status = s.ResumeStatus
	} else {
		s.Status = "connected"
	}
	s.ResumeStatus = ""
	s.GraceEpoch++
	if err := putCallSession(ctx, s); err != nil {
		return nil, err
	}
	rdb := db.Redis()
	if err := rdb.Expire(ctx, callUserKey(s.CallerID), SessionTTL*time.Second).Err(); err != nil {
		return nil, err
	}
	if err := rdb.Expire(ctx, callUserKey(s.CalleeID), SessionTTL*time.Second).Err(); err != nil {
		return nil, err
	}
	return s, nil
}

// 【AV-16】属主设备掉线:把会话从当前状态切到 reconnecting,并记住原状态供重连恢复。
//
// 【执行流程】先读会话(不存在直接返回);校验掉线 device 是否等于 CallerDevice 或 CalleeDevice,
// 不是属主设备就返回 nil(上层据此忽略本次掉线);若此前不在 reconnecting,先把当前状态存进 ResumeStatus;
// 然后置 Status=reconnecting、GraceEpoch 自增并写回会话(1h TTL)。
func MarkReconnecting(ctx context.Context, callID, device string) (*CallSession, error) {
	s, err := GetCallSession(ctx, callID)
	if err != nil || s == nil {
		return s, err
	}
	isOwner := (s.CallerDevice != nil && *s.CallerDevice == device) ||
		(s.CalleeDevice != nil && *s.CalleeDevice == device)
	if !isOwner {
		return nil, nil
	}
	if s.Status != "reconnecting" {
		s.ResumeStatus = s.Status
	}
	s.Status = "reconnecting"
	s.GraceEpoch++
	return s, putCallSession(ctx, s)
}

// 【AV-18】清理一通通话:删掉会话键与双方忙线索引,并返回被删掉的会话快照。
//
// 【执行流程】先 GetCallSession 读出会话;会话存在时依次 DEL 主叫、被叫的 call:user 忙线索引;
// 最后 DEL 会话键 call:session:<callId> 并返回刚读到的快照;会话本来就不存在时只删会话键并返回 nil。
// 调用方拿到快照可知主叫/被叫/原状态,用于决定是否记未接来电、把挂断通知转发给谁。
func ClearSession(ctx context.Context, callID string) (*CallSession, error) {
	// 用 GETDEL 原子地"读取并删除"会话键：双方同时断线/并发 end/reject 时只有
	// 一个调用方能拿到非空会话，避免重复 ActiveCalls.Dec 或重复记未接。
	rdb := db.Redis()
	raw, err := rdb.GetDel(ctx, callSessionKey(callID)).Result()
	if err == redis.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var s CallSession
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		return nil, err
	}
	if err := rdb.Del(ctx, callUserKey(s.CallerID)).Err(); err != nil {
		return nil, err
	}
	if err := rdb.Del(ctx, callUserKey(s.CalleeID)).Err(); err != nil {
		return nil, err
	}
	return &s, nil
}

func strPtr(v string) *string { return &v }
func int64Ptr(v int64) *int64 { return &v }
