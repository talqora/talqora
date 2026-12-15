// 【IM 链路索引】序号即业务执行顺序:从 IM-01 顺着读,就是一次"客户端连上网关 → 发一条消息 → 对端收到"的完整路径。
//
//	IM-01 ws/server.go:Handler.ServeHTTP          取 cookie/query token 并验签,不通过直接 401
//	IM-02 ws/server.go:Handler.ServeHTTP          升级 WS、建连接、登记 presence、启动读写循环
//	IM-03 hub/hub.go:Hub.NewConn                配额校验 + 写本地索引 + 踢掉同设备旧连接
//	IM-04 presence/presence.go:Registry.Register 写在线表 presence 与设备全集
//	IM-05 hub/hub.go:Hub.Start                  起 readLoop/writeLoop 两个 goroutine
//	IM-06 hub/conn.go:Conn.readLoop             读上行帧,按通道能力选串行或并发派发
//	IM-07 hub/conn.go:Conn.dispatchLocal        本地消化 heartbeat:续约 + 回 ack + 修剪邮箱
//	IM-08 hub/conn.go:Conn.handleResume         重连后重放设备邮箱里的缺口帧
//	IM-09 mailbox/mailbox.go:Redis.Replay       从 ZSET 取 dseq > after 的缺口帧
//	IM-10 hub/conn.go:Conn.dispatchConcurrent   同 clientMsgId 去重 + 信号量限流后并发上行
//	IM-11 hub/conn.go:Conn.forward              网关→biz 传输段,单独建 span 与计时
//	IM-12 upstream/grpc.go:streamShard.forward  登记 pending、写流、等 UplinkAck
//	IM-13 upstream/grpc.go:streamShard.recvLoop 分发 ack/downlink,断流后退避重建
//	IM-14 hub/conn.go:Conn.deliverForwardResult 按成功/4xx/5xx 分类计数并回投客户端
//	IM-15 realtime/edge.go:EdgeServer.Stream    biz 侧流鉴权、登记副本流、每帧一个 goroutine
//	IM-16 realtime/handleUplink.go:HandleUplink 按帧 type 分发到各业务 handler
//	IM-17 realtime/handleUplink.go:handleMessageSend 校验/限流/查成员/落库
//	IM-18 realtime/handleUplink.go:handleMessageSend 落库后去重判定、在线过滤、扇出与 @ 旁路
//	IM-19 service/seq.go:AllocSeq              一次 Lua 完成限流 + 幂等 + 发号
//	IM-20 service/message.go:PersistMessage     群成员校验、会话兜底、换号重试落库
//	IM-21 service/message.go:persistWithSeq     稳态单条 INSERT;新成员入群才开事务
//	IM-22 service/seq.go:NextSeq               Redis INCR 快路径与 PG 装载慢路径
//	IM-23 service/seq.go:RecoverSeqKey         撞唯一索引后删计数器,下次按 DB 最大值重装
//	IM-24 service/downlink.go:PublishDownlink   瞬态帧进邮箱,其余帧定向直发或 pub/sub
//	IM-25 service/downlink.go:publishInboxFrame 每设备分配 dseq、入箱,再定向投递
//	IM-26 service/mailbox.go:AppendInbox       写设备邮箱 ZSET 并做环形修剪
//	IM-27 service/downlink.go:publishPlain      非邮箱帧:定向优先,失败回退 pub/sub
//	IM-28 service/downlink.go:FanoutDownlink    群扇出:批量查副本后直发,其余 pipeline 发布
//	IM-29 backplane/backplane.go:Run           网关订阅 gw:downlink 并路由到本地连接
//	IM-30 hub/hub.go:Hub.RouteToUser           按设备过滤投递,慢消费者直接逐出
//	IM-31 hub/conn.go:Conn.writeLoop           从 send 取帧真正写 socket,并定时发协议 ping
//	IM-32 service/downlink.go:HandleDownlinkMiss 收到网关 NACK 后按 traceID 补投 pub/sub
//	IM-33 hub/conn.go:Conn.close               断连清理:摘索引、摘 presence、通知 biz、关 socket
//	IM-34 api/chat_routes.go:handleMessages    REST 补拉历史消息(WS 丢帧时的兜底)
//
// Package ws 是客户端 WS 接入点:握手时从 cookie 验签 JWT 得到身份,升级连接,登记 presence,启动读写循环。
// 身份只认服务端验签结果,绝不信任客户端自报的 userId。
package ws

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/gateway/internal/auth"
	"github.com/our-chat/gateway/internal/hub"
	"github.com/our-chat/gateway/internal/metrics"
	"github.com/our-chat/gateway/internal/observability"
)

const tokenCookie = "token" // 与 biz 下发的登录 cookie 同名

// 【作用】WS 接入处理器:每次 HTTP 请求进来先验 JWT,再把连接升级成 WebSocket 交给 hub。
// 字段全是依赖,由 NewHandler 注入,Handler 本身不创建它们。
type Handler struct {
	hub            *hub.Hub           // 连接中枢:登记这条连接、启动读写循环、后续路由都靠它
	presence       presenceRegistrar  // 在线表写入口:握手成功后把连接登记进 Redis
	secret         []byte             // JWT 验签密钥,auth.Verify 用它校验 token
	log            *slog.Logger       // 结构化日志器
	allowedOrigins []string           // 允许握手的 Origin 白名单;空切片表示全部放行(dev 兼容)
	upgrader       websocket.Upgrader // HTTP→WS 升级器:4KB 读写缓冲 + Origin 校验回调
}

// 【作用】定义 Handler 需要的"在线表能力":只要求 Register 一个方法,不绑定具体实现。
//
// 【执行流程】Go 的接口是隐式实现:presence.Registry 只要写了这个方法就自动满足,不用声明 implements。
// 这里故意只收窄到 1 个方法——Handler 只在上线时登记,不需要 Refresh/Remove;
// 测试时可以传一个假实现,不必起 Redis。生产环境由 main 传入 *presence.Registry。
type presenceRegistrar interface {
	Register(ctx context.Context, userID int64, deviceID, socketID string) error
}

// 【作用】构造 Handler:保存依赖,并配置 WebSocket 升级器。
//
// 【执行流程】先把 5 个依赖填进结构体(返回指针,后续方法共用同一份,不复制);
// upgrader 单独赋值而不能写在字面量里,因为 CheckOrigin 要指向 hd.checkOrigin,
// 此时 hd 还没构造完。hd.checkOrigin 是"方法值"——已绑定接收者 hd 的函数,
// 类型正好是 Upgrader 要的 func(*http.Request) bool,握手时由 gorilla 回调它判断 Origin。
// 两个 4096 是单次读/写缓冲的字节数,不是连接缓冲区上限。
func NewHandler(h *hub.Hub, p presenceRegistrar, secret []byte, log *slog.Logger, allowedOrigins []string) *Handler {
	hd := &Handler{
		hub:            h,
		presence:       p,
		secret:         secret,
		log:            log,
		allowedOrigins: allowedOrigins,
	}
	hd.upgrader = websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 4096,
		CheckOrigin:     hd.checkOrigin,
	}
	return hd
}

// checkOrigin 校验握手 Origin:白名单为空放行一切(dev);非空时仅放行列表内 Origin;
// 无 Origin 头(非浏览器客户端,如 curl/压测脚本)放行。与 biz 的 CLIENT_ORIGINS 语义一致。
func (h *Handler) checkOrigin(r *http.Request) bool {
	if len(h.allowedOrigins) == 0 {
		return true
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	for _, o := range h.allowedOrigins {
		if o == origin {
			return true
		}
	}
	metrics.Handshakes.WithLabelValues("origin_rejected").Inc()
	return false
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 【IM-01】从 cookie 或 query 取出登录凭据并验签,验不过直接 401,不进入协议升级。
	//
	// 【执行流程】先看同名 cookie(Web 端),没有再看 query token(无 cookie 环境:原生端/CLI/测试脚本);
	// 两者都空就计 unauthorized 指标并回 401。拿到 token 交给 auth.Verify 用 JWT 密钥验签,
	// 失败同样 401 —— 先鉴权再升级,是为了不给非法请求白做一次 WebSocket 握手。
	token := ""
	if ck, err := r.Cookie(tokenCookie); err == nil && ck.Value != "" {
		token = ck.Value
	} else if q := r.URL.Query().Get("token"); q != "" {
		token = q
	}
	if token == "" {
		metrics.Handshakes.WithLabelValues("unauthorized").Inc()
		http.Error(w, "未认证:缺少登录凭据", http.StatusUnauthorized)
		return
	}
	ident, err := auth.Verify(token, h.secret)
	if err != nil {
		metrics.Handshakes.WithLabelValues("unauthorized").Inc()
		http.Error(w, "认证失败:登录凭据无效或已过期", http.StatusUnauthorized)
		return
	}

	// 【IM-02】把 HTTP 连接升级成 WS,建连接对象、登记 presence,最后交给 hub 启动读写循环。
	//
	// 【执行流程】Upgrade 失败时它内部已写过响应,直接 return;成功则生成随机 socketID,
	// 设备号取 query deviceId(缺省回落 socketID,保证每条连接唯一);
	// 接着建连接生命周期 span(与握手 span 用 link 关联而不是父子,因为连接寿命远长于一次 HTTP 请求);
	// NewConn 做配额校验,超限回 1012 关闭帧;presence.Register 带 3 秒超时,失败只告警
	// (在线表由 biz 读取时惰性过期兜底);最后 hub.Start 起两个 goroutine,HTTP 处理器本身返回。
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade 内部已写过响应
	}

	socketID := newSocketID()
	// 设备标识取握手自报值(query deviceId),缺省回落 socketID(每条连接唯一)。
	deviceID := r.URL.Query().Get("deviceId")
	if deviceID == "" {
		deviceID = socketID
	}

	// 连接生命周期 span:与 HTTP 握手 span 用 link 关联,而不是父子关系——
	// 父子：子 span 必须发生在父 span 的时间范围内，父 span 结束 = 这段流程结束。适合“调用 → 被调用”。
	// link：只记录“我和那个 span 有关”，但各自独立计时、各自独立 trace。适合“有因果关系但时间上不嵌套”的情况（异步、批处理、长连接）。
	// HTTP span 在 ServeHTTP 返回时就结束,连接还要存活几十分钟;消息 span 也通过 link 指向这条连接 span,避免把一条连接上的所有消息塞进同一个 trace。
	connCtx, connSpan := observability.Tracer().Start(context.Background(), "ws.connection",
		trace.WithSpanKind(trace.SpanKindInternal),
		trace.WithLinks(trace.LinkFromContext(r.Context())),
		trace.WithAttributes(
			attribute.Int64("user_id", ident.UserID),
			attribute.String("device_id", deviceID),
			attribute.String("socket_id", socketID),
		),
	)

	c, err := h.hub.NewConn(ident.UserID, deviceID, socketID, conn)
	if err != nil {
		connSpan.SetAttributes(attribute.String("ws.result", "over_quota"))
		connSpan.End()
		metrics.Handshakes.WithLabelValues("over_quota").Inc()
		_ = conn.WriteMessage(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "网关繁忙,请重试"))
		_ = conn.Close()
		return
	}
	c.AttachConnectionSpan(connCtx, connSpan)

	ctx, cancel := context.WithTimeout(connCtx, 3*time.Second)
	defer cancel()
	if err := h.presence.Register(ctx, ident.UserID, deviceID, socketID); err != nil {
		connSpan.RecordError(err)
		connSpan.SetStatus(codes.Error, err.Error())
		h.log.WarnContext(ctx, "presence 登记失败", "userId", ident.UserID, "err", err)
	}

	metrics.Handshakes.WithLabelValues("ok").Inc()
	h.log.InfoContext(connCtx, "连接建立", "userId", ident.UserID, "deviceId", deviceID)
	h.hub.Start(c)
}

func newSocketID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
