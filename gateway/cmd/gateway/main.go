// Command gateway 是 our-chat 的无状态 Go 连接网关:承载 WS 连接生命周期 + 心跳 + JWT 握手
// + 订阅 backplane 下行 + 上行透传给 biz + 背压/配额 + Prometheus 指标。
// 上行通道两种模式(env GATEWAY_UPSTREAM):
//   - grpc:双向流(ourchat.edge.v1.Realtime/Stream),单长连接复用 + 异步确认(默认);
//   - http:每消息一次 POST /internal/gateway/uplink(历史部署的回滚通道)。
package main

// 导入按用途分三组:标准库、第三方(WS / Redis / OTel)、本仓库 internal/*。
// 其中 `_ "net/http/pprof"` 是"空白导入"(下划线别名):代码里不引用包内任何符号,
// 只为触发它的 init() —— 把 /debug/pprof/* 调试端点注册进标准库默认路由表,
// 所以下面 pprof 监听用 http.ListenAndServe(addr, nil) 就能直接访问到这些端点。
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
	// 【作用】初始化日志器,并加载全部环境变量配置。
	//
	// 【执行流程】logx.Init 返回 *slog.Logger,按 LOG_FILE 决定只写 stdout 还是同时写文件;
	// config.Load 从环境变量读取端口、Redis 地址、令牌、连接上限、心跳等,必填项缺失会返回 error。
	// 这里 err != nil 就记日志 + os.Exit(1) 直接退出(启动期 fail-fast:配置不对就不要带病上线)。
	// 随后 log.With("replica", ...) 派生一个新 logger,之后每条日志都会自动带上 replica 字段。
	log := logx.Init()

	cfg, err := config.Load()
	if err != nil {
		log.Error("配置装载失败", "err", err)
		os.Exit(1)
	}
	log = log.With("replica", cfg.ReplicaID)

	// 【作用】把 REDIS_URL 字符串解析成 go-redis 的配置对象 opt。
	//
	// 【执行流程】ParseURL 接受 redis://[:密码@]主机:端口/库号 形式,解析失败直接退出;
	// 这一步只产出"配置"(地址、密码、超时、池大小等),并不建立连接,连接是下面 NewClient 时才懒建立。
	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		log.Error("REDIS_URL 解析失败", "err", err)
		os.Exit(1)
	}
	// 【作用】建两个 Redis 客户端连同一个实例:rdb 收发日常命令,subRdb 专职监听订阅。
	//
	// 【执行流程】NewClient 每调一次就新建一个客户端和一套独立连接池。rdb 用于 presence 读写、
	// 邮箱读取和连接池指标采集;subRdb 只给 backplane 订阅 gw:downlink —— 订阅是长期挂起等消息的
	// 阻塞操作,连接进入订阅态后不能再跑普通命令,所以单独一个客户端,既不抢命令连接,
	// 也不会被命令侧关闭连累。两者共用同一个 opt,要给订阅单独调参需先复制一份再改。
	rdb := redis.NewClient(opt)
	subRdb := redis.NewClient(opt)

	// 【作用】把 Ctrl+C / kill 信号转成 ctx.Done(),作为整个进程"该退出"的通知。
	//
	// 【执行流程】NotifyContext 在后台监听 SIGINT/SIGTERM,收到信号就取消返回的 ctx,
	// 下游所有 <-ctx.Done()(指标采集循环、backplane 订阅、末尾 main 的阻塞等待)随之返回;
	// defer stop() 保证 main 退出前注销监听。它只做退出通知、不带超时,
	// 需要超时的地方(Ping、下方 10s 优雅关闭)要另建 ctx。
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// OpenTelemetry:观测栈不可用时只降级为 no-op,不影响网关启动。
	if shutdown, terr := observability.Init(ctx, "our-chat-gateway", cfg.ReplicaID); terr != nil {
		log.Warn("OpenTelemetry 初始化失败,降级为 no-op", "err", terr)
	} else {
		// 【作用】进程退出前把 OTel 缓冲区里剩下的 span 冲刷上报,避免最后一批追踪数据丢失。
		//
		// 【执行流程】用 defer 登记一个匿名函数,main 返回前才执行(多个 defer 倒序执行,它登记早,
		// 所以排在下面 srv.Shutdown/rdb.Close 之后)。执行时先新建 3 秒超时的 ctx
		// (不能用外层 ctx,那时它已被信号取消),再调 shutdown 停掉后台上报协程、把剩余 span 发一次;
		// 结尾 defer cancel() 释放定时器,`_ =` 表示返回的 error 故意不处理(退出阶段报了也没法补救)。
		defer func() {
			sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = shutdown(sctx)
		}()
	}

	// 【作用】按需开启 Go 自带的性能分析端点(/debug/pprof/*),默认关闭,且只允许本机访问。
	//
	// 【执行流程】只有显式设置了 GATEWAY_PPROF_ADDR 才进入;先 net.SplitHostPort 把 "host:port" 拆开,
	// 再 net.ParseIP 判断 host 是不是 localhost 或回环 IP,不满足就只告警、不开启(防调试端点暴露公网)。
	// 检查通过就起一个后台协程跑 http.ListenAndServe(addr, nil) —— 第二个参数传 nil 表示使用
	// 标准库默认路由表,也就是上面空白导入注册的那些 pprof 端点;这个协程挂了只告警,不影响网关主流程。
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

	// 【作用】启动前确认 Redis 连得上,不通就直接退出。
	//
	// 【执行流程】Ping 发一条 PING 命令,go-redis 的方法都返回"结果对象",要再调 .Err() 才拿到 error;
	// 这里用 if 内联声明 err,作用域只到 if 结束。Redis 是网关的硬依赖(心跳、presence、邮箱、订阅全靠它),
	// 所以失败就 os.Exit(1),交给编排系统重启或摘掉本副本。
	if err := rdb.Ping(ctx).Err(); err != nil {
		log.Error("Redis 不可达", "err", err)
		os.Exit(1)
	}

	// 【作用】后台每 5 秒把 Redis 连接池状态上报成 Prometheus 指标,用于判断池是否快被打满。
	//
	// 【执行流程】go func(){...}() 起一个后台协程,不阻塞 main;协程里先建 5 秒周期的 Ticker
	// (defer t.Stop() 保证退出时停掉计时器),再用 for + select 同时等两个通道:
	// ctx.Done() 有值(进程要退出)就 return 结束协程;t.C 到点就取 PoolStats 里的
	// total/idle/stale 连接数、miss 次数、超时次数,逐个 Set 到对应 Gauge 指标上。
	// 这些数字是 presence 容量分析的核心证据(连接池默认容量是 10×GOMAXPROCS)。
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

	// 【作用】构造 presence 注册器:把"哪个用户在哪台网关的哪条连接上在线"写进 Redis。
	//
	// 【执行流程】presence.New 只保存三个依赖(Redis 客户端、连接 TTL = 心跳超时、副本 ID),不连 Redis;
	// 真正的写发生在 WS 握手成功后(Register 登记)和心跳续期时(Refresh 续 TTL),
	// 跨副本定向下行、在线人数统计都靠这份数据找到连接所在的网关。
	reg := presence.New(rdb, cfg.HeartbeatTimeout, cfg.ReplicaID)

	// 【作用】装配"客户端上行帧 → biz"的上行通道,同时准备好 biz 下行帧的接入口。
	//
	// 【执行流程】先声明三个零值变量:router(gRPC 下行帧的路由器)、up(上行通道,
	// 类型是接口 upstream.Upstream,具体实现待定)、grpcCloser(退出时要关的 gRPC 客户端,HTTP 模式保持 nil)。
	// 再按 GATEWAY_UPSTREAM 二选一:grpc 模式下定义 onDownlink 闭包(把 biz 推来的下行帧转给 router),
	// 地址是逗号分隔的多个就 NewMultiGrpc(每个后端一组流池),否则 NewGrpc 建单后端;
	// 非 grpc 模式则 New 出 HTTP 实现(每消息一次 POST /internal/gateway/uplink,没有下行流)。
	// HTTP 客户端和 gRPC 客户端都实现了同一个 Upstream 接口,所以都能赋给 up,
	// 后面的 hub 只调接口方法,不需要知道底层是哪种通道。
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

	// 【作用】创建连接中枢 hub(管理所有 WS 连接),再把它交给 gRPC 回调和 /ws 处理器使用。
	//
	// 【执行流程】hub.New 只做组装:连接配额 MaxConns、每连接发送缓冲 SendBuffer(缓冲满即判慢消费者并逐出)、
	// 心跳超时、presence 注册器、上行通道、邮箱读侧(断线重连后补发漏收的帧)、日志;
	// 它内部还会根据 up.ConcurrentSafe() 决定读循环是"串行等 ack"还是"可并发上行"。
	// 接着 router.h.Store(h) 把 hub 存进原子指针:gRPC 流可能在 hub 创建前就收到下行帧,
	// 用原子指针可以让回调先注册、后拿到 hub,既不用加锁也不会读到半成品。
	// 最后 ws.NewHandler 生成 /ws 的 HTTP 处理器,负责握手升级、JWT 校验、Origin 白名单和连接登记。
	h := hub.New(cfg.MaxConns, cfg.SendBuffer, cfg.HeartbeatTimeout, reg, up, mailbox.NewRedis(rdb), log)
	router.h.Store(h)
	wsHandler := ws.NewHandler(h, reg, cfg.JWTSecret, log, cfg.AllowedOrigins)

	// 【作用】起后台协程订阅 Redis 频道 gw:downlink,把 biz 发布的下行帧投给本副本上的连接。
	//
	// 【执行流程】backplane.Run 内部是 for-select 死循环、一直阻塞等频道消息,所以必须放进 goroutine,
	// 否则 main 后面的代码执行不到。ctx 取消时 Run 会返回 context.Canceled,这里用 errors.Is 判定并忽略,
	// 避免正常退出被记成错误日志;其它错误才打 Error。
	// 这是 gRPC 下行流之外的兜底通道,两条路径并存不冲突(帧 id 幂等由业务层保证)。
	go func() {
		if err := backplane.Run(ctx, subRdb, h, log); err != nil && !errors.Is(err, context.Canceled) {
			log.Error("backplane 退出", "err", err)
		}
	}()

	// 【作用】组装网关自己的 HTTP 路由表:只有 /ws 长连接、/metrics 指标、/healthz 存活探针三类端点。
	//
	// 【执行流程】http.NewServeMux 是标准库路由器,按路径匹配;Handle 接收"实现了 ServeHTTP 的对象"
	// (wsHandler 就是),HandleFunc 接收普通函数。/healthz 用闭包直接回 200 + "ok",
	// 参数写 `_ *http.Request` 表示这个请求对象用不到(空白标识符占位,避免"声明未使用"报错)。
	// 普通业务 HTTP 请求不经过网关(生产 nginx、开发 vite 直连 biz),网关只保留这三类端点,
	// 所以网关重启不影响 HTTP 面;容器探针由 /healthz 承接,客户端侧 /health 由 biz 提供。
	mux := http.NewServeMux()
	mux.Handle("/ws", wsHandler)
	mux.Handle("/metrics", metrics.Handler())
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	// 【作用】真正开始监听端口对外服务,并给整个 HTTP 面套上 OTel 中间件(自动建 server span)。
	//
	// 【执行流程】http.Server 只填地址和处理器,Handler 外面包一层 observability.HTTPMiddleware;
	// ListenAndServe 是阻塞调用,所以也放 goroutine。它返回的错误要区分:http.ErrServerClosed
	// 是下面 srv.Shutdown() 触发的正常关闭,忽略即可;其它错误(如端口被占)记日志后调 stop() ——
	// 主动取消外层 ctx,让 main 从 <-ctx.Done() 醒来,走与收到信号完全相同的优雅关闭流程。
	srv := &http.Server{Addr: cfg.Addr, Handler: observability.HTTPMiddleware(mux)}
	go func() {
		log.Info("网关启动", "addr", cfg.Addr, "replica", cfg.ReplicaID, "maxConns", cfg.MaxConns)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("HTTP 服务退出", "err", err)
			stop()
		}
	}()

	// 【作用】阻塞等退出信号,收到后按顺序优雅关闭:先让客户端迁走,再停服务、关上游、关 Redis。
	//
	// 【执行流程】<-ctx.Done() 让 main 卡在这里(启动期的活都在 goroutine 里跑);被唤醒后新建
	// 10 秒超时的 shutdownCtx 作为关闭窗口上限,然后依次:
	// 1) h.ShutdownAll 给每条存量 WS 连接发 1012(Service Restart)关闭帧,引导客户端立刻重连其它副本;
	// 2) srv.Shutdown 停止接收新连接,并在窗口内等在途请求结束;
	// 3) grpcCloser 非 nil 才关(HTTP 模式是 nil);4) 关两个 Redis 客户端。
	// 这里的 `_ =` 都是显式忽略关闭错误:进程都要退了,关失败也没法补救。
	<-ctx.Done()
	log.Info("收到退出信号,开始优雅关闭")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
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

// 【作用】gRPC 下行帧的路由器:把 biz 通过 gRPC 流推来的帧转交给本地 hub 投递。
//
// 【执行流程】唯一字段 h 是 atomic.Pointer[hub.Hub] —— 一个可以原子读写的指针,
// 多协程同时 Load/Store 不需要加锁(替代 mutex)。因为 gRPC 回调可能先于 hub 创建,
// 所以先注册回调、稍后 Store(hub),回调执行时 Load 出当前值即可,顺序问题被原子指针抹平。
type downlinkRouter struct {
	h atomic.Pointer[hub.Hub]
}

// 【作用】处理一条 gRPC 下行帧:恢复追踪上下文 → 投给本副本的目标连接 → 返回是否投递成功。
//
// 【执行流程】先按帧里的 traceparent 恢复父 span,再开一个 consumer 类型的子 span 并记上 user_id,
// span.End() 用 defer 登记,保证函数返回时一定收尾(包括中途 return)。
// 然后原子 Load 出 hub:非 nil 就调 RouteToUser(按 userId / 目标设备 / 排除设备投递),
// 把投递结果写进 span 并返回该 bool;hub 为 nil 说明还没初始化完,直接返回 false,
// 上层据此回 NACK,让 biz 重投或改走设备邮箱。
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
