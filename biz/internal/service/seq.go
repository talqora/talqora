package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/observability"
)

// seq.go:会话内 seq 发号。
//
// 方案变更历史(按时间顺序,每一步都有同轮实测依据):
//  1. Node 服务时期:发号放在消息事务内 `UPDATE conversations SET next_seq = next_seq + 1 RETURNING`。
//     行锁覆盖整个事务(约 30ms),同一会话写入被强制串行 → 单会话上限约 33 msg/s;
//     系统在 1500~2000 msg/s 之间断崖(r15 零错误,r20 直接 7.6% 失败、RTT p50 58→2041ms)。
//  2. 改为 Redis INCR(本文件):临界区从"整个事务"缩到"一条 Redis 命令",解除单会话结构上限;
//     系统瓶颈随之后移为连接池(约 2800 msg/s)。跳号语义在此确立:seq 只需会话内单调。
//  3. 修并发自毁缺陷(26-11-15 报告问题 01):删除"seq > last 即判定键重建并 Del"的进程级判断
//     (并发下必然误判,实测 17 万次误判、10.9% 重号),改为"只 INCR + 装载余量 + 唯一索引兜底"。
//  4. 限流/幂等/发号合并为一次 Lua(方向 C):3 次 Redis 往返 → 1 次(实测 3.102→1.023 次/条);
//     因瓶颈在 PG,端到端 p50 不变,收益只记为"Redis 命令量下降",详见 allocScript 注释。
//
// 当前实现:
//   - 键 conv:seq:{conversationId},初始值从 PG 装载:conversations.next_seq 列(BIGINT,默认 0)
//     语义是"该会话已发放到的最大 seq"(名字叫 next,实际存的是 last,下一条从它 +1);
//     装载时取 GREATEST(next_seq, max(messages.seq)) 再加安全余量(见 loadNextSeqFromPG);
//   - 键不存在时经 Lua「GET or SET(装载值) + INCR」原子完成装载与自增(并发安全);
//   - Redis 不可用降级回 DB 行锁路径(UPDATE ... RETURNING);
//   - 定期 checkpoint:把 Redis 当前值 GREATEST 写回 PG 兜底(崩溃恢复仍以 Redis 为权威,
//     PG 仅作初始装载源与灾备兜底)。
//
// 跳号语义:INCR 与 message INSERT 不在同一事务,幂等去重命中时 Redis 已 +1 产生跳号——
// seq 只需会话内单调(范围补拉的前提),跳号无害;前置幂等缓存把跳号概率压到
// 「缓存未命中的并发竞态」级别。注意:一旦未来要做 gap 检测或"差值法未读数",这条结论需重审。

const seqKeyPrefix = "conv:seq:"
const idemKeyPrefix = "msg:idem:"

// seqLua:键不存在时先装载 PG 初始值再自增,存在则直接自增。
//
// 必须是"GET + 条件 SET + INCR"的单脚本:若拆成应用侧 GET → SET → INCR 三次往返,
// 两个副本可能同时判定键缺失并各自 SET,后写者会把已自增的值覆盖回装载值 → 重号。
// 脚本内 SET 不加 NX 也是安全的:GET 与 SET 在同一个脚本内原子执行,不存在并发插入。
var seqLua = redis.NewScript(`
local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[1])
end
return redis.call('INCR', KEYS[1])
`)

func seqKey(convID string) string { return seqKeyPrefix + convID }
func idemKey(convID string, senderID int64, clientMsgID string) string {
	return idemKeyPrefix + convID + ":" + strconv.FormatInt(senderID, 10) + ":" + clientMsgID
}

// 【IM-22】取会话的下一个 seq:优先 Redis INCR,键缺失从 PG 装载,Redis 挂了降级 DB 行锁。
//
// 【执行流程】把三个能力注入给 nextSeq:Redis 客户端、从 PG 读初始值、DB 行锁发号。
// nextSeq 先看本进程标记 seqInitialized:已初始化就直接 INCR 一条命令拿到号(省一次 GET 往返),
// INCR 本身失败才清标记回慢路径;没标记则走慢路径(键已存在就 INCR,不存在就先装载再 Lua 原子自增)。
// 全程不做跨 goroutine 的"号是否比上次小"判断 —— INCR 已保证同键内值互不相同,
// 旧实现那套猜测在并发下必然误判(26-11-15 报告问题 01,实测 10.9% 重号)。
func NextSeq(ctx context.Context, convID string) (int64, error) {
	return nextSeq(ctx, db.Redis(), convID,
		func(ctx context.Context) (int64, error) { return loadNextSeqFromPG(ctx, convID) },
		func(ctx context.Context) (int64, error) { return bumpSeqDB(ctx, convID) },
	)
}

// nextSeq 发号入口(依赖注入版,便于单测)。
//
// 快路径只做一次 INCR,**不做任何跨 goroutine 的比较**(26-11-15 报告问题 01):
//   - 旧实现用进程级共享的 convLastSeq 判断「INCR 结果是否不大于本进程见过的最大值」,
//     并据此认定「Redis 键被重建」→ Del 键 + 回慢路径重装载。该判据在并发下必然误判:
//     INCR 的先后(Redis 串行)与 Load/Store 的先后(Go 调度)无关,先拿到号的 goroutine
//     后登记,就会被自己人判成「键重建」。实测误判 17 万次、10.9% 新消息重号。
//   - INCR 本身已保证「同键内每个 goroutine 拿到的值互不相同」,并发正确性不需要额外判据。
//
// 「键丢失」(Redis 重启)改由两道防线处理,都不依赖跨 goroutine 时序:
//  1. 装载时加安全余量(loadNextSeqFromPG):max(seq) 看不到在途事务,纯装载必落后;
//  2. 唯一索引 uq_messages_conv_seq + 冲突换号重试(message.go):最后一道门,
//     也是唯一能证明「再也不会重号」的机制。
func nextSeq(ctx context.Context, rdb *redis.Client, convID string,
	loadInit, bump func(context.Context) (int64, error),
) (int64, error) {
	key := seqKey(convID)

	// 快路径:本进程已初始化过该会话的键 → INCR 单命令(省一次 GET RTT)。
	if _, ok := seqInitialized.Load(convID); ok {
		seq, err := rdb.Incr(ctx, key).Result()
		if err == nil {
			rememberConv(convID)
			return seq, nil
		}
		// 仅「INCR 本身失败」(Redis 故障/键类型错误)才回慢路径。
		// 注意:这里绝不允许 Del 键——健康计数器一旦被删,只能从滞后的 DB 重装载。
		seqInitialized.Delete(convID)
	}

	seq, err := nextSeqWith(ctx, rdb, convID, loadInit, bump)
	if err == nil {
		markSeqInitialized(convID)
		rememberConv(convID)
	}
	return seq, err
}

// seqInitialized 进程内「键已装载」标记:多副本下键装载幂等(Lua 原子),此处仅省 GET 往返。
var seqInitialized sync.Map

// seqInitCount 计入 seqInitialized 的会话数,用于容量护栏(见 markSeqInitialized)。
var seqInitCount atomic.Int64

// seqInitMax seqInitialized 的容量上限:超限整体清空(回落慢路径,正确性不受影响)。
// 无护栏时 sync.Map 会随会话数无界增长——这是旧 convLastSeq 顺带暴露的隐性内存问题。
const seqInitMax = 1_000_000

// markSeqInitialized 置位「键已装载」并做容量护栏。
func markSeqInitialized(convID string) {
	if _, loaded := seqInitialized.LoadOrStore(convID, struct{}{}); loaded {
		return
	}
	if seqInitCount.Add(1) > seqInitMax {
		seqInitialized.Clear()
		seqInitCount.Store(0)
	}
}

// 【IM-23】在数据库唯一索引确认 seq 已被占用之后,重建这个会话的计数器。
//
// 【执行流程】计一次 rebuild 指标,删掉本进程的 seqInitialized 标记,再 Del 掉 Redis 的 conv:seq 键;
// Del 失败只告警 —— 标记已删,下一次取号照样走慢路径。删键的效果是下次取号按
// GREATEST(next_seq, max(seq)) + 安全余量重新装载,不会再与已提交的 seq 重叠。
// 触发条件是新旧实现的关键区别:旧实现用跨 goroutine 的 "seq > last" 猜测键被重建,
// 并发下必然误判(会把健康计数器删掉);这里只有拿到 23505 这份权威证据才删,不会误伤。
func RecoverSeqKey(ctx context.Context, convID string) {
	recoverSeqKey(ctx, db.Redis(), convID)
}

// recoverSeqKey 依赖注入版(便于单测)。
func recoverSeqKey(ctx context.Context, rdb *redis.Client, convID string) {
	metrics.IncSeqRebuild()
	seqInitialized.Delete(convID)
	if err := rdb.Del(ctx, seqKey(convID)).Err(); err != nil {
		slog.Warn("重建 seq 键失败(下一次取号仍会走慢路径)", "conv", convID, "err", err)
	}
}

// nextSeqWith 发号核心逻辑(依赖注入版,便于单测):
//   - 快路径:键已存在 → INCR;
//   - 键缺失 → 装载 PG 初始值 → Lua「GET or SET(装载值) + INCR」原子;
//   - Redis 故障 → 降级 DB 行锁(loadInit/bump 由调用方注入)。
func nextSeqWith(ctx context.Context, rdb *redis.Client, convID string,
	loadInit func(context.Context) (int64, error),
	bump func(context.Context) (int64, error),
) (int64, error) {
	key := seqKey(convID)

	// 键已存在 → INCR 单命令。
	if _, err := rdb.Get(ctx, key).Int64(); err == nil {
		if seq, ierr := rdb.Incr(ctx, key).Result(); ierr == nil {
			return seq, nil
		}
	}

	// 键缺失:查 PG 初始值 → Lua 原子「GET or SET + INCR」。
	init, err := loadInit(ctx)
	if err != nil {
		return 0, err
	}
	seq, err := seqLua.Run(ctx, rdb, []string{key}, init).Int64()
	if err != nil {
		// Redis 故障:降级回 DB 行锁路径。
		return bump(ctx)
	}
	return seq, nil
}

// loadNextSeqFromPG 读 PG 高水位(conversations.next_seq 是已发放的最大 seq;会话不存在返回 0,
// 全新会话装载 0 后经 Lua INCR 得首条 seq=1)。
func loadNextSeqFromPG(ctx context.Context, convID string) (int64, error) {
	// 装载值 = GREATEST(conversations.next_seq, messages 表实际最大 seq):
	// checkpoint 滞后于 Redis 最多一个周期(60s),若 Redis 键丢失后仅按 next_seq 装载,
	// 新发消息 seq 会与已入库消息重叠;取 DB 实际最大值保证恢复后严格单调。
	// max(seq) 走 (conversation_id, seq) 索引;conversation_id 同时是分区键,查询只扫一个分区。
	// 装载仅在键缺失时发生,成本可忽略。
	var base int64
	err := db.PG().QueryRow(ctx,
		`SELECT GREATEST(c.next_seq, COALESCE((SELECT max(seq) FROM messages WHERE conversation_id = $1), 0))
		 FROM conversations c WHERE c.id = $1`, convID).Scan(&base)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	// 安全余量:发号(message.go)与 INSERT 不在同一事务,max(seq) 在 READ COMMITTED 下
	// 看不到在途事务已分配的号,纯装载必然落后 → 加余量把「撞在途」的概率降到 0。
	return addSeqMargin(base, seqLoadMargin()), nil
}

// defaultSeqLoadMargin 键丢失时的默认装载余量。
// 需大于「Redis 重启瞬间单会话的最大在途消息数」:普通会话几十条,热点会话数百条,
// 取 1000 对单会话足够;超热点大群建议开 AOF 而不是继续加大余量(余量=跳号)。
const defaultSeqLoadMargin int64 = 1000

// seqLoadMargin 装载余量,可用 SEQ_LOAD_MARGIN 覆盖(0 = 不加余量,仅测试用)。
func seqLoadMargin() int64 {
	if v, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("SEQ_LOAD_MARGIN")), 10, 64); err == nil && v >= 0 {
		return v
	}
	return defaultSeqLoadMargin
}

// addSeqMargin 给「已经发过号的会话」加安全余量。
// base<=0 表示全新会话(无 next_seq、无历史消息),此时不加余量,保持首条 seq=1。
func addSeqMargin(base, margin int64) int64 {
	if base <= 0 {
		return 0
	}
	return base + margin
}

// bumpSeqDB DB 行锁发号(Redis 故障时的降级路径)。
//
// SQL 与 Node 时期的稳态路径完全一致(UPDATE ... RETURNING),但这里只作为降级:
// 它会把同会话写入重新串行化(上限约 33 msg/s),所以绝不能在健康路径上使用。
// 保留它的价值是"Redis 挂了仍能发消息",代价是吞吐下降,属于可用性优先的取舍。
func bumpSeqDB(ctx context.Context, convID string) (int64, error) {
	var next int64
	err := db.PG().QueryRow(ctx,
		"UPDATE conversations SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq",
		convID).Scan(&next)
	return next, err
}

// allocScript 限流 + 幂等 + 发号合并为一次往返(方向 C)。
// 返回 {limited, deduped, seq};seq = -1 表示键缺失,调用方装载初值后走 seqLua。
//
// 顺序不可换:限流拒绝不发号、幂等命中不发号——否则会白占号,且重发会常态化跳号。
// 为什么不是 pipeline:pipeline 只省网络往返,命令之间仍可被其他客户端穿插,也无法按前一条
// 的结果决定后一条是否执行;Lua 在 Redis 内串行执行,才满足"先限流、再幂等、最后发号"的语义。
//
// 变更历史与收益口径:
//   - 旧实现是三次独立往返:限流 Lua → 幂等 EXISTS → 发号 INCR;
//   - 合并后实测 3.102 → 1.023 次/条(-67%),但端到端 p50 24→24ms 不变:省下的 3.71ms 中
//     2.80ms 被下游 PG 段排队吸收(队列守恒),净剩 0.91ms。因此收益只能写"Redis 命令量下降",
//     不能写"延迟/吞吐提升";真正的吞吐杠杆是组提交(每批一次 fsync)。
//
// Cluster 前置:三个 KEYS 必须同槽。当前键名(conv:rate: / msg:idem: / conv:seq:)没有 hash tag,
// 上 Redis Cluster 前要统一改成 {convID} 形式并做键迁移——改名等于丢号,必须连迁移一起做。
var allocScript = redis.NewScript(`
local max = tonumber(ARGV[1])
if max and max > 0 then
  local n = redis.call('INCR', KEYS[1])
  if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
  if n > max then return {1, 0, 0} end
end
if redis.call('EXISTS', KEYS[2]) == 1 then return {0, 1, 0} end
if redis.call('EXISTS', KEYS[3]) == 0 then return {0, 0, -1} end
return {0, 0, redis.call('INCR', KEYS[3])}
`)

// ErrConvRateLimited 会话热点限流拒绝(合并脚本内原子判定)。
var ErrConvRateLimited = errors.New("会话消息频率过高")

// AllocFallbackEnabled 合并 Lua 是否关闭(MSG_ALLOC_LUA=0 退回三段式,用于同轮 A/B)。
func AllocFallbackEnabled() bool { return os.Getenv("MSG_ALLOC_LUA") == "0" }

// 【IM-19】一次 Redis 往返就完成「限流判定 + 幂等判定 + 发号」,返回本会话的新 seq。
//
// 【执行流程】开 biz.alloc_seq span 并在 defer 里把 seq/deduped/error 记上去。回退模式
// (MSG_ALLOC_LUA=0)走三段式旧路径;否则把三个键(限流计数、幂等键、seq 计数器)交给 allocScript,
// 由 Lua 在 Redis 内串行执行:先判限流、再判幂等、最后 INCR —— 顺序不能换,否则被限流或被幂等的
// 消息会白占号。脚本返回 {limited,deduped,seq}:限流返回 ErrConvRateLimited,幂等返回 deduped=true,
// seq>=0 就是号;seq=-1 表示计数器还不存在,装载 PG 初值后用 seqLua 原子 SET+INCR。
// 脚本出错或返回结构异常就整体回退三段式(坑4),不在脚本失败后只补做其中一步。
func AllocSeq(ctx context.Context, convID string, senderID int64, clientMsgID string) (seq int64, deduped bool, err error) {
	ctx, span := observability.Tracer().Start(ctx, "biz.alloc_seq",
		trace.WithAttributes(
			attribute.String("conversation_id", convID),
			attribute.String("client_msg_id", clientMsgID),
			attribute.Bool("alloc.fallback", AllocFallbackEnabled()),
		),
	)
	defer func() {
		span.SetAttributes(
			attribute.Int64("alloc.seq", seq),
			attribute.Bool("alloc.deduped", deduped),
		)
		if err != nil && !errors.Is(err, ErrConvRateLimited) {
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
		}
		span.End()
	}()

	if AllocFallbackEnabled() {
		// 回退模式:限流由 handleUplink 前置判定(429 语义保持在原位置)
		return allocThreeSteps(ctx, convID, senderID, clientMsgID)
	}
	keys := []string{convRateKey(convID), idemKey(convID, senderID, clientMsgID), seqKey(convID)}
	r, err := allocScript.Run(ctx, db.Redis(), keys, convRateLimitMax.Load(), convRateWindowSec.Load()).Int64Slice()
	if err != nil || len(r) != 3 {
		slog.Warn("合并分配脚本失败,整体回退三段式", "conv", convID, "err", err)
		return allocThreeSteps(ctx, convID, senderID, clientMsgID)
	}
	switch {
	case r[0] == 1:
		span.SetAttributes(attribute.Bool("alloc.rate_limited", true))
		return 0, false, ErrConvRateLimited
	case r[1] == 1:
		return 0, true, nil
	case r[2] >= 0:
		markSeqInitialized(convID)
		rememberConv(convID)
		return r[2], false, nil
	}
	// 冷路径:键缺失,装载初值后原子 SET-NX + INCR(每个会话只走一次)
	init, err := loadNextSeqFromPG(ctx, convID)
	if err != nil {
		return 0, false, err
	}
	seq, err = seqLua.Run(ctx, db.Redis(), []string{seqKey(convID)}, init).Int64()
	if err != nil {
		return 0, false, err
	}
	markSeqInitialized(convID)
	rememberConv(convID)
	return seq, false, nil
}

// allocThreeSteps 三段式旧路径(回退/对照用):幂等 → 发号,各一次往返。
// 注意:限流**不在这里**做——回退模式下由 handleUplink 的前置 CheckConvRate 判定,
// 两处都做会把计数翻倍(实测 4.13 次/条、有效阈值被砍半)。
func allocThreeSteps(ctx context.Context, convID string, senderID int64, clientMsgID string) (int64, bool, error) {
	if hit, err := CheckIdempotency(ctx, convID, senderID, clientMsgID); err == nil && hit {
		return 0, true, nil
	}
	seq, err := NextSeq(ctx, convID)
	return seq, false, err
}

// ---- 幂等缓存(V3 §4.1:clientMsgId 去重前置到 Redis,DB 唯一约束兜底) ----

// idemLocal 本进程已处理过的幂等键(重发快速命中,省 Redis EXISTS 往返);
// 跨副本重发由 Redis EXISTS 兜底。无 TTL,靠容量护栏防膨胀(超限整体清空回落 Redis 路径)。
var (
	idemLocal sync.Map
	idemCount atomic.Int64
)

// CheckIdempotency 查幂等缓存:命中返回 true(调用方查库取首次结果,不再 INCR/INSERT)。
func CheckIdempotency(ctx context.Context, convID string, senderID int64, clientMsgID string) (hit bool, err error) {
	ctx, span := observability.Tracer().Start(ctx, "biz.idempotency.check",
		trace.WithAttributes(
			attribute.String("conversation_id", convID),
			attribute.String("client_msg_id", clientMsgID),
		),
	)
	defer func() {
		span.SetAttributes(attribute.Bool("idempotent.hit", hit))
		if err != nil {
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
		}
		span.End()
	}()
	key := idemKey(convID, senderID, clientMsgID)
	if _, ok := idemLocal.Load(key); ok {
		return true, nil
	}
	n, err := db.Redis().Exists(ctx, key).Result()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// MarkIdempotent 写入幂等缓存(SET NX + 短 TTL;命中失败(已存在)也视为成功)。
func MarkIdempotent(ctx context.Context, convID string, senderID int64, clientMsgID string) {
	ctx, span := observability.Tracer().Start(ctx, "biz.idempotency.mark",
		trace.WithAttributes(
			attribute.String("conversation_id", convID),
			attribute.String("client_msg_id", clientMsgID),
		),
	)
	defer span.End()
	key := idemKey(convID, senderID, clientMsgID)
	_ = db.Redis().SetNX(ctx, key, "1", 5*time.Minute).Err()
	idemLocal.Store(key, struct{}{})
	// 容量护栏:本地缓存过大时整体清空(回落 Redis 路径,正确性不受影响)。
	if idemCount.Add(1) > 1_000_000 {
		idemLocal.Clear()
		idemCount.Store(0)
	}
}

// ---- checkpoint:定期把 Redis 发号位点 GREATEST 写回 PG ----

var (
	knownConvs   = make(map[string]struct{})
	knownConvsMu sync.Mutex
)

func rememberConv(convID string) {
	knownConvsMu.Lock()
	knownConvs[convID] = struct{}{}
	knownConvsMu.Unlock()
}

func snapshotConvs() []string {
	knownConvsMu.Lock()
	defer knownConvsMu.Unlock()
	out := make([]string, 0, len(knownConvs))
	for k := range knownConvs {
		out = append(out, k)
	}
	knownConvs = make(map[string]struct{})
	return out
}

// StartCheckpointLoop 启动定期 checkpoint goroutine(每 interval 把本进程发过号的会话位点写回 PG)。
// 位点写入用 GREATEST 单调,乱序/并发 checkpoint 不会倒退。
func StartCheckpointLoop(ctx context.Context, interval time.Duration, logger *slog.Logger) {
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := CheckpointAll(ctx); err != nil {
					logger.Warn("seq checkpoint 失败", "err", err)
				}
			}
		}
	}()
}

// CheckpointAll 把本进程近期发过号的会话位点从 Redis 写回 PG(GREATEST 单调)。
//
// 两个设计点:
//   - 用 GREATEST 而不是覆盖:多副本各自 checkpoint 自己发过号的会话,同一会话的位点
//     可能由多个副本分段推进,取大保证任何并发/乱序写都不会让位点倒退;
//   - 只 checkpoint knownConvs:只包含本进程发过号的会话,避免全库扫描;
//     knownConvs 每次快照后清空,内存随"本进程活跃会话数"而不是"全站会话数"增长。
func CheckpointAll(ctx context.Context) error {
	rdb := db.Redis()
	for _, convID := range snapshotConvs() {
		v, err := rdb.Get(ctx, seqKey(convID)).Int64()
		if err != nil {
			if errors.Is(err, redis.Nil) {
				continue
			}
			return fmt.Errorf("读 %s: %w", seqKey(convID), err)
		}
		if _, err := db.PG().Exec(ctx,
			"UPDATE conversations SET next_seq = GREATEST(next_seq, $2) WHERE id = $1",
			convID, v); err != nil {
			return fmt.Errorf("checkpoint %s: %w", convID, err)
		}
	}
	return nil
}
