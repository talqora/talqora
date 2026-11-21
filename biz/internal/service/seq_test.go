package service

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/our-chat/biz/internal/db"
)

func newTestRedis(t *testing.T) *redis.Client {
	t.Helper()
	mr, err := miniredis.Run()
	require.NoError(t, err)
	t.Cleanup(mr.Close)
	return redis.NewClient(&redis.Options{Addr: mr.Addr()})
}

// TestNextSeqFreshKey 键缺失 → 装载 PG 初始值后自增(首条 seq = init+1)。
func TestNextSeqFreshKey(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()

	seq, err := nextSeqWith(ctx, rdb, "single_1_2",
		func(context.Context) (int64, error) { return 0, nil },
		func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
	)
	require.NoError(t, err)
	assert.Equal(t, int64(1), seq)

	// 键已存在:后续直接 INCR
	seq, err = nextSeqWith(ctx, rdb, "single_1_2",
		func(context.Context) (int64, error) { return 999, nil },
		func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
	)
	require.NoError(t, err)
	assert.Equal(t, int64(2), seq)
}

// TestNextSeqLoadFromPG 已有 PG 位点的装载(seq = next_seq+1)。
func TestNextSeqLoadFromPG(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()

	seq, err := nextSeqWith(ctx, rdb, "group_9",
		func(context.Context) (int64, error) { return 42, nil },
		func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
	)
	require.NoError(t, err)
	assert.Equal(t, int64(43), seq)
}

// TestNextSeqRedisDown 快路径与 Lua 都失败 → 降级 DB 行锁路径。
func TestNextSeqRedisDown(t *testing.T) {
	mr, err := miniredis.Run()
	require.NoError(t, err)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	ctx := context.Background()
	mr.Close() // 模拟 Redis 失联

	seq, err := nextSeqWith(ctx, rdb, "single_1_2",
		func(context.Context) (int64, error) { return 0, nil },
		func(context.Context) (int64, error) { return 7, nil }, // DB 行锁返回 7
	)
	require.NoError(t, err)
	assert.Equal(t, int64(7), seq)
}

// TestNextSeqConcurrentFresh 并发首条消息:装载 + INCR 原子,seq 严格递增无重复。
func TestNextSeqConcurrentFresh(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()

	const n = 50
	results := make(chan int64, n)
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		go func() {
			seq, err := nextSeqWith(ctx, rdb, "single_9_9",
				func(context.Context) (int64, error) { return 0, nil },
				func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
			)
			if err != nil {
				errs <- err
				return
			}
			results <- seq
		}()
	}
	seen := map[int64]bool{}
	for i := 0; i < n; i++ {
		select {
		case err := <-errs:
			t.Fatalf("并发发号失败: %v", err)
		case seq := <-results:
			assert.False(t, seen[seq], "seq 重复: %d", seq)
			seen[seq] = true
		}
	}
	assert.Len(t, seen, n)
}

// TestNextSeqNoDelOnHealthyKey 回归：健康计数器不得被并发取号删除。
// 旧实现用 `seq > convLastSeq` 判断「键被重建」，先取号后登记者必然误判并 Del 健康键
// （26-11-15 报告问题 01，实测 17 万次误判 / 10.9% 重号）。
func TestNextSeqNoDelOnHealthyKey(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()
	convID := "single_101_102"

	// 模拟本进程已装载，且 Redis 计数器是健康的（当前 100）。
	require.NoError(t, rdb.Set(ctx, seqKey(convID), 100, 0).Err())
	markSeqInitialized(convID)
	t.Cleanup(func() { seqInitialized.Delete(convID) })

	loadCalls := 0
	for i := 0; i < 5; i++ {
		seq, err := nextSeq(ctx, rdb, convID,
			func(context.Context) (int64, error) { loadCalls++; return 0, nil },
			func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
		)
		require.NoError(t, err)
		assert.Equal(t, int64(101+i), seq)
	}
	assert.Equal(t, 0, loadCalls, "健康键下不得回慢路径")

	v, err := rdb.Get(ctx, seqKey(convID)).Int64()
	require.NoError(t, err, "健康计数器必须保留，不得被删除")
	assert.Equal(t, int64(105), v)
}

// TestNextSeqConcurrentUnique 并发取号：结果集合大小 = 请求次数，且严格连续无重复。
// 这是旧 `seq > last` 判据的正面回归——它在该场景下必然产生重复。
func TestNextSeqConcurrentUnique(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()
	convID := "single_201_202"
	require.NoError(t, rdb.Set(ctx, seqKey(convID), 0, 0).Err())
	markSeqInitialized(convID)
	t.Cleanup(func() { seqInitialized.Delete(convID) })

	const goroutines, perG = 50, 2000
	total := goroutines * perG

	var wg sync.WaitGroup
	results := make(chan int64, total)
	errCh := make(chan error, goroutines)
	for g := 0; g < goroutines; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < perG; i++ {
				seq, err := nextSeq(ctx, rdb, convID,
					func(context.Context) (int64, error) { return 0, nil },
					func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
				)
				if err != nil {
					errCh <- err
					return
				}
				results <- seq
			}
		}()
	}
	wg.Wait()
	close(results)
	close(errCh)
	for err := range errCh {
		t.Fatalf("并发取号失败: %v", err)
	}

	seen := make(map[int64]struct{}, total)
	var maxSeq int64
	for seq := range results {
		if _, dup := seen[seq]; dup {
			t.Fatalf("seq 重复: %d", seq)
		}
		seen[seq] = struct{}{}
		if seq > maxSeq {
			maxSeq = seq
		}
	}
	assert.Len(t, seen, total, "取号数量必须等于请求次数")
	assert.Equal(t, int64(total), maxSeq, "纯 INCR 路径不得跳号")
}

// TestAddSeqMargin 全新会话不加余量；已发过号的会话加余量。
func TestAddSeqMargin(t *testing.T) {
	assert.Equal(t, int64(0), addSeqMargin(0, 1000), "全新会话首条 seq 必须为 1")
	assert.Equal(t, int64(2000), addSeqMargin(1000, 1000))
	assert.Equal(t, int64(1), addSeqMargin(1, 0), "余量为 0 时退化为纯装载")
	assert.Equal(t, int64(0), addSeqMargin(-5, 1000), "非法基数按全新会话处理")
}

// TestSeqLoadMarginFromEnv 余量可配置，非法值回落默认。
func TestSeqLoadMarginFromEnv(t *testing.T) {
	t.Setenv("SEQ_LOAD_MARGIN", "250")
	assert.Equal(t, int64(250), seqLoadMargin())
	t.Setenv("SEQ_LOAD_MARGIN", " 0 ")
	assert.Equal(t, int64(0), seqLoadMargin())
	t.Setenv("SEQ_LOAD_MARGIN", "abc")
	assert.Equal(t, defaultSeqLoadMargin, seqLoadMargin())
}

// TestRecoverSeqKey 唯一索引确认冲突后：删本进程标记 + 删 Redis 键，
// 下一次取号走「装载 + 余量」，不得继续在低位计数器上发号。
func TestRecoverSeqKey(t *testing.T) {
	rdb := newTestRedis(t)
	ctx := context.Background()
	convID := "single_301_302"

	require.NoError(t, rdb.Set(ctx, seqKey(convID), 7, 0).Err())
	markSeqInitialized(convID)
	t.Cleanup(func() { seqInitialized.Delete(convID) })

	recoverSeqKey(ctx, rdb, convID)

	_, err := rdb.Get(ctx, seqKey(convID)).Result()
	assert.ErrorIs(t, err, redis.Nil, "冲突后必须删除被污染的计数器")
	_, ok := seqInitialized.Load(convID)
	assert.False(t, ok, "本进程标记必须失效，强制走慢路径重新装载")

	// 注入的装载值已含余量（loadNextSeqFromPG 负责 +margin），故断言 101。
	seq, err := nextSeq(ctx, rdb, convID,
		func(context.Context) (int64, error) { return 100, nil },
		func(context.Context) (int64, error) { return 0, errors.New("不应降级") },
	)
	require.NoError(t, err)
	assert.Equal(t, int64(101), seq, "重建后必须从装载值继续，不得回退")
}

// TestMissingParticipants 关系行缓存全命中时返回空 → persistWithSeq 走单条语句路径
// (方向 B 的分支条件:只有首条消息/新成员才开显式事务)。
func TestMissingParticipants(t *testing.T) {
	convID := "single_1_2"
	t.Cleanup(func() {
		ucExistsCache.Delete(ucKey(1, convID))
		ucExistsCache.Delete(ucKey(2, convID))
	})
	in := PersistMessageInput{ConversationID: convID, ParticipantIDs: []int64{1, 2}}

	assert.Len(t, missingParticipants(in), 2, "缓存全空时必须写关系行")
	ucExistsCache.Store(ucKey(1, convID), struct{}{})
	assert.Equal(t, []int64{2}, missingParticipants(in))
	ucExistsCache.Store(ucKey(2, convID), struct{}{})
	assert.Empty(t, missingParticipants(in), "缓存全命中时稳态不得开事务")
}

// TestDeriveParticipants 单聊双方解析/异常回落。
func TestDeriveParticipants(t *testing.T) {
	assert.Equal(t, []int64{1, 2}, DeriveParticipants("single_1_2", 1))
	assert.Equal(t, []int64{2, 1}, DeriveParticipants("single_2_1", 1))
	assert.Equal(t, []int64{9}, DeriveParticipants("single_x_1", 9))
	assert.Equal(t, []int64{9}, DeriveParticipants("group_5", 9))
}

// TestParseMentionIDs 只保留会话成员交集,过滤非法/越权 id。
func TestParseMentionIDs(t *testing.T) {
	ids := ParseMentionIDs([]byte(`[2, "3", "abc", 999]`), []int64{2, 3, 4})
	assert.Equal(t, []int64{2, 3}, ids)
	assert.Nil(t, ParseMentionIDs([]byte(`not-json`), []int64{1}))
	assert.Empty(t, ParseMentionIDs(nil, []int64{1}))
}

// TestAllocScript 合并脚本(方向C):限流优先、幂等次之、发号最后,各一次往返。
func TestAllocScript(t *testing.T) {
	rdb := newTestRedis(t)
	db.SetRedisForTest(rdb)
	t.Cleanup(func() { db.SetRedisForTest(nil) })

	ctx := context.Background()
	convID := "single_900_901"
	require.NoError(t, rdb.Set(ctx, seqKey(convID), 10, 0).Err())
	SetConvRateLimit(3, time.Second)
	t.Cleanup(func() { SetConvRateLimit(0, 0) })

	seq, deduped, err := AllocSeq(ctx, convID, 900, "cm-1")
	require.NoError(t, err)
	assert.False(t, deduped)
	assert.Equal(t, int64(11), seq)

	MarkIdempotent(ctx, convID, 900, "cm-1")
	_, deduped, err = AllocSeq(ctx, convID, 900, "cm-1")
	require.NoError(t, err)
	assert.True(t, deduped, "幂等命中必须在发号之前返回")

	_, _, err = AllocSeq(ctx, convID, 900, "cm-2") // 计数 3
	require.NoError(t, err)
	_, _, err = AllocSeq(ctx, convID, 900, "cm-3") // 计数 4 > 3
	assert.ErrorIs(t, err, ErrConvRateLimited, "超限必须拒绝且不消耗 seq")

	v, gerr := rdb.Get(ctx, seqKey(convID)).Int64()
	require.NoError(t, gerr)
	assert.Equal(t, int64(12), v, "被限流/去重的请求不得 INCR")
}

// TestAllocFallbackEnv MSG_ALLOC_LUA=0 时退回三段式(同轮 A/B 开关)。
func TestAllocFallbackEnv(t *testing.T) {
	t.Setenv("MSG_ALLOC_LUA", "0")
	assert.True(t, AllocFallbackEnabled())
	t.Setenv("MSG_ALLOC_LUA", "1")
	assert.False(t, AllocFallbackEnabled())
}
