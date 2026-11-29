package service

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestConference(convID string, hostID int64, mediaType string) *Conference {
	return NewConference(convID, ConfUser{ID: hostID, Username: "host"}, "dev-host", mediaType)
}

func joinTestUser(t *testing.T, ctx context.Context, c *Conference, uid int64, device string) *Conference {
	t.Helper()
	updated, reason, err := JoinConference(ctx, c.RoomID, ConferenceParticipant{
		User:     ConfUser{ID: uid, Username: "u"},
		DeviceID: device,
		JoinedAt: 1,
	})
	require.NoError(t, err)
	require.Equal(t, "", reason, "加入不应失败")
	return updated
}

// TestCreateConferenceSingleActive 同一会话只允许一个活跃会议:第二次创建返回已有房间。
func TestCreateConferenceSingleActive(t *testing.T) {
	setupTestRedis(t)
	ctx := context.Background()

	c1 := newTestConference("group_1", 100, ConfMediaVideo)
	got, created, err := CreateConference(ctx, c1)
	require.NoError(t, err)
	assert.True(t, created)
	assert.Equal(t, c1.RoomID, got.RoomID)

	c2 := newTestConference("group_1", 200, ConfMediaVideo)
	existing, created, err := CreateConference(ctx, c2)
	require.NoError(t, err)
	assert.False(t, created, "已有活跃会议时不应重复创建")
	assert.Equal(t, c1.RoomID, existing.RoomID)

	// 不同会话互不影响
	c3 := newTestConference("group_2", 200, ConfMediaVoice)
	_, created, err = CreateConference(ctx, c3)
	require.NoError(t, err)
	assert.True(t, created)

	assert.True(t, UserInActiveConference(ctx, 100))
	assert.False(t, UserInActiveConference(ctx, 999))
}

// TestJoinConferenceCapacity 容量上限按媒体类型生效:视频 16 人、语音 30 人。
func TestJoinConferenceCapacity(t *testing.T) {
	setupTestRedis(t)
	ctx := context.Background()

	videoCap := int64(ConfCapacity(ConfMediaVideo))
	require.Equal(t, int64(16), videoCap)
	video := newTestConference("group_10", 1, ConfMediaVideo)
	_, created, err := CreateConference(ctx, video)
	require.NoError(t, err)
	require.True(t, created)

	// host 已占 1 席,再进 15 人 = 16
	current := video
	for uid := int64(2); uid <= videoCap; uid++ {
		current = joinTestUser(t, ctx, current, uid, "dev")
	}
	_, reason, err := JoinConference(ctx, video.RoomID, ConferenceParticipant{User: ConfUser{ID: videoCap + 1}, DeviceID: "dev"})
	require.NoError(t, err)
	assert.Equal(t, "full", reason, "视频会议超过 16 人应被拒绝")

	voiceCap := int64(ConfCapacity(ConfMediaVoice))
	require.Equal(t, int64(30), voiceCap)
	voice := newTestConference("group_11", 1, ConfMediaVoice)
	_, created, err = CreateConference(ctx, voice)
	require.NoError(t, err)
	require.True(t, created)
	current = voice
	for uid := int64(2); uid <= voiceCap; uid++ {
		current = joinTestUser(t, ctx, current, uid, "dev")
	}
	_, reason, err = JoinConference(ctx, voice.RoomID, ConferenceParticipant{User: ConfUser{ID: voiceCap + 1}, DeviceID: "dev"})
	require.NoError(t, err)
	assert.Equal(t, "full", reason, "语音会议超过 30 人应被拒绝")
}

// TestLeaveConferenceDeviceMatch 离开必须匹配设备:非本设备不产生变更,最后一人离开回收房间。
func TestLeaveConferenceDeviceMatch(t *testing.T) {
	setupTestRedis(t)
	ctx := context.Background()

	c := newTestConference("group_20", 1, ConfMediaVideo)
	created, ok, err := CreateConference(ctx, c)
	require.NoError(t, err)
	require.True(t, ok)
	require.NotNil(t, created)
	updated := joinTestUser(t, ctx, created, 2, "dev-b")
	require.Len(t, updated.Participants, 2)

	// 设备不匹配:不应移除(避免同账号其它设备误踢)
	got, empty, err := LeaveConference(ctx, c.RoomID, 2, "dev-other")
	require.NoError(t, err)
	assert.Nil(t, got, "未匹配到设备时应返回 nil,调用方不得广播 peer-left")
	assert.False(t, empty)

	// 正确设备:移除,房间仍存在
	got, empty, err = LeaveConference(ctx, c.RoomID, 2, "dev-b")
	require.NoError(t, err)
	assert.False(t, empty)
	require.NotNil(t, got)
	assert.Len(t, got.Participants, 1)

	// 最后一人离开:房间回收、索引清理
	_, empty, err = LeaveConference(ctx, c.RoomID, 1, "dev-host")
	require.NoError(t, err)
	assert.True(t, empty)
	room, err := GetConference(ctx, c.RoomID)
	require.NoError(t, err)
	assert.Nil(t, room)
	assert.False(t, UserInActiveConference(ctx, 1))
}

// TestEndConference Host 结束会议:返回快照(status=ended)并清理全部索引。
func TestEndConference(t *testing.T) {
	setupTestRedis(t)
	ctx := context.Background()

	c := newTestConference("group_30", 1, ConfMediaVoice)
	created, ok, err := CreateConference(ctx, c)
	require.NoError(t, err)
	require.True(t, ok)
	joinTestUser(t, ctx, created, 2, "dev-b")

	ended, err := EndConference(ctx, c.RoomID)
	require.NoError(t, err)
	require.NotNil(t, ended)
	assert.Equal(t, ConfStatusEnded, ended.Status)
	assert.Len(t, ended.Participants, 2)

	room, err := GetConference(ctx, c.RoomID)
	require.NoError(t, err)
	assert.Nil(t, room, "结束后房间键应被删除")
	active, err := GetActiveConference(ctx, "group_30")
	require.NoError(t, err)
	assert.Nil(t, active, "结束后会话索引应被删除")
	assert.False(t, UserInActiveConference(ctx, 1))
	assert.False(t, UserInActiveConference(ctx, 2))
}

// TestUpdateConfMediaState 静音/关摄像头状态落库,后加入者可读到初始 UI 状态。
func TestUpdateConfMediaState(t *testing.T) {
	setupTestRedis(t)
	ctx := context.Background()

	c := newTestConference("group_40", 1, ConfMediaVideo)
	created, ok, err := CreateConference(ctx, c)
	require.NoError(t, err)
	require.True(t, ok)

	updated, err := UpdateConfMediaState(ctx, created.RoomID, 1, true, true)
	require.NoError(t, err)
	require.NotNil(t, updated)
	require.Len(t, updated.Participants, 1)
	assert.True(t, updated.Participants[0].AudioMuted)
	assert.True(t, updated.Participants[0].VideoOff)

	// 后加入者看到的房间快照包含 host 的静音态
	joined := joinTestUser(t, ctx, created, 2, "dev-b")
	host := FindConfParticipant(joined, 1)
	require.NotNil(t, host)
	assert.True(t, host.AudioMuted)
	assert.True(t, host.VideoOff)
}
