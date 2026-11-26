package service

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// TestDedupeReplicas 副本去重(问题 05):同一副本多设备只保留一次,顺序稳定,畸形 meta 跳过。
func TestDedupeReplicas(t *testing.T) {
	metas := []any{
		"gw-1:sock1", // gw-1 第一台设备
		"gw-2:sock2",
		"gw-1:sock3", // gw-1 第二台设备 → 去重
		"bad-value",  // 无冒号 → 跳过
		":sock",      // 冒号在首位(空副本)→ 跳过
		"gw-3:sock4",
	}
	assert.Equal(t, replicaSet{"gw-1", "gw-2", "gw-3"}, dedupeReplicas(metas))
}

func TestDedupeReplicasEmpty(t *testing.T) {
	assert.Empty(t, dedupeReplicas(nil))
	assert.Empty(t, dedupeReplicas([]any{"bad", "alsobad"}))
}

// TestNextTraceID 投递关联号单调递增(问题 04:唯一性只在 5s pending 窗口内要求)。
func TestNextTraceID(t *testing.T) {
	a, b := nextTraceID(), nextTraceID()
	assert.NotEqual(t, a, b)
	assert.NotEmpty(t, a)
}
