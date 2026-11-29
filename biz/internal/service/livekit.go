package service

import (
	"os"
	"strconv"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// livekit.go: SFU(LiveKit)媒体面接入。
//
// 分工:
//   - 控制面(本仓库 biz)决定"谁能进哪个房间",并为该用户签发短期 LiveKit 令牌;
//   - 媒体面(LiveKit)负责 ICE/DTLS/SRTP、分层转发、拥塞控制与订阅管理。
// 令牌是 HS256 JWT,claims 里的 video.roomJoin/room/canPublish/canSubscribe 是 LiveKit 的授权契约。

const livekitTokenTTL = 15 * time.Minute

// LiveKitConfig LiveKit 接入配置(env 优先,dev 缺省值可用)。
type LiveKitConfig struct {
	URL       string
	APIKey    string
	APISecret string
}

// LiveKitSettings 读取 LiveKit 配置。
// 默认值是本地 dev 拓扑:浏览器经 Vite 同源反代 wss://localhost:5173/livekit → LiveKit :7880,
// LiveKit 以 --dev 启动时使用 devkey/secret。
func LiveKitSettings() LiveKitConfig {
	cfg := LiveKitConfig{
		URL:       os.Getenv("LIVEKIT_URL"),
		APIKey:    os.Getenv("LIVEKIT_API_KEY"),
		APISecret: os.Getenv("LIVEKIT_API_SECRET"),
	}
	if cfg.URL == "" {
		cfg.URL = "wss://localhost:5173/livekit"
	}
	if cfg.APIKey == "" {
		cfg.APIKey = "devkey"
	}
	if cfg.APISecret == "" {
		cfg.APISecret = "secret"
	}
	return cfg
}

// IssueLiveKitToken 为参与者签发加入指定房间的短期令牌。
// identity 用业务 userId(音视频侧的身份就是会议参与者身份),name 仅用于展示。
func IssueLiveKitToken(userID int64, displayName, room string) (string, error) {
	cfg := LiveKitSettings()
	identity := strconv.FormatInt(userID, 10)
	if displayName == "" {
		displayName = identity
	}
	now := time.Now()
	claims := jwt.MapClaims{
		"iss":  cfg.APIKey,
		"sub":  identity,
		"name": displayName,
		"nbf":  now.Add(-10 * time.Second).Unix(), // 容忍轻微时钟偏差
		"exp":  now.Add(livekitTokenTTL).Unix(),
		"video": map[string]any{
			"roomJoin":       true,
			"room":           room,
			"canPublish":     true,
			"canSubscribe":   true,
			"canPublishData": true,
		},
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(cfg.APISecret))
}
