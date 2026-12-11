// Command gateway 是 our-chat 的无状态 Go 连接网关:承载 WS 连接生命周期 + 心跳 + JWT 握手
// + 订阅 backplane 下行 + 上行透传给 biz + 背压/配额 + Prometheus 指标。
// 上行通道两种模式(env GATEWAY_UPSTREAM):
//   - grpc:双向流(ourchat.edge.v1.Realtime/Stream),单长连接复用 + 异步确认(默认);
//   - http:每消息一次 POST /internal/gateway/uplink(历史部署的回滚通道)。
package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/gateway/internal/backplane"
	"github.com/our-chat/gateway/internal/config"
	edgev1 "github.com/our-chat/gateway/internal/contracts/gen/ourchat/edge/v1"
	"github.com/our-chat/gateway/internal/hub"
	"github.com/our-chat/gateway/internal/logx"
	"github.com/our-chat/gateway/internal/mailbox"
	"github.com/our-chat/gateway/internal/metrics"
	"github.com/our-chat/gateway/internal/observability"
	"github.com/our-chat/gateway/internal/presence"
	"github.com/our-chat/gateway/internal/upstream"
	"github.com/our-chat/gateway/internal/ws"
)

func main() {
	log := logx.Init()

	cfg, err := config.Load()
	if err != nil {
		log.Error("配置装载失败", "err", err)
		os.Exit(1)
	}
	log = log.With("replica", cfg.ReplicaID)

	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		log.Error("REDIS_URL 解析失败", "err", err)
		os.Exit(1)
	}
	rdb := redis.NewClient(opt)
	// 订阅连接必须独立于命令连接(进入订阅态后该连接不能再发普通命令)。
	subRdb := redis.NewClient(opt)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// OpenTelemetry:观测栈不可用时只降级为 no-op,不影响网关启动。
	if shutdown, terr := observability.Init(ctx, "our-chat-gateway", cfg.ReplicaID); terr != nil {
		log.Warn("OpenTelemetry 初始化失败,降级为 no-op", "err", terr)
	} else {
		defer func() {
			sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = shutdown(sctx)
		}()
	}

	// pprof 仅显式配置时开启，且必须绑定 loopback；生产不要对公网暴露。
	if addr := strings.TrimSpace(os.Getenv("GATEWAY_PPROF_ADDR")); addr != "" {
		host, _, herr := net.SplitHostPort(addr)
		ip := net.ParseIP(host)
		if herr != nil || (host != "localhost" && (ip == nil || !ip.IsLoopback())) {
			log.Warn("pprof 地址非 loopback，拒绝启动", "addr", addr)
		} else {
			go func() {
				log.Warn("pprof 监听(仅调试)", "addr", addr)
				if err := http.ListenAndServe(addr, nil); err != nil {
					log.Warn("pprof 退出", "addr", addr, "err", err)
				}
			}()
		}
	}

	if err := rdb.Ping(ctx).Err(); err != nil {
		log.Error("Redis 不可达", "err", err)
		os.Exit(1)
	}

	// Redis 连接池状态:presence 容量分析的核心证据(pool 默认 10×GOMAXPROCS)。
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				s := rdb.PoolStats()
				metrics.RedisPoolConns.WithLabelValues("total").Set(float64(s.TotalConns))
				metrics.RedisPoolConns.WithLabelValues("idle").Set(float64(s.IdleConns))
				metrics.RedisPoolConns.WithLabelValues("stale").Set(float64(s.StaleConns))
				metrics.RedisPoolMisses.Set(float64(s.Misses))
				metrics.RedisPoolTimeouts.Set(float64(s.Timeouts))
			}
		}
	}()

	reg := presence.New(rdb, cfg.HeartbeatTimeout, cfg.ReplicaID)

	// 上行通道装配:grpc 模式下 downlink 回调经原子引用路由到 hub(回调先于 hub 建立注册,
	// 帧真正到达时 hub 必已就绪)。grpc 未启用下行流时(onDownlink 非空即启用)仍走 Redis backplane。
	var router downlinkRouter
	var up upstream.Upstream
	var grpcCloser interface{ Close() error }
	if cfg.UpstreamMode == "grpc" {
		// 多后端:EDGE_GRPC_ADDR 逗号分隔(业务层多副本),每地址一组流池。
		onDownlink := func(f *edgev1.DownlinkFrame) bool { return router.route(f) }
		if len(cfg.EdgeGrpcAddrs) > 1 {
			mc, merr := upstream.NewMultiGrpc(cfg.EdgeGrpcAddrs, cfg.EdgeGrpcStreams, cfg.InternalToken, cfg.ReplicaID, log, onDownlink)
			if merr != nil {
				log.Error("gRPC 多后端初始化失败", "err", merr)
				os.Exit(1)
			}
			grpcCloser = mc
			up = mc
			log.Info("上行通道:grpc 流(多后端)", "addrs", cfg.EdgeGrpcAddrs, "streams/后端", cfg.EdgeGrpcStreams)
		} else {
			gc, gerr := upstream.NewGrpc(cfg.EdgeGrpcAddr, cfg.EdgeGrpcStreams, cfg.InternalToken, cfg.ReplicaID, log, onDownlink)
			if gerr != nil {
				log.Error("gRPC 上行通道初始化失败", "err", gerr)
				os.Exit(1)
			}
			grpcCloser = gc
			up = gc
			log.Info("上行通道:grpc 流", "addr", cfg.EdgeGrpcAddr, "streams", cfg.EdgeGrpcStreams)
		}
	} else {
		up = upstream.New(cfg.UpstreamBaseURL, cfg.InternalToken)
		log.Info("上行通道:http-per-message", "base", cfg.UpstreamBaseURL)
	}

	h := hub.New(cfg.MaxConns, cfg.SendBuffer, cfg.HeartbeatTimeout, reg, up, mailbox.NewRedis(rdb), log)
	router.h.Store(h)
	wsHandler := ws.NewHandler(h, reg, cfg.JWTSecret, log, cfg.AllowedOrigins)

	// 下行 backplane:订阅 gw:downlink 路由到本地连接,随 ctx 取消退出。
	// grpc 下行流(目标态)落地后此订阅退化为兜底通道,当前两条路径并存不冲突(id 幂等由业务层保证)。
	go func() {
		if err := backplane.Run(ctx, subRdb, h, log); err != nil && !errors.Is(err, context.Canceled) {
			log.Error("backplane 退出", "err", err)
		}
	}()

	mux := http.NewServeMux()
	mux.Handle("/ws", wsHandler)
	mux.Handle("/metrics", metrics.Handler())
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	// HTTP 面不经过网关:生产由 nginx 直连 biz,开发由 vite dev proxy 直连 biz。
	// 网关只承担长连接(/ws)与自身可观测端点,这样它的重启不影响 HTTP 面。
	// (容器探针在网关侧由 /healthz 承接;客户端侧的 /health 由 biz 提供。)

	srv := &http.Server{Addr: cfg.Addr, Handler: observability.HTTPMiddleware(mux)}
	go func() {
		log.Info("网关启动", "addr", cfg.Addr, "replica", cfg.ReplicaID, "maxConns", cfg.MaxConns)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("HTTP 服务退出", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	log.Info("收到退出信号,开始优雅关闭")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// drain:先向存量连接发 1012(Service Restart)引导客户端重连其它副本,再关 HTTP 服务。
	h.ShutdownAll(websocket.CloseServiceRestart, "gateway restarting")
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Error("HTTP 优雅关闭失败", "err", err)
	}
	if grpcCloser != nil {
		_ = grpcCloser.Close()
	}
	_ = rdb.Close()
	_ = subRdb.Close()
	log.Info("已退出")
}

// downlinkRouter 把 gRPC 下行帧原子转发到 hub(建连顺序解耦)。
type downlinkRouter struct {
	h atomic.Pointer[hub.Hub]
}

func (r *downlinkRouter) route(f *edgev1.DownlinkFrame) bool {
	ctx := observability.ExtractTraceparent(context.Background(), f.Traceparent)
	ctx, span := observability.Tracer().Start(ctx, "gateway.downlink",
		trace.WithSpanKind(trace.SpanKindConsumer),
		trace.WithAttributes(
			attribute.Int64("user_id", f.UserId),
			attribute.String("downlink.channel", "grpc"),
		),
	)
	defer span.End()
	if h := r.h.Load(); h != nil {
		ok := h.RouteToUser(ctx, f.UserId, f.TargetDeviceId, f.ExceptDeviceId, f.RawFrame)
		span.SetAttributes(attribute.Bool("gateway.delivered", ok))
		return ok
	}
	span.SetAttributes(attribute.Bool("gateway.delivered", false))
	return false // hub 未就绪:视为未命中,触发 NACK
}
