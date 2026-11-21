package api

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/our-chat/biz/internal/service"
)

// msgs 构造 repo 返回的 seq DESC 一页(仅关心 seq)。
func msgs(seqs ...int64) []service.Message {
	out := make([]service.Message, 0, len(seqs))
	for _, s := range seqs {
		out = append(out, service.Message{Seq: s})
	}
	return out
}

func seqOf(rows []service.Message) []int64 {
	out := make([]int64, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Seq)
	}
	return out
}

// TestPageAsc 默认路径(不传 limit):最近一页必须升序返回,并给出正确的翻页游标。
// 背景:报告问题 03 —— 旧默认路径全量返回,3.5 万行 / p50 1874 ms,吃满连接池。
func TestPageAsc(t *testing.T) {
	t.Run("多取一条判 hasMore 且反转为升序", func(t *testing.T) {
		out, hasMore, beforeSeq := pageAsc(msgs(10, 9, 8), 2)
		assert.True(t, hasMore, "多取的第 1 条应被识别为 hasMore")
		assert.Equal(t, []int64{9, 10}, seqOf(out), "必须按 seq 升序返回")
		assert.Equal(t, int64(9), beforeSeq, "游标 = 本页最旧一条")
	})

	t.Run("恰好一页时 hasMore=false", func(t *testing.T) {
		out, hasMore, beforeSeq := pageAsc(msgs(10, 9), 2)
		assert.False(t, hasMore)
		assert.Equal(t, []int64{9, 10}, seqOf(out))
		assert.Equal(t, int64(9), beforeSeq)
	})

	t.Run("不足一页", func(t *testing.T) {
		out, hasMore, beforeSeq := pageAsc(msgs(3), 50)
		assert.False(t, hasMore)
		assert.Equal(t, []int64{3}, seqOf(out))
		assert.Equal(t, int64(3), beforeSeq)
	})

	t.Run("空会话", func(t *testing.T) {
		out, hasMore, beforeSeq := pageAsc(nil, 50)
		assert.False(t, hasMore)
		assert.Empty(t, out)
		assert.Equal(t, int64(0), beforeSeq)
	})

	t.Run("limit 大于实际条数时不截断", func(t *testing.T) {
		out, hasMore, _ := pageAsc(msgs(5, 4, 3, 2, 1), 2000)
		assert.False(t, hasMore)
		assert.Equal(t, []int64{1, 2, 3, 4, 5}, seqOf(out))
	})
}
