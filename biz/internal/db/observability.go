package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/our-chat/biz/internal/metrics"
)

// observability.go:存储依赖的可观测性埋点(报告问题 05)。
// 之前最能说明瓶颈的三个量——连接池等待、Redis 负载、DB 分位——全都拿不到,
// 只能压测时另开 shell 采样 pg_stat_activity 侧证。这里全部补齐。

// registerPoolMetrics 暴露 pgxpool 关键量。
// 用 GaugeFunc 在抓取时读 Stat(),无额外运行时开销;累计量(等待秒数/次数)用 rate() 求增量。
func registerPoolMetrics(pool *pgxpool.Pool, poolName string) {
	labels := prometheus.Labels{"pool": poolName}
	add := func(name, help string, fn func(*pgxpool.Stat) float64) {
		metrics.Register(prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: name, Help: help, ConstLabels: labels,
		}, func() float64 { return fn(pool.Stat()) }))
	}
	add("db_pool_acquired", "当前被占用的连接数", func(s *pgxpool.Stat) float64 {
		return float64(s.AcquiredConns())
	})
	add("db_pool_idle", "当前空闲连接数", func(s *pgxpool.Stat) float64 {
		return float64(s.IdleConns())
	})
	add("db_pool_total", "当前连接总数(含正在建立的)", func(s *pgxpool.Stat) float64 {
		return float64(s.TotalConns())
	})
	add("db_pool_max", "连接池上限配置", func(s *pgxpool.Stat) float64 {
		return float64(s.MaxConns())
	})
	// 这两个是「本轮最缺的数」:取连接的累计等待时长与次数。
	// db_pool_acquire_wait_seconds_total / db_pool_acquire_count_total = 平均每次取连接等待。
	add("db_pool_acquire_wait_seconds_total", "取连接累计等待秒数", func(s *pgxpool.Stat) float64 {
		return s.AcquireDuration().Seconds()
	})
	add("db_pool_acquire_count_total", "取连接累计次数", func(s *pgxpool.Stat) float64 {
		return float64(s.AcquireCount())
	})
}

// redisMetricsHook 用 go-redis Hook 采集命令级耗时与错误。
// 发号(INCR)、幂等(EXISTS/SETNX)、限流(EVAL)、presence 全在 Redis,
// 接入后 redis_cmd_duration_seconds{cmd="del"} 这类曲线能直接暴露异常(问题 01 就是靠日志才发现)。
type redisMetricsHook struct{}

func (redisMetricsHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (redisMetricsHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		start := time.Now()
		err := next(ctx, cmd)
		name := cmd.Name()
		metrics.ObserveRedisCmd(name, time.Since(start).Seconds())
		if err != nil && !errors.Is(err, redis.Nil) {
			metrics.IncRedisError(name)
		}
		return err
	}
}

func (redisMetricsHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		start := time.Now()
		err := next(ctx, cmds)
		metrics.ObserveRedisCmd("pipeline", time.Since(start).Seconds())
		if err != nil && !errors.Is(err, redis.Nil) {
			metrics.IncRedisError("pipeline")
		}
		return err
	}
}

// registerRedisPoolMetrics 暴露 go-redis 客户端连接池状态(state=total/idle/stale/timeouts)。
func registerRedisPoolMetrics(client *redis.Client) {
	states := []struct {
		state string
		fn    func(*redis.PoolStats) uint32
	}{
		{"total", func(s *redis.PoolStats) uint32 { return s.TotalConns }},
		{"idle", func(s *redis.PoolStats) uint32 { return s.IdleConns }},
		{"stale", func(s *redis.PoolStats) uint32 { return s.StaleConns }},
		{"timeouts", func(s *redis.PoolStats) uint32 { return s.Timeouts }},
	}
	for _, st := range states {
		state := st.state
		fn := st.fn
		metrics.Register(prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name:        "redis_pool_conns",
			Help:        "Redis 客户端连接池状态(timeouts 为累计超时次数)",
			ConstLabels: prometheus.Labels{"state": state},
		}, func() float64 { return float64(fn(client.PoolStats())) }))
	}
}
