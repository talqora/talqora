package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// agent_eval.go:biz 管理员页「Agent 评测」到 agent-server 内部评测 API 的代理。
//
// 设计要点(评测库 13 §3.4):
//   - 评测数据集/用例/运行/逐题结果全部由 agent-server 持有与执行(离 LLM/知识库最近);
//   - biz 只做管理员会话鉴权后的薄代理,带 X-Agent-Token 调 /api/internal/agent-eval/*;
//   - 运行创建只入队,真正的评测在 rag-worker 异步执行,代理请求全部是短请求。

// ErrAgentEvalUnavailable agent-server 地址或共享令牌未配置。
var ErrAgentEvalUnavailable = errors.New("agent-server 未配置")

// agentEvalHTTPClient 评测代理客户端:只做管理页短查询/创建入队,超时 30s。
var agentEvalHTTPClient = &http.Client{Timeout: 30 * time.Second}

// 【AG-44】带 X-Agent-Token 代理一次评测内部接口请求,返回状态码与原始响应体。
//
// 【执行流程】先从进程级配置取 agent-server URL 与共享令牌(缺任一项返回 ErrAgentEvalUnavailable);
// 拼出 /api/internal/agent-eval + path + query,按原 HTTP 方法与可选 JSON body 构造请求,
// 加上共享令牌头交给带 30s 超时的 http.Client 发送;读响应体(最多 8MB)后返回状态码与字节,
// 非 2xx 也原样返回给上层(agent-server 错误体本身就是标准 JSON 信封)。
func ProxyAgentEval(
	ctx context.Context, method, path, query string, body []byte,
) (int, []byte, error) {
	baseURL, token := agentConfig()
	if baseURL == "" || token == "" {
		return 0, nil, ErrAgentEvalUnavailable
	}
	target := baseURL + "/api/internal/agent-eval" + path
	if query != "" {
		target += "?" + query
	}
	var reader io.Reader
	if len(body) > 0 {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return 0, nil, fmt.Errorf("构造评测代理请求失败: %w", err)
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Agent-Token", token)
	resp, err := agentEvalHTTPClient.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("评测服务请求失败: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return 0, nil, fmt.Errorf("读取评测服务响应失败: %w", err)
	}
	return resp.StatusCode, data, nil
}
