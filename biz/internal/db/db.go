// Package db 是唯一触达 PG/Redis/S3 的数据访问层(V3「模块化单体接口化」的存储边界)。
// pgxpool 配查询计时 tracer(db_query_duration_seconds 埋点)。
package db

import (
	"context"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"

	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/metrics"
	"github.com/our-chat/biz/internal/observability"
)

var pgPool *pgxpool.Pool
var roPool *pgxpool.Pool
var rdb *redis.Client
var s3Client *minio.Client

// NewPG 建立写库 pgxpool 连接池并 ping 验证。
func NewPG(ctx context.Context, url string) (*pgxpool.Pool, error) {
	pool, err := newPool(ctx, url, maxConnsFromEnv())
	if err != nil {
		return nil, err
	}
	pgPool = pool
	registerPoolMetrics(pool, "write")
	return pool, nil
}

// NewRO 建立只读池(V3 §4.1 读写分离)。
//
// 与旧行为的关键差别(方向 F,报告 §5.4):未配置 PG_READONLY_URL 时**不再与写池共用**,
// 而是连同一个库、另开一个池对象。隔离的目的不是扩容,而是把慢读关进自己的隔间——
// 池对象独立,队头阻塞就被切断(即便连的是同一个库)。默认 16 条(读多但单条短)。
func NewRO(ctx context.Context, url string) (*pgxpool.Pool, error) {
	if strings.TrimSpace(url) == "" {
		// PG_RO_ISOLATION=0 回退到旧行为(读池=写池),仅用于同轮 A/B 单变量对照。
		if os.Getenv("PG_RO_ISOLATION") == "0" {
			roPool = pgPool
			return roPool, nil
		}
		url = pgPool.Config().ConnString() // 同库不同池
	}
	pool, err := newPool(ctx, url, roMaxConnsFromEnv())
	if err != nil {
		return nil, err
	}
	roPool = pool
	registerPoolMetrics(pool, "read")
	return pool, nil
}

// newPool 池工厂:sslmode 补全(dev 语义) + 计时 tracer + 上限。
func newPool(ctx context.Context, url string, maxConns int32) (*pgxpool.Pool, error) {
	// 本地 dev 的 DATABASE_URL 常无 sslmode 参数,pgx 默认 prefer 会因
	// "SSL is not enabled on the server" 失败;未显式指定 sslmode 时补 disable(dev 语义)。
	if !strings.Contains(url, "sslmode=") {
		sep := "?"
		if strings.Contains(url, "?") {
			sep = "&"
		}
		url = url + sep + "sslmode=disable"
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.ConnConfig.Tracer = &queryTracer{}
	cfg.MaxConns = maxConns
	// 池预热:MinConns 默认 0 会让进程刚起/流量刚到时现建连接,产生一次性建连尖峰。
	// 池预热轮实测(40 并发高读 + 2000 msg/s):不预热起点段平均等待 404ms、
	// 预热 8 条仍 272ms(还要现建 23 条),全预热 32 条降到 89.7ms。
	// 因此默认取「全预热」,把建连成本前移到启动期。
	cfg.MinConns = minConnsFor(maxConns)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

// defaultMaxConns 写池默认上限。
//
// 32 不是拍脑袋:容量模型 T ≈ pool/(q_per_msg × t_query) × η,
// 32 / (2.5 × 3.1ms) × 0.68 ≈ 2808 msg/s,与实测拐点 2800 吻合(误差 0.3%)。
// 调大之前先算两笔账:① PG max_connections=100,双副本 2×32=64 已占 69%;
// ② q_per_msg 未降时,扩池只能拿到约 1.9×,且会与读路径抢连接。
// 正确顺序是先把 q_per_msg 从 2.5 降到 1(去事务),再谈扩池。
const defaultMaxConns = 32

// defaultROMaxConns 只读池默认上限(同库不同池,避免 32+32 撞 max_connections=100)。
const defaultROMaxConns = 16

// maxConnsFromEnv 连接池上限,PG_MAX_CONNS 可配(默认 32)。
// 报告 §4.5:2 副本 × 32 已占 max_connections=100 的 69%,扩副本前必须先能调这个值。
func maxConnsFromEnv() int32 {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PG_MAX_CONNS"))); err == nil && v > 0 {
		return int32(v)
	}
	return defaultMaxConns
}

// minConnsFor 预热连接数,默认等于 MaxConns(全预热);PG_MIN_CONNS 可覆盖(0 = 关闭预热)。
//
// 注意连接预算:全预热后单副本占 写 32 + 读 16 = 48 条,两副本 96 ≈ max_connections=100。
// 上多副本前必须先接 PgBouncer 或调高 max_connections(见方向 10)。
func minConnsFor(maxConns int32) int32 {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PG_MIN_CONNS"))); err == nil && v >= 0 {
		return int32(v)
	}
	return maxConns
}

// roMaxConnsFromEnv 只读池上限,PG_RO_MAX_CONNS 可配(默认 16)。
func roMaxConnsFromEnv() int32 {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PG_RO_MAX_CONNS"))); err == nil && v > 0 {
		return int32(v)
	}
	return defaultROMaxConns
}

// NewRedis 建立 go-redis 客户端并 ping 验证。
func NewRedis(ctx context.Context, url string) (*redis.Client, error) {
	opt, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	client := redis.NewClient(opt)
	client.AddHook(redisMetricsHook{})
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		return nil, err
	}
	rdb = client
	registerRedisPoolMetrics(client)
	return client, nil
}

// NewS3 建立 minio-go 客户端(S3 兼容)。
//
// BucketLookup 必须跟随 ForcePathStyle，不能依赖 minio-go 的 Auto:
//   - path-style(true):  MinIO/LocalStack，URL = endpoint/bucket/key；
//   - virtual-hosted(false): 腾讯云 COS 等，URL = bucket.endpoint/key。
//
// Auto 对自定义域名(如 cos.ap-nanjing.myqcloud.com)会选 path-style，
// COS 直接拒绝: "The bucket you are attempting to access must be addressed
// using COS virtual-styled domain." —— 这就是现网单文件/图片上传 500 的根因。
func NewS3(cfg config.S3Config) (*minio.Client, error) {
	lookup := minio.BucketLookupDNS
	if cfg.ForcePathStyle {
		lookup = minio.BucketLookupPath
	}
	client, err := minio.New(cfg.Endpoint, &minio.Options{
		Creds:        credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""),
		Secure:       strings.HasPrefix(cfg.Endpoint, "https://"),
		Region:       cfg.Region,
		BucketLookup: lookup,
	})
	if err != nil {
		return nil, err
	}
	s3Client = client
	return client, nil
}

// PG 返回全局写库连接池(供各 service 使用)。
func PG() *pgxpool.Pool { return pgPool }

// AcquireWrite 从写池取一条连接,并把「池排队等待」单独记成 db.pool.acquire span。
// pgx 的 QueryTracer 从查询开始才计时,拿不到 acquire 等待;热点落库路径显式经过这里,
// trace 里才能把「等连接」和「执行 SQL」分开看。
func AcquireWrite(ctx context.Context) (*pgxpool.Conn, error) {
	ctx, span := observability.Tracer().Start(ctx, "db.pool.acquire",
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(attribute.String("db.pool", "write")),
	)
	defer span.End()
	start := time.Now()
	conn, err := pgPool.Acquire(ctx)
	metrics.ObserveDBPoolAcquire("write", time.Since(start).Seconds())
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
		return nil, err
	}
	return conn, nil
}

// RO 返回只读池。未配置 PG_READONLY_URL 时是"同库不同池"(仍与写库同实例):
// 目的不是扩容,而是让慢读不占用写池连接(PG_RO_ISOLATION=0 可回退到共用写池做 A/B)。
// 注意:写后读(seq 装载、幂等回查、权限校验)必须走 PG(),不能走 RO()。
func RO() *pgxpool.Pool { return roPool }

// Redis 返回全局 Redis 客户端。
func Redis() *redis.Client { return rdb }

// SetRedisForTest 测试替身注入(仅测试用,生产勿调)。
func SetRedisForTest(c *redis.Client) { rdb = c }

// S3 返回全局 minio 客户端。
func S3() *minio.Client { return s3Client }

// queryTracer 为 pgx 实现计时埋点:每次查询记录 db_query_duration_seconds。
// model 标签从 SQL 提取首个目标表名(用作低基数分类)。
//
// 注意:BEGIN/COMMIT 没有目标表名,统一落到 model="raw"。
// 所以 raw 的 QPS 近似"显式事务计数器"——验证稳态是否还残留显式事务时看这个标签,
// 比看总 QPS 敏感得多(去事务改造后它从约 2 条/消息降到约 0.01 条/消息)。
type queryTracer struct{}

var tableRe = regexp.MustCompile(`(?i)(?:from|into|update)\s+["]?([a-z_][a-z0-9_]*)`)

func isTxControlSQL(sql string) bool {
	s := strings.ToUpper(strings.TrimSpace(sql))
	return strings.HasPrefix(s, "BEGIN") ||
		strings.HasPrefix(s, "COMMIT") ||
		strings.HasPrefix(s, "ROLLBACK") ||
		strings.HasPrefix(s, "SAVEPOINT") ||
		strings.HasPrefix(s, "RELEASE SAVEPOINT")
}

func (t *queryTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	ctx, _ = observability.Tracer().Start(ctx, "db.query",
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(attribute.String("db.system", "postgresql")),
	)
	ctx = context.WithValue(ctx, queryStartKey{}, time.Now())
	return context.WithValue(ctx, querySQLKey{}, data.SQL)
}

func (t *queryTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	start, _ := ctx.Value(queryStartKey{}).(time.Time)
	if start.IsZero() {
		return
	}
	sql, _ := ctx.Value(querySQLKey{}).(string)
	model := "raw"
	if sql != "" {
		if m := tableRe.FindStringSubmatch(sql); m != nil {
			model = strings.ToLower(m[1])
		}
	}
	// BEGIN/COMMIT/ROLLBACK 不是业务查询；只保留 span，不写入 db_query_duration_seconds，
	// 否则显式事务会把查询耗时 P99 污染成“事务开销”。
	if !isTxControlSQL(sql) {
		metrics.ObserveDbQuery(model, "query", time.Since(start).Seconds())
	}
	span := trace.SpanFromContext(ctx)
	span.SetAttributes(
		attribute.String("db.operation", "query"),
		attribute.String("db.sql.table", model),
	)
	if data.Err != nil {
		span.RecordError(data.Err)
		span.SetStatus(codes.Error, data.Err.Error())
	}
	span.End()
}

type queryStartKey struct{}
type querySQLKey struct{}
