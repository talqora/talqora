package service

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

// TestContentTooLarge 正文业务上限(问题 03):字节级、含边界、禁用时 fail-open。
func TestContentTooLarge(t *testing.T) {
	SetMsgContentMaxBytes(64 * 1024)
	t.Cleanup(func() { SetMsgContentMaxBytes(0) })

	assert.False(t, ContentTooLarge(""), "空正文不超")
	assert.False(t, ContentTooLarge(strings.Repeat("a", 64*1024)), "恰好等于上限不超")
	assert.True(t, ContentTooLarge(strings.Repeat("a", 64*1024+1)), "超 1 字节即拒绝")
	// 多字节:len 按字节计,"你好"=6 字节
	assert.True(t, ContentTooLarge(strings.Repeat("你", 64*1024/3+1)), "多字节按字节数计")

	SetMsgContentMaxBytes(0)
	assert.False(t, ContentTooLarge(strings.Repeat("a", 1<<20)), "禁用(0)时 fail-open 不拒绝")
	assert.False(t, ContentTooLarge(strings.Repeat("a", 1<<20)), "禁用时连 1MB 也不拦(交给帧级 1MB 上限)")
}
