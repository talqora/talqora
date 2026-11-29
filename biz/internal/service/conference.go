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

// GetConference 读取房间;不存在返回 nil。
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

// GetActiveConference 读会话的活跃会议;无则 nil。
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

// GetUserConference 用户当前所在会议;无则空。
func GetUserConference(ctx context.Context, userID int64) (string, error) {
	v, err := db.Redis().Get(ctx, confUserKey(userID)).Result()
	if err == redis.Nil {
		return "", nil
	}
	return v, err
}

// UserInActiveConference 用户是否确实在一个活跃会议里(索引存在且房间未结束)。
// 用于 1v1 通话与会议的互斥判定,避免"索引陈旧"误判忙线。
func UserInActiveConference(ctx context.Context, userID int64) bool {
	roomID, err := GetUserConference(ctx, userID)
	if err != nil || roomID == "" {
		return false
	}
	c, err := GetConference(ctx, roomID)
	return err == nil && c != nil && c.Status == ConfStatusActive
}

// NewConference 构造一个待创建的房间(不写 Redis)。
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

// CreateConference 创建会议:同一会话只允许一个活跃会议(SetNX 会话索引)。
// 返回值语义:(room, created, err)。created=true 表示本次新建;
// created=false 且 room 非空表示已有活跃会议,调用方应转为加入该房间。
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

// confJoinLua 原子加入:cjson 解析房间 → 存在则更新设备/不存在则追加(容量校验)→ 回写。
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

// JoinConference 加入会议。返回 (room, reason, err);reason 为空表示成功,
// 否则为 not_found / ended / full。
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

// confLeaveLua 原子离开:按 userID + deviceID 移除;空房间直接回收并回 'empty'。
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

// LeaveConference 离开会议(按设备匹配,避免多设备误踢)。
// 返回 (updated, empty, err):empty=true 表示最后一人离开、房间已回收。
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

// EndConference 结束会议(主持人主动结束):回读快照后回收全部键。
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

// UpdateConfMediaState 记录参与者的静音/关摄像头状态(供后加入者拉取初始 UI)。
// 低频的布尔写入,允许 GET-modify-SET 的轻微竞争。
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

// FindConfParticipant 在房间快照里查参与者;无则 nil。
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
