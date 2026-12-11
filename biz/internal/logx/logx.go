// Package logx 初始化全局 slog(JSON handler,与 gateway 一致)。
package logx

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"

	"go.opentelemetry.io/otel/trace"
)

// traceHandler 从 context 里取当前 span,把 trace_id/span_id 写进每条日志。
// 只有用 InfoContext/WarnContext/ErrorContext 的调用点才会带上;普通 log.Info 没有 ctx,
// 这是 slog 的设计限制,关键链路日志要改用 Context 版本。
type traceHandler struct {
	slog.Handler
}

func (h traceHandler) Handle(ctx context.Context, r slog.Record) error {
	if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
		r.AddAttrs(
			slog.String("trace_id", sc.TraceID().String()),
			slog.String("span_id", sc.SpanID().String()),
		)
	}
	return h.Handler.Handle(ctx, r)
}

func (h traceHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return traceHandler{h.Handler.WithAttrs(attrs)}
}

func (h traceHandler) WithGroup(name string) slog.Handler {
	return traceHandler{h.Handler.WithGroup(name)}
}

// Init 设置默认 logger:JSON handler 输出 stdout,并自动注入 trace_id/span_id。
// 配置 LOG_FILE 时同时写该文件，供生产 OTel Collector filelog 采集到 Loki；
// 文件打不开就退回 stdout，不能让日志路径故障拖垮进程。
func Init() *slog.Logger {
	var w io.Writer = os.Stdout
	if path := strings.TrimSpace(os.Getenv("LOG_FILE")); path != "" {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			fmt.Fprintf(os.Stderr, "log file %s 打开失败，仅输出 stdout: %v\n", path, err)
		} else {
			w = io.MultiWriter(os.Stdout, f)
		}
	}
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{Level: slog.LevelInfo})
	logger := slog.New(traceHandler{Handler: h})
	slog.SetDefault(logger)
	return logger
}
