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

type Handler struct {
	hub            *hub.Hub
	presence       presenceRegistrar
	secret         []byte
	log            *slog.Logger
	allowedOrigins []string
	upgrader       websocket.Upgrader
}

// presenceRegistrar 只取 hub.presence 的 Register 一个方法,握手成功后把连接镜像进 Redis。
type presenceRegistrar interface {
	Register(ctx context.Context, userID int64, deviceID, socketID string) error
}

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
	// 先验签再升级:鉴权不过直接 401,不浪费一次协议升级。
	// token 通道:cookie(Web)优先,
	// 其次 query token(无 cookie 环境:原生端/CLI/测试脚本)。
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
	// HTTP span 在 ServeHTTP 返回时就结束,连接还要存活几十分钟;消息 span 也通过 link
	// 指向这条连接 span,避免把一条连接上的所有消息塞进同一个 trace。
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
