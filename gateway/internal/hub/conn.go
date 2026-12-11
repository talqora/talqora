package hub

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/gateway/internal/metrics"
	"github.com/our-chat/gateway/internal/observability"
)

// Conn 是一条客户端 WS 连接。读写各跑一个 goroutine:
//   - readLoop:收上行帧 → 透传 biz / 处理心跳;
//   - writeLoop:从有界 send channel 取下行帧写出,并定时发协议 ping 保活。
//
// send 是有界 channel——这是背压的支点:打满即判定慢消费者并逐出,绝不让单个慢客户端拖垮网关。
//
// 上行模式随通道实现分化:
//   - http 模式(concurrentUpstream=false):读循环串行等回包(既有行为,天然背压);
//   - grpc 流模式(concurrentUpstream=true):读循环非阻塞派发到 goroutine,每连接 in-flight
//     信号量限并发(满时读循环阻塞,TCP 背压传导给客户端),同 clientMsgId 在途去重(重发帧丢弃,
//     复用首帧响应);ack 乱序回投按 clientMsgId 收敛(26-9-16 方案文档 §4.4)。
type Conn struct {
	userID   int64
	deviceID string
	socketID string

	ws   *websocket.Conn
	send chan outboundFrame
	hub  *Hub

	// grpc 并发上行状态
	inflightMu sync.Mutex
	inflight   map[string]struct{} // clientMsgId 在途集合(同键去重)
	sem        chan struct{}       // 每连接 in-flight 上限

	closed    chan struct{} // 关闭信号(enqueue/writeLoop 据此退出,send 永不关闭防 panic)
	closeOnce sync.Once

	// 连接生命周期 trace:由 ws 层在 NewConn 后挂载,close 时结束。
	// 消息 span 用 link 指向它,而不是 parent——否则一条连接上的所有消息会落在同一个 trace 里。
	connCtx  context.Context
	connSpan trace.Span
}

// AttachConnectionSpan 挂载连接生命周期 span(必须在 Start 前调用)。
func (c *Conn) AttachConnectionSpan(ctx context.Context, span trace.Span) {
	c.connCtx = ctx
	c.connSpan = span
}

// messageSpanOptions 返回消息 span 的启动选项:关联连接 span。
func (c *Conn) messageSpanOptions() []trace.SpanStartOption {
	if c.connCtx == nil {
		return nil
	}
	return []trace.SpanStartOption{trace.WithLinks(trace.LinkFromContext(c.connCtx))}
}

// localCtx 返回本地帧使用的上下文（连接 span）；测试装配未挂载时回退 background。
func (c *Conn) localCtx() context.Context {
	if c.connCtx != nil {
		return c.connCtx
	}
	return context.Background()
}

// 每连接并发上行的 in-flight 上限:满时读循环阻塞(自然背压),防单连接无限堆积。
const inflightLimit = 64

// 上行帧只解出 type 与 data.clientMsgId(用于错误帧关联与同键去重),其余字段原样透传给 biz。
type inboundFrame struct {
	Type string `json:"type"`
	Data struct {
		ClientMsgID string `json:"clientMsgId"`
		LastDseq    int64  `json:"lastDseq"` // heartbeat/resume 携带的客户端已确认位点
	} `json:"data"`
	// Traceparent 是客户端可选的 W3C traceparent（顶层字段，不影响 data 的 JSON 语义）。
	// 有值时 gateway.message.send 继承客户端 trace；无值时由网关新建 trace。
	Traceparent string `json:"traceparent"`
}

func (f *inboundFrame) lastDseq() int64 { return f.Data.LastDseq }

// parentContext 从客户端帧恢复父上下文；非法/空值回退为 root。
func (f *inboundFrame) parentContext() context.Context {
	ctx := context.Background()
	if f.Traceparent != "" {
		ctx = observability.ExtractTraceparent(ctx, f.Traceparent)
	}
	return ctx
}

// outboundFrame 把 payload 与产生它的 trace context 一起入队。
// writeLoop 据此建 gateway.downlink.write span，才能把“入队”和“真正写 socket”分开。
type outboundFrame struct {
	payload []byte
	ctx     context.Context
}

// enqueue 非阻塞投递一条下行帧。返回 false 表示 send 缓冲已满(慢消费者),调用方据此逐出连接。
// 用 select-default 而非阻塞写:下行扇出绝不能因为某条连接读得慢而卡住整个 backplane 循环。
func (c *Conn) enqueue(ctx context.Context, payload []byte) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-c.closed:
		return false
	default:
	}
	select {
	case c.send <- outboundFrame{payload: payload, ctx: ctx}:
		return true
	default:
		return false
	}
}

// close 幂等关闭:摘 presence、出 hub 注册表、通知 biz 断连、关底层 ws。
// 不 close send channel(并发上行 goroutine 可能仍在 enqueue,close 会导致 panic);
// writeLoop 以 closed 信号与 ws 写失败退出。
func (c *Conn) close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.hub.unregister(c)
		base := c.connCtx
		if base == nil {
			base = context.Background()
		}
		ctx, cancel := context.WithTimeout(base, 3*time.Second)
		defer cancel()
		if err := c.hub.presence.Remove(ctx, c.userID, c.deviceID); err != nil {
			c.hub.log.WarnContext(ctx, "presence 摘除失败", "userId", c.userID, "deviceId", c.deviceID, "err", err)
		}
		// 通知业务层(biz)连接已断开(通话 grace 重连等)。
		// upstream 为 nil 仅出现在测试装配,跳过。
		if c.hub.upstream != nil {
			if err := c.hub.upstream.NotifyDisconnect(ctx, c.userID, c.deviceID); err != nil {
				c.hub.log.WarnContext(ctx, "断连通知失败", "userId", c.userID, "deviceId", c.deviceID, "err", err)
			}
		}
		_ = c.ws.Close()
		metrics.Connections.Dec()
		if c.connSpan != nil {
			c.connSpan.End()
		}
	})
}

func (c *Conn) readLoop() {
	defer c.close()

	c.ws.SetReadLimit(1 << 20) // 单帧上限 1MB,防超大帧打爆内存
	_ = c.ws.SetReadDeadline(time.Now().Add(c.hub.heartbeatTimeout))
	// 协议层 pong 续期读截止:客户端回应网关 ping,即视为存活。
	c.ws.SetPongHandler(func(string) error {
		_ = c.ws.SetReadDeadline(time.Now().Add(c.hub.heartbeatTimeout))
		return nil
	})

	for {
		_, raw, err := c.ws.ReadMessage()
		if err != nil {
			return // 连接断开/超时/读错,统一走 defer close
		}
		if c.hub.concurrentUpstream {
			c.dispatchConcurrent(raw)
		} else {
			c.dispatch(raw)
		}
	}
}

// dispatchLocal 处理网关本地帧(心跳/resume),返回 true 表示已本地消化、无需透传 biz。
func (c *Conn) dispatchLocal(raw []byte) bool {
	var f inboundFrame
	if err := json.Unmarshal(raw, &f); err != nil {
		c.enqueue(c.localCtx(), errorFrame("帧不是合法 JSON", ""))
		return true
	}

	// 应用层心跳:续约 presence TTL + 推后读截止,并回 heartbeat.ack 供客户端做活性探测
	// (后台归来时发 heartbeat 等 ack,1.5s 未回即重连)。
	if f.Type == "heartbeat" {
		_ = c.ws.SetReadDeadline(time.Now().Add(c.hub.heartbeatTimeout))
		base := c.connCtx
		if base == nil {
			base = context.Background()
		}
		ctx, cancel := context.WithTimeout(base, 3*time.Second)
		defer cancel()
		if err := c.hub.presence.Refresh(ctx, c.userID, c.deviceID); err != nil {
			c.hub.log.WarnContext(ctx, "presence 续约失败", "userId", c.userID, "err", err)
		}
		ack := map[string]any{"type": "heartbeat.ack", "data": map[string]any{"t": time.Now().UnixMilli()}}
		if b, err := json.Marshal(ack); err == nil {
			c.enqueue(ctx, b)
		}
		// 顺带按 lastDseq 修剪邮箱(已确认帧不需要再重放);异步执行不阻塞读循环。
		if last := f.lastDseq(); last > 0 && c.hub.mailbox != nil {
			go func() {
				ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel2()
				if err := c.hub.mailbox.Trim(ctx2, c.userID, c.deviceID, last); err != nil {
					c.hub.log.Warn("邮箱修剪失败", "userId", c.userID, "deviceId", c.deviceID, "err", err)
				}
			}()
		}
		return true
	}

	// resume:重连后客户端请求重放设备邮箱中 lastDseq 之后的缺口帧(瞬态事件:来电/未接等)。
	if f.Type == "resume" {
		c.handleResume(f.lastDseq())
		return true
	}
	return false
}

// handleResume 重放缺口帧并按 dseq 升序入队,最后回 resume.done{upto}。
// 邮箱不可用/为空时立即回 resume.done{upto:lastDseq},客户端靠 REST 重同步兜底。
// 写缓冲打满(慢消费者)即中止剩余重放——客户端下次 resume 会重新索要未确认部分。
func (c *Conn) handleResume(lastDseq int64) {
	if c.hub.mailbox == nil {
		c.enqueue(c.localCtx(), resumeDoneFrame(lastDseq))
		return
	}
	ctx, cancel := context.WithTimeout(c.localCtx(), 5*time.Second)
	defer cancel()
	frames, upto, err := c.hub.mailbox.Replay(ctx, c.userID, c.deviceID, lastDseq)
	if err != nil {
		c.hub.log.WarnContext(ctx, "resume 重放失败", "userId", c.userID, "deviceId", c.deviceID, "err", err)
		c.enqueue(ctx, resumeDoneFrame(lastDseq))
		return
	}
	for _, fr := range frames {
		if !c.enqueue(ctx, fr) {
			break // 慢消费者:中止重放(剩余帧下次 resume 再要)
		}
	}
	c.enqueue(ctx, resumeDoneFrame(upto))
}

// resumeDoneFrame 构造 resume.done 帧:upto 为重放后的最大 dseq(客户端据此继续去重)。
func resumeDoneFrame(upto int64) []byte {
	b, _ := json.Marshal(map[string]any{"type": "resume.done", "data": map[string]any{"upto": upto}})
	return b
}

// dispatch 串行上行(http 模式):透传 biz 拿同步响应,回投发送方。网关不解析业务语义。
func (c *Conn) dispatch(raw []byte) {
	if c.dispatchLocal(raw) {
		return
	}

	var f inboundFrame
	_ = json.Unmarshal(raw, &f) // dispatchLocal 已校验合法 JSON(非法会回错误帧并返回)

	opts := []trace.SpanStartOption{
		trace.WithSpanKind(trace.SpanKindProducer),
		trace.WithAttributes(
			attribute.String("client_msg_id", f.Data.ClientMsgID),
			attribute.Int64("user_id", c.userID),
			attribute.String("device_id", c.deviceID),
		),
	}
	opts = append(opts, c.messageSpanOptions()...)
	ctx, span := observability.Tracer().Start(f.parentContext(), "gateway.message.send", opts...)
	defer span.End()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, code, err := c.forward(ctx, raw, f.Data.ClientMsgID)
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
	} else {
		span.SetAttributes(attribute.Int("gateway.code", int(code)))
	}
	c.deliverForwardResult(ctx, resp, code, err, f.Data.ClientMsgID)
}

// dispatchConcurrent 并发上行(grpc 流模式):读循环非阻塞派发,由上游异步确认。
//   - 同 clientMsgId 在途去重:重发帧直接丢弃,首帧响应回投后客户端收敛(服务端幂等);
//   - in-flight 信号量满时阻塞读循环(TCP 背压传导),不无限堆积 goroutine;
//   - 回投在派发 goroutine 内完成,乱序无妨(ack 按 clientMsgId 收敛)。
//
// 注意:sem 是"每连接"上限(默认 64),不是全局上限。1 万连接仍有 64 万潜在在途,
// 真正的全局背压要靠业务层有界 worker 池(方向 I);本层只保证单连接不无限膨胀。
func (c *Conn) dispatchConcurrent(raw []byte) {
	if c.dispatchLocal(raw) {
		return
	}

	var f inboundFrame
	_ = json.Unmarshal(raw, &f)
	cid := f.Data.ClientMsgID

	if cid != "" {
		c.inflightMu.Lock()
		if _, dup := c.inflight[cid]; dup {
			c.inflightMu.Unlock()
			return // 同键在途:重发帧丢弃(首帧响应回投后客户端收敛)
		}
		c.inflight[cid] = struct{}{}
		c.inflightMu.Unlock()
	}

	c.sem <- struct{}{} // 背压:in-flight 满则阻塞读循环(信号量跨 goroutine 传递,释放见下)

	go func() {
		defer func() {
			<-c.sem
			if cid != "" {
				c.inflightMu.Lock()
				delete(c.inflight, cid)
				c.inflightMu.Unlock()
			}
		}()

		opts := []trace.SpanStartOption{
			trace.WithSpanKind(trace.SpanKindProducer),
			trace.WithAttributes(
				attribute.String("client_msg_id", cid),
				attribute.Int64("user_id", c.userID),
				attribute.String("device_id", c.deviceID),
			),
		}
		opts = append(opts, c.messageSpanOptions()...)
		ctx, span := observability.Tracer().Start(f.parentContext(), "gateway.message.send", opts...)
		defer span.End()
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		resp, code, err := c.forward(ctx, raw, cid)
		if err != nil {
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
		} else {
			span.SetAttributes(attribute.Int("gateway.code", int(code)))
		}
		c.deliverForwardResult(ctx, resp, code, err, cid)
	}()
}

// forward 是「网关 → biz」这一段:单独成 span,便于区分传输耗时与 biz 处理耗时。
// metrics.UplinkDuration 仍量这一段(保持历史口径:从收帧到拿到 biz ack 前的上游耗时)。
func (c *Conn) forward(ctx context.Context, raw []byte, cid string) ([]byte, int32, error) {
	start := time.Now()
	ctx, span := observability.Tracer().Start(ctx, "gateway.message.forward",
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(
			attribute.String("client_msg_id", cid),
			attribute.Int64("user_id", c.userID),
			attribute.String("device_id", c.deviceID),
		),
	)
	defer span.End()
	resp, code, err := c.hub.upstream.Forward(ctx, c.userID, c.deviceID, raw)
	metrics.ObserveUplinkWithExemplar(ctx, time.Since(start).Seconds())
	span.SetAttributes(attribute.Int("gateway.code", int(code)))
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
	}
	return resp, code, err
}

// deliverForwardResult 按 Forward 结果分类计数并回投(问题:429 在网关被折叠的修复落点)。
//   - err != nil:传输/上游故障 → upstream_error + 通用错误帧;
//   - 4xx:业务拒绝(429 限流/403 无权/400 参数) → rejected_biz + 原样回帧(含 clientMsgId);
//   - 5xx:服务端错误 → upstream_error + 通用错误帧;
//   - 其余:成功 → ok + 原样回帧。
func (c *Conn) deliverForwardResult(ctx context.Context, resp []byte, code int32, err error, cid string) {
	ctx, span := observability.Tracer().Start(ctx, "gateway.message.ack",
		trace.WithAttributes(attribute.String("client_msg_id", cid)),
	)
	defer span.End()
	span.SetAttributes(attribute.Int("gateway.code", int(code)))
	if err != nil {
		metrics.Uplink.WithLabelValues("upstream_error").Inc()
		span.SetAttributes(attribute.String("gateway.result", "upstream_error"))
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
		c.hub.log.WarnContext(ctx, "上行透传失败", "userId", c.userID, "err", err)
		// 错误帧必须带 clientMsgId:客户端据此收敛 pending,不再依赖超时重发(26-9-16 根因 E3)。
		c.enqueue(ctx, errorFrame("消息发送失败", cid))
		return
	}
	switch {
	case code >= 400 && code < 500:
		metrics.Uplink.WithLabelValues("rejected_biz").Inc()
		span.SetAttributes(attribute.String("gateway.result", "rejected_biz"))
		if len(resp) > 0 {
			c.enqueue(ctx, resp)
		}
	case code >= 500:
		metrics.Uplink.WithLabelValues("upstream_error").Inc()
		span.SetAttributes(attribute.String("gateway.result", "upstream_error"))
		c.hub.log.WarnContext(ctx, "上行透传失败(服务端错误)", "userId", c.userID, "code", code)
		c.enqueue(ctx, errorFrame("消息发送失败", cid))
	default:
		metrics.Uplink.WithLabelValues("ok").Inc()
		span.SetAttributes(attribute.String("gateway.result", "ok"))
		if len(resp) > 0 {
			c.enqueue(ctx, resp)
		}
	}
}

func (c *Conn) writeLoop() {
	// 协议 ping 间隔取心跳超时的 ~0.4,确保超时窗口内至少探测一次存活。
	pingInterval := c.hub.heartbeatTimeout * 2 / 5
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-c.closed:
			return
		case out := <-c.send:
			// 真正的 socket 写：与“入队”分开，慢客户端会在这里体现。
			_, span := observability.Tracer().Start(out.ctx, "gateway.downlink.write",
				trace.WithSpanKind(trace.SpanKindProducer),
				trace.WithAttributes(
					attribute.Int64("user_id", c.userID),
					attribute.String("device_id", c.deviceID),
					attribute.Int("gateway.write.bytes", len(out.payload)),
				),
			)
			_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			err := c.ws.WriteMessage(websocket.TextMessage, out.payload)
			if err != nil {
				span.RecordError(err)
				span.SetStatus(codes.Error, err.Error())
			}
			span.End()
			if err != nil {
				return
			}
		case <-ticker.C:
			_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.ws.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// errorFrame 构造错误回投帧。clientMsgID 非空时带上,让客户端可收敛 pending(26-9-16 根因 E3)。
func errorFrame(msg, clientMsgID string) []byte {
	data := map[string]string{"message": msg}
	if clientMsgID != "" {
		data["clientMsgId"] = clientMsgID
	}
	b, _ := json.Marshal(map[string]any{"type": "message.error", "data": data})
	return b
}
