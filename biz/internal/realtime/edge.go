// Package realtime 是 gRPC edge 流服务(ourchat.edge.v1.Realtime/Stream)。
// 承接 gateway 上行帧(UplinkFrame→业务→ack)与断连通知(ConnClosed)。
package realtime

import (
	"context"
	"log/slog"
	"net"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/metadata"

	"github.com/our-chat/biz/internal/config"
	edgev1 "github.com/our-chat/biz/internal/contracts/gen/ourchat/edge/v1"
	"github.com/our-chat/biz/internal/metrics"
)

// EdgeServer 实现 Realtime/Stream 双向流。
type EdgeServer struct {
	edgev1.UnimplementedRealtimeServer
	cfg    *config.Config
	logger *slog.Logger
	grpc   *grpc.Server
	health *health.Server
}

// StartEdge 启动 gRPC 流服务(仅内网)。失败(端口占用等)返回 error 由调用方决定退出。
func StartEdge(cfg *config.Config, logger *slog.Logger) (*EdgeServer, error) {
	lis, err := net.Listen("tcp", cfg.EdgeGrpcAddr)
	if err != nil {
		return nil, err
	}
	s := &EdgeServer{cfg: cfg, logger: logger}
	srv := grpc.NewServer(
		// 帧上限与 gateway WS 读限对齐(1MB):防超大帧瞬时分配峰值。
		grpc.MaxRecvMsgSize(1<<20),
		// keepalive 匹配:gateway 客户端 Time=30s 空闲 ping;默认 MinTime=5min 会把 30s 间隔的
		// ping 判违规(>2 次 GOAWAY "too_many_pings",约 90s 周期断连,已实测验证)。
		grpc.KeepaliveEnforcementPolicy(keepalive.EnforcementPolicy{
			MinTime:             20 * time.Second,
			PermitWithoutStream: true,
		}),
		// server 主动探活:60s 空闲发 ping,20s 无响应判死,尽快感知 gateway 副本死亡。
		grpc.KeepaliveParams(keepalive.ServerParameters{
			Time:    60 * time.Second,
			Timeout: 20 * time.Second,
		}),
		// 流控窗口调大:减少小消息高频下的 WINDOW_UPDATE 往返,不增稳态内存。
		grpc.InitialWindowSize(1<<20),
		grpc.InitialConnWindowSize(1<<20),
	)
	s.grpc = srv
	edgev1.RegisterRealtimeServer(srv, s)
	// 标准 health 协议(V3-P4 扩缩容前置):副本滚动时供 gateway/编排探活。
	hs := health.NewServer()
	hs.SetServingStatus("", healthpb.HealthCheckResponse_SERVING)
	hs.SetServingStatus("ourchat.edge.v1.Realtime", healthpb.HealthCheckResponse_SERVING)
	healthpb.RegisterHealthServer(srv, hs)
	s.health = hs
	go func() {
		if err := srv.Serve(lis); err != nil {
			logger.Error("gRPC 流服务异常退出", "err", err)
		}
	}()
	logger.Info("gRPC 流服务已启动", "addr", cfg.EdgeGrpcAddr)
	return s, nil
}

// GracefulStop 优雅停止 gRPC 服务(先置 NOT_SERVING 让探活感知,再停流)。
//
// GracefulStop 会等所有 RPC 自然结束,而 gateway 持有的是长驻双向流(不会自己结束),
// 因此必须设超时兜底:否则进程收到 SIGTERM 后会永久挂起,后续的
// HTTP 排空与 seq 终检 checkpoint 都执行不到,最后被编排层 SIGKILL 掉。
func (s *EdgeServer) GracefulStop() {
	if s.health != nil {
		s.health.SetServingStatus("", healthpb.HealthCheckResponse_NOT_SERVING)
		s.health.Shutdown()
	}
	if s.grpc == nil {
		return
	}
	done := make(chan struct{})
	go func() {
		s.grpc.GracefulStop()
		close(done)
	}()
	// gateway 的长驻流永远不会自己结束,所以这里的等待只为了给「正在处理中的那一帧」收尾;
	// 1s 足够(单帧处理是毫秒级),继续等只是白白拖长每次滚动发布。
	select {
	case <-done:
	case <-time.After(1 * time.Second):
		s.logger.Warn("gRPC 优雅停止超时(存在未结束的长驻流),强制关闭")
		s.grpc.Stop()
	}
}

// 【IM-15】和一台网关的 gRPC 双向流:先验内部令牌,再循环收帧、每帧交给 processFrame 处理。
//
// 【执行流程】先从 metadata 取 x-gateway-token,缺失或不等于 InternalToken 直接返回 Unauthenticated
// (这是唯一鉴权点,上行身份只认网关注入的 userId/deviceId)。通过后计连接指标,再取 x-replica-id
// 把这条流登记进副本注册表,下行定向发送才能找到它,退出时 defer 摘除。
// 然后死循环 Recv:取消错误直接返回,其它错误记日志返回。每收到一帧就 go 一个 goroutine 交给
// edge_util.processFrame(校验 JSON、调 HandleUplink、按 status 组 UplinkAck 回网关),
// 所以帧是并发处理的,单流处理能力不受串行阻塞限制。
func (s *EdgeServer) Stream(stream edgev1.Realtime_StreamServer) error {
	// 鉴权:gateway 经 PerRPCCredentials 注入 x-gateway-token。
	md, _ := metadata.FromIncomingContext(stream.Context())
	tokens := md.Get("x-gateway-token")
	if len(tokens) == 0 || tokens[0] != s.cfg.InternalToken {
		return statusErrorUnauthenticated()
	}

	metrics.WSConnections.Inc()
	defer func() {
		metrics.WSConnections.Dec()
		metrics.WSDisconnectsTotal.WithLabelValues("stream_close").Inc()
	}()

	// 定向下行:按 x-replica-id 登记本流所属的网关副本(缺失则仅上行/ack,下行走 pub/sub 兜底)。
	replica := ""
	if reps := md.Get("x-replica-id"); len(reps) > 0 {
		replica = reps[0]
	}
	if replica != "" {
		registerReplicaStream(replica, stream)
		defer unregisterReplicaStream(replica, stream)
	}

	// 帧并发处理:seq 在 AllocSeq 内由 Redis 原子分配,所以"取号顺序"是确定的;
	// 但 INSERT 的提交顺序不保证与取号顺序一致。当前 /sync 增量补拉依赖 seq 单调,
	// 若客户端已看到较大 seq 并推进游标,较小 seq 的晚提交会暂时取不到
	// (web 端目前全量拉取,尚未暴露)。批量写入前必须先按 conversationId 串行化 writer。
	for {
		frame, err := stream.Recv()
		if err != nil {
			if isCancelled(err) {
				return err
			}
			s.logger.Error("gRPC 流异常", "err", err)
			return err
		}
		// 已知问题(方向 I):每帧一个 goroutine,全局无上界(上游只有 gateway 每连接 64 in-flight)。
		// 10k 连接 × 30 msg/s ≈ 30 万 goroutine/s;实测 2800 msg/s 峰值 5809,负载一停即回落。
		// 待改为固定 worker 池 + 有界队列(队列满阻塞 Recv → gRPC 流控 → 反压到 gateway),
		// 使并发度成为配置值而不是帧速率的函数;worker 数要与 PG/Redis 池容量匹配。
		go func(f *edgev1.EdgeFrame) {
			if err := processFrame(stream, f, s); err != nil {
				s.logger.Error("gRPC 上行帧处理异常", "err", err)
			}
		}(frame)
	}
}

// FinalCheckpoint 优雅关闭时把内存中的 seq 发号位点终检写回 PG(发号 checkpoint 的关闭兜底)。
func FinalCheckpoint(ctx context.Context, logger *slog.Logger) {
	if err := checkpointAll(ctx); err != nil {
		logger.Warn("关闭终检 checkpoint 失败", "err", err)
	}
}
