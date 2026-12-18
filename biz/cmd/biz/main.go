// biz:our-chat 业务层(Go 模块化单体,多副本无状态)。
// HTTP(gin) 与 gRPC edge 流服务双面;PG/Redis/MinIO 为唯一外部状态。
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	biz "github.com/our-chat/biz"
	"github.com/our-chat/biz/internal/api"
	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/db"
	"github.com/our-chat/biz/internal/logx"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/migrate"
	"github.com/our-chat/biz/internal/oauth"
	"github.com/our-chat/biz/internal/observability"
	"github.com/our-chat/biz/internal/realtime"
	"github.com/our-chat/biz/internal/service"
)

func main() {
	logger := logx.Init()
	if err := run(logger); err != nil {
		logger.Error("服务启动失败", "err", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	// 问题 06:REPLICA_ID 原来是死配置,接上 logger + 指标,多副本排障才能定位到副本。
	logger = logger.With("replica", cfg.ReplicaID)
	metrics.SetReplica(cfg.ReplicaID)

	ctx := context.Background()

	// OpenTelemetry:观测栈不可用时只降级为 no-op,不影响业务启动。
	if shutdown, terr := observability.Init(ctx, "our-chat-biz", cfg.ReplicaID); terr != nil {
		logger.Warn("OpenTelemetry 初始化失败,降级为 no-op", "err", terr)
	} else {
		defer func() {
			sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = shutdown(sctx)
		}()
	}

	// pprof 仅显式配置时开启，且必须绑定 loopback；生产不要对公网暴露。
	if addr := strings.TrimSpace(os.Getenv("BIZ_PPROF_ADDR")); addr != "" {
		host, _, herr := net.SplitHostPort(addr)
		ip := net.ParseIP(host)
		if herr != nil || (host != "localhost" && (ip == nil || !ip.IsLoopback())) {
			logger.Warn("pprof 地址非 loopback，拒绝启动", "addr", addr)
		} else {
			go func() {
				logger.Warn("pprof 监听(仅调试)", "addr", addr)
				if err := http.ListenAndServe(addr, nil); err != nil {
					logger.Warn("pprof 退出", "addr", addr, "err", err)
				}
			}()
		}
	}

	// 数据层三件套:PG / Redis / MinIO。任一失败 fail-fast。
	pool, err := db.NewPG(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	// 只读副本(未配置回退写库);副本池独立生命周期,关闭独立于写池。
	if roPool, rerr := db.NewRO(ctx, cfg.ReadOnlyDatabaseURL); rerr != nil {
		return rerr
	} else if roPool != pool {
		defer roPool.Close()
	}
	if _, err := db.NewRedis(ctx, cfg.RedisURL); err != nil {
		return err
	}
	if _, err := db.NewS3(cfg.S3); err != nil {
		return err
	}
	logger.Info("数据层连接就绪", "pg", cfg.DatabaseURL, "redis", cfg.RedisURL)

	// schema 迁移:golang-migrate embed + Prisma 基线自动 force。
	if err := migrate.Up(ctx, pool, biz.MigrationsFS); err != nil {
		return err
	}
	logger.Info("schema 迁移完成(golang-migrate)")

	// seq 发号 checkpoint 循环(每 60s 把 Redis 位点 GREATEST 写回 PG 兜底)
	service.StartCheckpointLoop(ctx, 60*time.Second, logger)

	// 会话热点限流装配(0=禁用,见 internal/service/ratelimit.go)
	service.SetConvRateLimit(cfg.ConvRateLimit.Max, cfg.ConvRateLimit.WindowMS)
	// 正文业务上限装配(0=禁用,问题 03,见 internal/service/contentlimit.go)
	service.SetMsgContentMaxBytes(cfg.MsgContentMaxBytes)
	// 定向下行 NACK 补投开关(问题 04,见 internal/service/downlink.go)
	service.SetDownlinkNackEnabled(cfg.DownlinkNackEnabled)
	// ringing 超时装配(呼叫可达性:超时未接自动收场 + 记未接来电,见 internal/service/missedcall.go)
	service.SetRingTimeout(cfg.RingTimeout)
	// token 计费单价装配(agent-server 上报的 tokens 按此折价)
	service.SetTokenPricing(cfg.Billing.PromptPricePer1K, cfg.Billing.CompletionPricePer1K)
	// Agent 深度融合:事件派发器装配(cfg.Agent.URL 为空则整体关闭)+ 后台推送 worker。
	// group_mention 走内存队列推送全量群消息事件走 message_outbox 轮询推送(见 AG-59)。
	// pusherCtx 随进程退出取消,worker 立即停止(见优雅关闭段)。
	service.SetAgentServer(cfg.Agent.URL, cfg.Agent.Token)
	pusherCtx, stopPusher := context.WithCancel(ctx)
	service.StartAgentEventPusher(pusherCtx, 2, logger)
	service.StartMessageOutboxPusher(pusherCtx, 2*time.Second, logger)
	defer stopPusher()
	if cfg.Agent.URL != "" {
		logger.Info("agent-server 事件通道已启用", "url", cfg.Agent.URL)
	}
	// 管理员账号 seed(env:ADMIN_USERNAME/ADMIN_PASSWORD,来自 GitHub Secrets;
	// 未配置时管理端登录不可用,不影响其它功能)
	if err := service.SeedAdminAccount(ctx, cfg.AdminUsername, cfg.AdminPassword); err != nil {
		return err
	}

	// OAuth IdP:seed 默认 client + 清理任务(密钥装载与端点挂载在 api 装配内完成)
	if err := oauth.SeedDefaultClient(ctx, oauth.SeedClient{
		ClientID:          "our-chat-web",
		ClientName:        "our-chat Web SPA",
		ClientType:        "public",
		RedirectURIs:      cfg.OAuth.WebRedirectURI,
		AllowedScopes:     []string{"openid", "profile", "email", "agent-server"},
		AllowedGrantTypes: []string{"authorization_code", "refresh_token"},
	}); err != nil {
		return err
	}
	oauth.StartCleanupLoop(ctx)

	// HTTP 面:gin 装配(路由/中间件见 internal/api)。
	router := api.NewRouter(cfg, logger)
	httpSrv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           observability.HTTPMiddleware(router),
		ReadHeaderTimeout: 10 * time.Second,
	}

	// 实时面:gRPC edge 流服务(gateway 经 GATEWAY_UPSTREAM=grpc 上行)。
	var edgeSrv *realtime.EdgeServer
	if cfg.EdgeGrpcEnabled {
		edgeSrv, err = realtime.StartEdge(cfg, logger)
		if err != nil {
			return err
		}
		// 定向下行:注入 gRPC 下行流发送器(下行经流定向,失败回退 pub/sub 兜底)。
		service.SetDirectDownlink(realtime.DownlinkSender())
	}

	errCh := make(chan error, 2)
	go func() {
		logger.Info("HTTP 服务启动", "addr", httpSrv.Addr)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	// 优雅关闭:SIGTERM/SIGINT → 停收新请求 → 终检 checkpoint → 收尾连接,10s 超时强制退出。
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGTERM, syscall.SIGINT)
	select {
	case sig := <-quit:
		logger.Info("收到信号,开始优雅关闭", "signal", sig.String())
	case err := <-errCh:
		return err
	}

	// 顺序很重要:先停 HTTP(不再收新请求并排空在途),再收 gRPC 流,
	// 最后才做 seq 终检 checkpoint。若先收 gRPC,长驻流会让进程卡在 GracefulStop 上,
	// HTTP 排空与 checkpoint 都执行不到(实测 10s 不退出,最终被 SIGKILL)。
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		logger.Error("HTTP 优雅关闭出错", "err", err)
	}
	if edgeSrv != nil {
		edgeSrv.GracefulStop()
	}
	realtime.FinalCheckpoint(context.Background(), logger)
	if rdb := db.Redis(); rdb != nil {
		_ = rdb.Close()
	}
	logger.Info("已优雅关闭,退出")
	return nil
}
