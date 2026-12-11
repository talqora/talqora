// Package observability 提供 OpenTelemetry tracing 基础设施。
//
// 设计:
//   - 只用 OTLP/HTTP exporter(默认 Tempo :4318),不依赖 Collector;
//   - 采样用 parentbased_traceidratio,比例由 OTEL_TRACE_SAMPLE_RATIO 控制;
//   - 传播用 W3C Trace Context(traceparent),HTTP 走 header,WS 消息走 UplinkFrame.traceparent;
//   - 初始化失败只降级为 no-op(业务不因观测栈不可用而失败)。
package observability

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Init 初始化全局 TracerProvider。返回的 shutdown 由调用方在退出时执行。
func Init(ctx context.Context, serviceName, instanceID string) (func(context.Context) error, error) {
	if strings.EqualFold(os.Getenv("OTEL_SDK_DISABLED"), "true") {
		return func(context.Context) error { return nil }, nil
	}
	endpoint := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	if endpoint == "" {
		endpoint = "http://127.0.0.1:4318"
	}
	endpoint = strings.TrimRight(endpoint, "/")
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" {
		return func(context.Context) error { return nil }, fmt.Errorf("OTEL_EXPORTER_OTLP_ENDPOINT 非法: %q", endpoint)
	}
	// WithEndpointURL 会保留 scheme/path，并自动对 http 使用 Insecure；
	// 旧写法 WithEndpoint(u.Host)+WithURLPath 会丢掉 endpoint 里的 path。
	opts := []otlptracehttp.Option{
		otlptracehttp.WithEndpointURL(endpoint),
		otlptracehttp.WithTimeout(5 * time.Second),
	}
	exp, err := otlptracehttp.New(ctx, opts...)
	if err != nil {
		return func(context.Context) error { return nil }, err
	}

	ratio := 0.1
	if v := strings.TrimSpace(os.Getenv("OTEL_TRACE_SAMPLE_RATIO")); v != "" {
		if f, perr := strconv.ParseFloat(v, 64); perr == nil && f >= 0 && f <= 1 {
			ratio = f
		}
	}
	res, _ := resource.Merge(resource.Default(), resource.NewSchemaless(
		attribute.String("service.name", serviceName),
		attribute.String("service.instance.id", instanceID),
		attribute.String("deployment.environment", envOr("DEPLOY_ENV", "dev")),
	))
	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exp, sdktrace.WithBatchTimeout(2*time.Second)),
		sdktrace.WithResource(res),
		sdktrace.WithSampler(sdktrace.ParentBased(sdktrace.TraceIDRatioBased(ratio))),
	)
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
	return tp.Shutdown, nil
}

// Tracer 返回全局 tracer(Init 之后调用)。
func Tracer() trace.Tracer { return otel.Tracer("our-chat") }

// Traceparent 把当前 ctx 的 W3C traceparent 注入为字符串(供 proto 帧携带)。
func Traceparent(ctx context.Context) string {
	carrier := propagation.MapCarrier{}
	otel.GetTextMapPropagator().Inject(ctx, carrier)
	return carrier["traceparent"]
}

// ExtractTraceparent 从 proto 帧的 traceparent 恢复父上下文;空值回退到 parent。
func ExtractTraceparent(parent context.Context, traceparent string) context.Context {
	if strings.TrimSpace(traceparent) == "" {
		return parent
	}
	return otel.GetTextMapPropagator().Extract(parent, propagation.MapCarrier{"traceparent": traceparent})
}

// HTTPMiddleware 给 HTTP handler 建 server span,并提取入站 traceparent。
// 跳过 /metrics、/healthz、/health,避免观测端点污染 trace。
func HTTPMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/metrics", "/healthz", "/health":
			next.ServeHTTP(w, r)
			return
		}
		ctx := otel.GetTextMapPropagator().Extract(r.Context(), propagation.HeaderCarrier(r.Header))
		ctx, span := Tracer().Start(ctx, "http."+r.Method+" "+r.URL.Path,
			trace.WithSpanKind(trace.SpanKindServer),
			trace.WithAttributes(
				attribute.String("http.method", r.Method),
				attribute.String("http.target", r.URL.Path),
			),
		)
		defer span.End()
		sw := &statusWriter{ResponseWriter: w, status: 200}
		next.ServeHTTP(sw, r.WithContext(ctx))
		span.SetAttributes(attribute.Int("http.status_code", sw.status))
		if sw.status >= 500 {
			span.SetStatus(codes.Error, http.StatusText(sw.status))
		}
	})
}

// statusWriter 保留 Hijacker/Flusher,否则 /ws 的 Gorilla Upgrade 会失败。
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("底层 ResponseWriter 不支持 Hijacker")
	}
	return h.Hijack()
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}
