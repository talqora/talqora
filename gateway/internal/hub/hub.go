// Package hub 维护本副本持有的全部连接,并提供下行路由(把 backplane 收到的下行帧投给本地连接)。
// 网关无状态:连接的可发现状态(在哪台副本)全在 Redis presence,hub 只是本进程的 fd 索引。
package hub

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/our-chat/gateway/internal/metrics"
	"github.com/our-chat/gateway/internal/upstream"
)

// ErrOverQuota 表示本副本连接数已达硬上限,拒绝新连接(防 fd/内存爆)。
var ErrOverQuota = errors.New("网关连接数已达上限")

// presenceRegistry 是连接登记表的最小抽象,生产实现为 presence.Registry(Redis),
// 测试装配可用 fake 替换,避免硬依赖 Redis。
type presenceRegistry interface {
	Register(ctx context.Context, userID int64, deviceID, socketID string) error
	Refresh(ctx context.Context, userID int64, deviceID string) error
	Remove(ctx context.Context, userID int64, deviceID string) error
}

// mailboxReplayer 是设备邮箱读侧抽象:resume 重放缺口帧、心跳按 lastDseq 修剪。
// 生产实现为 mailbox.Redis;nil 时(测试装配)resume 直接回 resume.done{upto:0}。
type mailboxReplayer interface {
	Replay(ctx context.Context, userID int64, deviceID string, after int64) (frames [][]byte, upto int64, err error)
	Trim(ctx context.Context, userID int64, deviceID string, upto int64) error
}

type Hub struct {
	mu    sync.RWMutex
	conns map[int64]map[string]*Conn // userID → deviceId → 连接

	maxConns         int
	sendBuffer       int
	heartbeatTimeout time.Duration

	presence presenceRegistry
	upstream upstream.Upstream // 上行通道抽象(http 或 grpc 流实现)
	mailbox  mailboxReplayer   // 设备邮箱读侧(Resume 重放);nil 安全
	// concurrentUpstream 表示上行通道支持每连接并发上行(grpc 流);false 时读循环串行等回包(http 模式)。
	concurrentUpstream bool
	log                *slog.Logger
}

func New(maxConns, sendBuffer int, heartbeatTimeout time.Duration, p presenceRegistry, up upstream.Upstream, mb mailboxReplayer, log *slog.Logger) *Hub {
	concurrent := false
	if up != nil {
		concurrent = up.ConcurrentSafe()
	}
	return &Hub{
		conns:              make(map[int64]map[string]*Conn),
		maxConns:           maxConns,
		sendBuffer:         sendBuffer,
		heartbeatTimeout:   heartbeatTimeout,
		presence:           p,
		upstream:           up,
		mailbox:            mb,
		concurrentUpstream: concurrent,
		log:                log,
	}
}

// 【IM-03】构造连接对象并写进 hub 的本地索引;同 (userID, deviceID) 重连时踢掉旧连接。
//
// 【执行流程】
//  1. 先构造 Conn,四个字段决定这条连接怎么工作:
//     send:容量 sendBuffer 的有界 channel,下行帧先入队、由 writeLoop 慢慢写 socket;
//     队列满说明客户端读得太慢,enqueue 会返回 false 并逐出这条连接 —— 这是"背压支点",
//     慢客户端只牺牲自己,不会拖住整个网关。
//     sem(semaphore,信号量):容量 64 的 channel 当"计数信号量"用 —— 往里塞一个值等于占用
//     一个名额,取走一个等于归还;名额满时读循环阻塞,压力通过 TCP 收窗口传回客户端。
//     inflight:clientMsgId 集合,同一条消息重发时直接丢弃(在途去重)。
//     closed:关闭信号 channel。send 永远不 close —— 可能还有并发 goroutine 正在往里写,
//     close 一个还有写入者的 channel 会 panic;要停 writeLoop 就 close(closed),让它 select 到后退出。
//  2. 加写锁 h.mu(它保护 conns 这张全局表):
//     countLocked 先数当前连接总数,达到 maxConns 就返回 ErrOverQuota,ws 层据此回 1012 关闭帧;
//     conns 是两层 map:userId → deviceId → 连接,一个用户多设备各占一条;
//     同一设备重连时,先把旧连接读到 old(没有则为 nil),再用新连接覆盖表项。
//     old 的唯一用途是第 3 步调用 old.close()。覆盖只是"表里的指针换成新的",旧连接对象
//     本身还在运行:两个 goroutine 仍阻塞在它的 socket/channel 上,GC 不会替你关 socket、
//     也不会停 goroutine。fd 和 goroutine 一起泄漏,客户端还以为连着 —— 所谓"幽灵连接"。
//  3. 先解锁,再 old.close():
//     close 内部会回调 unregister,而 unregister 也要拿这把 h.mu;Go 的互斥锁不可重入,
//     持着锁再取同一把锁 = 自己等自己,永久死锁,所以必须 Unlock 之后再关。
//     close 本身幂等(sync.Once);unregister 只在 devices[deviceID] 仍等于自己时才删,
//     避免把刚覆盖上去的新连接误删。
//  4. Connections 指标 +1,返回新连接,由调用方启动读写循环。
func (h *Hub) NewConn(userID int64, deviceID, socketID string, ws *websocket.Conn) (*Conn, error) {
	c := &Conn{
		userID:   userID,
		deviceID: deviceID,
		socketID: socketID,
		ws:       ws,
		send:     make(chan outboundFrame, h.sendBuffer),
		hub:      h,
		closed:   make(chan struct{}),
		sem:      make(chan struct{}, inflightLimit),
		inflight: make(map[string]struct{}),
	}

	h.mu.Lock()
	if h.countLocked() >= h.maxConns {
		h.mu.Unlock()
		return nil, ErrOverQuota
	}
	devices := h.conns[userID]
	if devices == nil {
		devices = make(map[string]*Conn)
		h.conns[userID] = devices
	}
	old := devices[deviceID]
	devices[deviceID] = c
	h.mu.Unlock()

	if old != nil {
		old.close() // 同设备旧连接踢下线(close 幂等)
	}
	metrics.Connections.Inc()
	return c, nil
}

func (h *Hub) unregister(c *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	devices := h.conns[c.userID]
	if devices == nil {
		return
	}
	// 仅当索引里仍是这条连接才删——避免同设备重连后误删新连接。
	if devices[c.deviceID] == c {
		delete(devices, c.deviceID)
	}
	if len(devices) == 0 {
		delete(h.conns, c.userID)
	}
}

// 【IM-30】把一条下行帧投给某用户在本副本的连接,并按设备过滤;返回 false 表示本副本没这条用户的连接。
//
// 【执行流程】先在读锁里筛出目标连接:targetDeviceID 非空只投该设备(call:rejoin 属主路由),
// exceptDeviceID 非空投除它外的全部连接(read.sync 排除本端),两者都空投该用户全部连接(多端同收),
// 二者语义互斥由上游保证。一个目标都没有就计 dropped 并返回 false(问题 04:上游据此回 NACK)。
// 然后逐条 enqueue(非阻塞 channel 写):成功计 delivered;send 缓冲打满说明是慢消费者,
// 计 evicted 并 close 逐出它,不影响同用户其它连接。
func (h *Hub) RouteToUser(ctx context.Context, userID int64, targetDeviceID, exceptDeviceID string, payload []byte) bool {
	h.mu.RLock()
	devices := h.conns[userID]
	targets := make([]*Conn, 0, len(devices))
	for _, c := range devices {
		if targetDeviceID != "" && c.deviceID != targetDeviceID {
			continue
		}
		if exceptDeviceID != "" && c.deviceID == exceptDeviceID {
			continue
		}
		targets = append(targets, c)
	}
	h.mu.RUnlock()

	if len(targets) == 0 {
		metrics.Downlink.WithLabelValues("dropped").Inc() // 本副本无此用户连接(可能在别的副本)
		return false
	}
	delivered := false
	for _, c := range targets {
		if c.enqueue(ctx, payload) {
			metrics.Downlink.WithLabelValues("delivered").Inc()
			delivered = true
		} else {
			metrics.Downlink.WithLabelValues("evicted").Inc()
			metrics.Evicted.Inc()
			c.close() // 慢消费者:缓冲打满,逐出
		}
	}
	return delivered
}

func (h *Hub) countLocked() int {
	n := 0
	for _, devices := range h.conns {
		n += len(devices)
	}
	return n
}

// ShutdownAll 向全部存量连接写一条 close 帧(默认 1012 Service Restart),
// 引导客户端主动重连到其它副本,配合缩容/滚动发布的 drain 流程。
// 只发帧不关连接:让客户端侧先感知迁移,底层连接随后由 HTTP 服务关闭统一收尾。
func (h *Hub) ShutdownAll(code int, text string) {
	h.mu.RLock()
	all := make([]*Conn, 0)
	for _, devices := range h.conns {
		for _, c := range devices {
			all = append(all, c)
		}
	}
	h.mu.RUnlock()

	msg := websocket.FormatCloseMessage(code, text)
	for _, c := range all {
		// WriteControl 单条连接写失败只影响该连接,不阻塞批量流程。
		_ = c.ws.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
	}
}

// 【IM-05】给一条连接各起一个 goroutine:writeLoop 负责写下行,readLoop 负责收上行。
//
// 【执行流程】两个 goroutine 互不阻塞:读方向堵在 ws.ReadMessage 上,写方向堵在 send channel 上。
// readLoop 退出时 defer 调 close,close 关闭 closed 信号;writeLoop 见到 closed 或写失败即返回,
// 所以任一方向断掉,整条连接都会收尾,不会只剩半个循环泄漏。
func (h *Hub) Start(c *Conn) {
	go c.writeLoop()
	go c.readLoop()
}
