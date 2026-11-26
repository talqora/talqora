package service

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// TestSingleChatMembership 单聊成员判定(问题 08 越权读取的边界)。
// 关键:只有"严格形如 single_a_b"才走零 DB 推导;群聊/畸形 ID 一律 single=false,交给成员表兜底,
// 否则 DeriveParticipants 对群聊/畸形回落成 [senderID],会把它们误判为"有权"。
func TestSingleChatMembership(t *testing.T) {
	cases := []struct {
		name   string
		convID string
		userID int64
		single bool
		member bool
	}{
		{"单聊甲方", "single_1_2", 1, true, true},
		{"单聊乙方", "single_1_2", 2, true, true},
		{"单聊非成员", "single_1_2", 3, true, false},
		{"自聊", "single_5_5", 5, true, true},
		{"群聊不走单聊分支", "group_5", 5, false, false},
		{"畸形-缺一方", "single_1", 1, false, false},
		{"畸形-非数字", "single_x_1", 1, false, false},
		{"畸形-多余段", "single_1_2_extra", 1, false, false},
		{"未知前缀", "foo_1_2", 1, false, false},
		{"空串", "", 1, false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			single, member := singleChatMembership(c.convID, c.userID)
			assert.Equal(t, c.single, single, "single 判定不一致")
			assert.Equal(t, c.member, member, "member 判定不一致")
		})
	}
}
