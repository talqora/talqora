package api

import (
	"log/slog"

	"github.com/gin-gonic/gin"

	"github.com/our-chat/biz/internal/config"
	"github.com/our-chat/biz/internal/oauth"
)

// mountOAuthRoutes 挂载 OAuth IdP 全部端点:
// .well-known/openid-configuration、jwks.json + /oauth 下 6 个端点。
// 密钥装载/seed client 在 main 启动时完成(fail-fast),此处只挂端点。
// 装载出的验签环境同时写入 agentEnv,供 agent-server 内部端点的
// agent-token(RS256,用户态)验签复用。
func mountOAuthRoutes(r *gin.Engine, cfg *config.Config, logger *slog.Logger) {
	env, ok := loadOAuthEnv(cfg, logger)
	if !ok {
		return
	}
	agentEnv = env
	oauth.Mount(r, env, AuthenticateToken())
	logger.Info("OAuth IdP 已挂载", "issuer", env.Issuer.Issuer, "active_kid", env.Store.Active.Kid)
}

// loadOAuthEnv 装载密钥库与 issuer 配置;失败时记录日志并返回 ok=false(端点整体不挂载)。
func loadOAuthEnv(cfg *config.Config, logger *slog.Logger) (*oauth.HandlerEnv, bool) {
	keyOpts, err := oauth.ReadKeyOptionsFromEnv()
	if err != nil {
		logger.Error("OAuth 密钥配置缺失,IdP 端点不挂载", "err", err)
		return nil, false
	}
	store, err := oauth.LoadKeyStore(keyOpts)
	if err != nil {
		logger.Error("OAuth 密钥装载失败,IdP 端点不挂载", "err", err)
		return nil, false
	}
	return &oauth.HandlerEnv{
		Store:      store,
		Issuer:     oauth.ReadIssuerConfigFromEnv(cfg.OAuth.IssuerBaseURL, cfg.OAuth.ATTtlSec, cfg.OAuth.RTTtlSec, cfg.OAuth.IDTtlSec),
		CodeTTLSec: cfg.OAuth.CodeTTLSec,
		LoginPath:  "/login",
		JWTSecret:  cfg.JWTSecret,
	}, true
}
