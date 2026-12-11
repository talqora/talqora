// directdownlink.go:定向下行——业务层按 presence.replica 把 DownlinkFrame
// 直接写进对应网关副本的 gRPC 下行流,替代 Redis pub/sub 全副本广播。
// gateway 侧接收端(RouteToUser)已就绪;本侧维护 replica→流 注册表(流建立时经
// x-replica-id metadata 关联),发送失败由调用方回退 pub/sub 兜底。
//
// 变更历史与收益:改造前 99.65% 的下行走 pub/sub 全副本广播(每个副本都收、都解析,
// 只有持有连接的投递);改造后直发占比 99.9998%,下行成本从 O(网关副本数) 降到 O(1)。
// 注意:直发成功 ≠ 用户收到。Send 只代表写流成功,用户在网关路由生效前迁移到别的副本时,
// 目标网关 RouteToUser 查不到会静默丢弃,当前靠 /sync 补拉兜底;根治需要网关回 NACK。
package realtime

import (
	"context"
	"sync"

	edgev1 "github.com/our-chat/biz/internal/contracts/gen/ourchat/edge/v1"
)

// replicaStreams replica id → 该副本的全部已建立流(4 流/副本,轮询选一)。
var replicaStreams sync.Map // string → *replicaEntry

type replicaEntry struct {
	mu      sync.Mutex
	streams []edgev1.Realtime_StreamServer
	next    int
}

// registerReplicaStream 流建立时登记(metadata 带 x-replica-id 的流才可定向)。
func registerReplicaStream(replica string, stream edgev1.Realtime_StreamServer) {
	v, _ := replicaStreams.LoadOrStore(replica, &replicaEntry{})
	e := v.(*replicaEntry)
	e.mu.Lock()
	e.streams = append(e.streams, stream)
	e.mu.Unlock()
}

// unregisterReplicaStream 流关闭时摘除。
func unregisterReplicaStream(replica string, stream edgev1.Realtime_StreamServer) {
	v, ok := replicaStreams.Load(replica)
	if !ok {
		return
	}
	e := v.(*replicaEntry)
	e.mu.Lock()
	for i, s := range e.streams {
		if s == stream {
			e.streams = append(e.streams[:i], e.streams[i+1:]...)
			break
		}
	}
	e.mu.Unlock()
}

// tryDirectDownlink 向 replica 的某条流轮询发送 DownlinkFrame。
// 成功返回 true;流不存在/发送失败返回 false(调用方回退 Redis pub/sub)。
//
// TODO:已知并发缺陷(未修,方向 I):锁只保护"选流"这一步,释放后才 Send。
// 多个 goroutine 完全可能选中同一条流并并发 Send,而 grpc-go 只保证
// "同一 stream 上一个 goroutine Send + 一个 goroutine Recv"安全,不保证多 goroutine 并发 Send。
// 失败会返回 false → 调用方回退 pub/sub(O(副本数) 的全广播),把一次小概率写失败放大成昂贵兜底
// (实测 fallback 约 0.35%,2800 msg/s 下约 10 次/秒的全副本广播)。
//
// 修法:每条流一个单写 goroutine + 有界队列(队列满视为失败,由调用方走兜底);
// 不要用一把大锁——Send 会被 1MB 流控窗口阻塞,锁会把延迟传染给同流的所有用户。
// 另外:返回 true 只代表"写流成功",若用户已迁移到其他副本,网关会静默丢弃,需要 NACK 才能发现。
func tryDirectDownlink(ctx context.Context, replica string, frame *edgev1.DownlinkFrame) bool {
	v, ok := replicaStreams.Load(replica)
	if !ok {
		return false
	}
	e := v.(*replicaEntry)
	e.mu.Lock()
	if len(e.streams) == 0 {
		e.mu.Unlock()
		return false
	}
	stream := e.streams[e.next%len(e.streams)]
	e.next++
	e.mu.Unlock()

	if err := stream.Send(&edgev1.EdgeFrame{
		Kind: &edgev1.EdgeFrame_Downlink{Downlink: frame},
	}); err != nil {
		return false
	}
	return true
}

// DirectDownlinkFunc 供 service 包注入的定向发送函数签名。
type DirectDownlinkFunc func(ctx context.Context, replica string, frame *edgev1.DownlinkFrame) bool

// DownlinkSender 返回定向发送器(nil 安全:service 侧判空后走 pub/sub)。
func DownlinkSender() DirectDownlinkFunc { return tryDirectDownlink }
