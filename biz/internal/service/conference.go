package service

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/our-chat/biz/internal/db"
)

// conference.go: 群聊多人会议的权威房间状态(Redis)。
//
// 定位:只做"控制面"——谁在房间里、什么媒体类型、谁是主持、每人的设备与静音态。
// 媒体面由 SFU(LiveKit)承载:服务端只签发短期令牌,不接触 SDP/ICE/媒体包;
// 换 SFU 实现(mediasoup/Jitsi 等)时本状态模型不变(见 docs/技术方案/音视频模块/架构/06)。
//
// 与 call.go 的关系:1v1 通话单独一套 call:session;会议独立一套 conf:*,
// 两者互不复用,避免把"双方"假设泄漏到"多人"场景。

const (
	// ConfTTLSeconds 房间兜底 TTL(4h):会议不会超过这个时长,过期自动回收。
	ConfTTLSeconds = 4 * 60 * 60

	ConfStatusActive = "active"
	ConfStatusEnded  = "ended"

	ConfMediaVoice = "voice"
	ConfMediaVideo = "video"

	// 会议容量上限(SFU 媒体面):每人上行恒定一路(360p 约 0.4 Mbps),
	// 下行由 SFU 按订阅/lastN 选择;单节点 LiveKit 可承载数十路,故按产品目标收敛:
	// 视频 16 人(4x4 宫格)、语音 30 人。超过时应分房间/级联,而不是继续加人。
	confVideoCap = 16
	confVoiceCap = 30
)

// ConfUser 会议参与者展示信息(客户端上报,仅用于 UI 展示,不参与鉴权)。
type ConfUser struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Nickname string `json:"nickname"`
	Avatar   string `json:"avatar"`
}

// ConferenceParticipant 会议参与者。
type ConferenceParticipant struct {
	User       ConfUser `json:"user"`
	DeviceID   string   `json:"deviceId"`
	JoinedAt   int64    `json:"joinedAt"`
	AudioMuted bool     `json:"audioMuted"`
	VideoOff   bool     `json:"videoOff"`
}

// Conference 会议房间。
type Conference struct {
	RoomID         string                  `json:"roomId"`
	ConversationID string                  `json:"conversationId"`
	HostID         int64                   `json:"hostId"`
	MediaType      string                  `json:"mediaType"`
	Status         string                  `json:"status"`
	CreatedAt      int64                   `json:"createdAt"`
	Epoch          int64                   `json:"epoch"`
	Participants   []ConferenceParticipant `json:"participants"`
}

func confRoomKey(roomID string) string { return "conf:room:" + roomID }
func confConvKey(convID string) string { return "conf:conv:" + convID }
func confUserKey(userID int64) string {
	return "conf:user:" + strconv.FormatInt(userID, 10)
}

// ConfCapacity 返回该媒体类型的参与人数上限。
func ConfCapacity(mediaType string) int {
	if mediaType == ConfMediaVideo {
		return confVideoCap
	}
	return confVoiceCap
}

// 【AV-50】读取会议房间:键 conf:room:<roomId> 存房间 JSON,不存在返回 nil。
//
// 【执行流程】向 Redis GET 房间键:redis.Nil(键不存在)返回 nil,nil;其他错误原样返回;
// 拿到字符串后 json.Unmarshal 成 Conference 返回。
func GetConference(ctx context.Context, roomID string) (*Conference, error) {
	raw, err := db.Redis().Get(ctx, confRoomKey(roomID)).Result()
	if err == redis.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var c Conference
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return nil, err
	}
	return &c, nil
}

// 【AV-51】经会话索引读该会话当前的活跃会议,没有或已结束返回 nil。
//
// 【执行流程】先 GET conf:conv:<conversationId>(会话→活跃 roomId 索引),键不存在返回 nil;
// 拿到 roomId 后再 GetConference 读房间,房间不存在或 Status 不是 active 一律返回 nil,否则返回房间。
func GetActiveConference(ctx context.Context, convID string) (*Conference, error) {
	roomID, err := db.Redis().Get(ctx, confConvKey(convID)).Result()
	if err == redis.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	c, err := GetConference(ctx, roomID)
	if err != nil {
		return nil, err
	}
	if c == nil || c.Status != ConfStatusActive {
		return nil, nil
	}
	return c, nil
}

// 【AV-52】读取用户当前所在会议索引:键 conf:user:<userId> 存 roomId,无则空串。
//
// 【执行流程】向 Redis GET 用户索引键:redis.Nil 返回 "",nil;其他错误原样返回,成功返回 roomId。
func GetUserConference(ctx context.Context, userID int64) (string, error) {
	v, err := db.Redis().Get(ctx, confUserKey(userID)).Result()
	if err == redis.Nil {
		return "", nil
	}
	return v, err
}

// 【AV-53】判断用户是否确实在一个活跃会议里(索引存在且房间状态为 active)。
//
// 【执行流程】先 GetUserConference 读 conf:user 索引,读不到或为空返回 false;
// 再 GetConference 读房间快照,只有读成功、房间非空且 Status==active 才返回 true。
// 用于 1v1 通话与会议的互斥判定,多查一次房间避免"索引陈旧"误判忙线。
func UserInActiveConference(ctx context.Context, userID int64) bool {
	roomID, err := GetUserConference(ctx, userID)
	if err != nil || roomID == "" {
		return false
	}
	c, err := GetConference(ctx, roomID)
	return err == nil && c != nil && c.Status == ConfStatusActive
}

// 【AV-28】构造一个待创建的房间对象(只在内存拼装,不写 Redis)。
//
// 【执行流程】生成 roomId 为 conf_<会话id>_<纳秒时间戳>,Status 默认 active、Epoch 初始 1(每次房间变更自增的版本号),
// CreatedAt/JoinedAt 取当前毫秒时间;把主持人作为第一个参与者放进 Participants 列表返回。
// 此时 conf:room:<roomId> / conf:conv:<convId> / conf:user:<userId> 三个键尚未写入(由 CreateConference 写)。
func NewConference(convID string, host ConfUser, deviceID, mediaType string) *Conference {
	now := time.Now().UnixMilli()
	return &Conference{
		RoomID:         fmt.Sprintf("conf_%s_%d", convID, time.Now().UnixNano()),
		ConversationID: convID,
		HostID:         host.ID,
		MediaType:      mediaType,
		Status:         ConfStatusActive,
		CreatedAt:      now,
		Epoch:          1,
		Participants: []ConferenceParticipant{{
			User:     host,
			DeviceID: deviceID,
			JoinedAt: now,
		}},
	}
}

// 【AV-29】创建会议:用 SetNX 保证同一会话只允许一个活跃会议,再写房间与主持人索引。
//
// 【执行流程】先对 conf:conv:<conversationId> 做 SetNX(键不存在才写入,原子),写入 roomId、TTL 4h;
// 写失败说明该会话已有索引:读 GetActiveConference,有活跃房间就返回 (existing,false),若索引在但房间已过期
// 则删索引递归重试一次。SetNX 成功后序列化房间,用 TxPipeline 管道同时 SET conf:room:<roomId> 与
// conf:user:<主持人> 两个键(同 TTL 4h),返回 (room,true)。
func CreateConference(ctx context.Context, c *Conference) (*Conference, bool, error) {
	rdb := db.Redis()
	ttl := ConfTTLSeconds * time.Second
	ok, err := rdb.SetNX(ctx, confConvKey(c.ConversationID), c.RoomID, ttl).Result()
	if err != nil {
		return nil, false, err
	}
	if !ok {
		existing, err := GetActiveConference(ctx, c.ConversationID)
		if err != nil {
			return nil, false, err
		}
		if existing == nil {
			// 索引在但房间已过期:清掉索引后重试一次。
			_ = rdb.Del(ctx, confConvKey(c.ConversationID)).Err()
			return CreateConference(ctx, c)
		}
		return existing, false, nil
	}
	raw, err := json.Marshal(c)
	if err != nil {
		_ = rdb.Del(ctx, confConvKey(c.ConversationID)).Err()
		return nil, false, err
	}
	pipe := rdb.TxPipeline()
	pipe.Set(ctx, confRoomKey(c.RoomID), raw, ttl)
	pipe.Set(ctx, confUserKey(c.HostID), c.RoomID, ttl)
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, false, err
	}
	return c, true, nil
}

// 【AV-38】用 Lua 脚本在 Redis 内原子完成加入会议:解析房间 → 更新或追加参与者(含容量校验)→ 回写。
//
// 【执行流程】KEYS[1]=conf:room:<roomId>,KEYS[2]=conf:user:<userId>,ARGV[1]=userId、ARGV[2]=参与者 JSON、
// ARGV[3]=TTL 秒、ARGV[4]=容量上限、ARGV[5]=roomId。脚本先 GET 房间:不存在回 'not_found',
// 状态非 active 回 'ended';在 participants 里按 user.id 查当前用户,找到就整条替换(重连/换设备幂等),
// 没找到则先校验人数 < 容量上限(否则回 'full')再追加;随后 epoch+1、SET 房间与用户索引(带 EX),返回编码后的房间 JSON。
var confJoinLua = redis.NewScript(`
local raw = redis.call('GET', KEYS[1])
if not raw then return 'not_found' end
local room = cjson.decode(raw)
if room.status ~= 'active' then return 'ended' end
local uid = tonumber(ARGV[1])
local found = false
for i, p in ipairs(room.participants) do
  if tonumber(p.user.id) == uid then
    room.participants[i] = cjson.decode(ARGV[2])
    found = true
    break
  end
end
if not found then
  if #room.participants >= tonumber(ARGV[4]) then return 'full' end
  table.insert(room.participants, cjson.decode(ARGV[2]))
end
room.epoch = room.epoch + 1
local encoded = cjson.encode(room)
redis.call('SET', KEYS[1], encoded, 'EX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[5], 'EX', ARGV[3])
return encoded
`)

// 【AV-39】加入会议:先读房间拿到媒体类型,再执行 confJoinLua 原子加入并解析结果。
//
// 【执行流程】先 GetConference 读房间,读不到或不存在返回 reason=not_found;序列化参与者 p,
// 以 [房间键, 用户索引] 为 KEYS 执行 confJoinLua,按房间媒体类型算容量上限(ConfCapacity:视频 16/语音 30);
// 脚本返回 not_found/ended/full 原样作为 reason 返回,成功则 json.Unmarshal 出更新后的房间返回。
func JoinConference(ctx context.Context, roomID string, p ConferenceParticipant) (*Conference, string, error) {
	c, err := GetConference(ctx, roomID)
	if err != nil || c == nil {
		return nil, "not_found", err
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return nil, "", err
	}
	res, err := confJoinLua.Run(ctx, db.Redis(),
		[]string{confRoomKey(roomID), confUserKey(p.User.ID)},
		p.User.ID, raw, ConfTTLSeconds, ConfCapacity(c.MediaType), roomID).Text()
	if err != nil {
		return nil, "", err
	}
	switch res {
	case "not_found", "ended", "full":
		return nil, res, nil
	}
	var updated Conference
	if err := json.Unmarshal([]byte(res), &updated); err != nil {
		return nil, "", err
	}
	return &updated, "", nil
}

// 【AV-41】用 Lua 脚本在 Redis 内原子离开会议:按 userID+deviceID 移除,空房间直接回收。
//
// 【执行流程】KEYS 为 [房间键, 会话索引, 用户索引],ARGV 为 userId、deviceID、TTL 秒;脚本遍历 participants,
// 按 user.id 匹配(若 deviceID 非空还必须 deviceId 相同,避免多设备误踢),命中则移除;一条没删到回空串;
// 删完房间人空了就 DEL 三个键并回 'empty';否则 epoch+1、SET 房间,并检查该用户是否还有其它设备在房间,
// 没有就 DEL 其 conf:user 索引,返回更新后的房间 JSON。
var confLeaveLua = redis.NewScript(`
local raw = redis.call('GET', KEYS[1])
if not raw then return '' end
local room = cjson.decode(raw)
local uid = tonumber(ARGV[1])
local dev = ARGV[2]
local kept = {}
local removed = 0
for _, p in ipairs(room.participants) do
  local match = tonumber(p.user.id) == uid
  if dev ~= '' then match = match and p.deviceId == dev end
  if match then
    removed = removed + 1
  else
    table.insert(kept, p)
  end
end
if removed == 0 then return '' end
room.participants = kept
room.epoch = room.epoch + 1
if #kept == 0 then
  redis.call('DEL', KEYS[1])
  redis.call('DEL', KEYS[2])
  redis.call('DEL', KEYS[3])
  return 'empty'
end
local encoded = cjson.encode(room)
redis.call('SET', KEYS[1], encoded, 'EX', ARGV[3])
local still = false
for _, p in ipairs(kept) do
  if tonumber(p.user.id) == uid then still = true end
end
if not still then redis.call('DEL', KEYS[3]) end
return encoded
`)

// 【AV-42】离开会议:先读房间拿 conversationId,再执行 confLeaveLua 按设备匹配移除。
//
// 【执行流程】先 GetConference 读房间,读不到按"已空"返回 (nil,true,nil);以 [房间键, 会话索引, 用户索引]
// 为 KEYS 执行 confLeaveLua。脚本返回空串说明设备不匹配/用户不在房间,返回 (nil,false,nil) 表示什么都没发生
// (调用方不得据此广播 peer-left);返回 'empty' 表示最后一人已离开房间被回收;否则解析出更新后的房间返回。
func LeaveConference(ctx context.Context, roomID string, userID int64, deviceID string) (*Conference, bool, error) {
	c, err := GetConference(ctx, roomID)
	if err != nil || c == nil {
		return nil, true, err
	}
	res, err := confLeaveLua.Run(ctx, db.Redis(),
		[]string{confRoomKey(roomID), confConvKey(c.ConversationID), confUserKey(userID)},
		userID, deviceID, ConfTTLSeconds).Text()
	if err != nil {
		return nil, false, err
	}
	if res == "" {
		// 设备不匹配(或用户已不在房间):返回 nil 表示"什么都没发生",
		// 调用方不得据此广播 peer-left,否则会把仍在房间里的人误报为离开。
		return nil, false, nil
	}
	if res == "empty" {
		return nil, true, nil
	}
	var updated Conference
	if err := json.Unmarshal([]byte(res), &updated); err != nil {
		return nil, false, err
	}
	return &updated, false, nil
}

// 【AV-44】结束会议(主持人主动结束):回读房间快照,用管道一次性删除房间与所有索引键。
//
// 【执行流程】先 GetConference 读房间,不存在直接返回;用 TxPipeline 管道依次 DEL conf:room:<roomId>、
// conf:conv:<conversationId> 以及每个参与者的 conf:user:<userId>,一次 Exec 发出;
// 成功后把内存里的快照置为 Status=ended、Epoch+1 并返回给调用方(供写结束消息与通知)。
func EndConference(ctx context.Context, roomID string) (*Conference, error) {
	c, err := GetConference(ctx, roomID)
	if err != nil || c == nil {
		return c, err
	}
	rdb := db.Redis()
	pipe := rdb.TxPipeline()
	pipe.Del(ctx, confRoomKey(roomID))
	pipe.Del(ctx, confConvKey(c.ConversationID))
	for _, p := range c.Participants {
		pipe.Del(ctx, confUserKey(p.User.ID))
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, err
	}
	c.Status = ConfStatusEnded
	c.Epoch++
	return c, nil
}

// 【AV-46】记录参与者的静音/关摄像头状态(供后加入者拉取初始 UI)。
//
// 【执行流程】先读房间快照,遍历 Participants 找到当前 userId,改写其 AudioMuted/VideoOff,
// epoch 自增后把整个房间 JSON 写回 conf:room 键(TTL 重设为 4h),返回更新后的房间;没找到人原样返回。
// 低频布尔写入,允许先读后写的轻微竞争,所以本函数不使用 Lua 原子脚本。
func UpdateConfMediaState(ctx context.Context, roomID string, userID int64, audioMuted, videoOff bool) (*Conference, error) {
	c, err := GetConference(ctx, roomID)
	if err != nil || c == nil {
		return c, err
	}
	for i := range c.Participants {
		if c.Participants[i].User.ID == userID {
			c.Participants[i].AudioMuted = audioMuted
			c.Participants[i].VideoOff = videoOff
			c.Epoch++
			raw, err := json.Marshal(c)
			if err != nil {
				return nil, err
			}
			if err := db.Redis().Set(ctx, confRoomKey(roomID), raw, ConfTTLSeconds*time.Second).Err(); err != nil {
				return nil, err
			}
			return c, nil
		}
	}
	return c, nil
}

// 【AV-54】在房间快照里按 userID 查参与者条目,没有返回 nil。
//
// 【执行流程】房间指针为空直接返回 nil;否则顺序遍历 Participants,User.ID 相等就返回该条目指针。
func FindConfParticipant(c *Conference, userID int64) *ConferenceParticipant {
	if c == nil {
		return nil
	}
	for i := range c.Participants {
		if c.Participants[i].User.ID == userID {
			return &c.Participants[i]
		}
	}
	return nil
}
