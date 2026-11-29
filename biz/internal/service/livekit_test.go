package service

import (
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestIssueLiveKitToken 校验签发的令牌能被同一 secret 验签,且携带房间级最小授权。
func TestIssueLiveKitToken(t *testing.T) {
	t.Setenv("LIVEKIT_URL", "wss://sfu.example/livekit")
	t.Setenv("LIVEKIT_API_KEY", "test-key")
	t.Setenv("LIVEKIT_API_SECRET", "test-secret")

	token, err := IssueLiveKitToken(10301, "涂将", "conf_group_1_1")
	require.NoError(t, err)

	parsed, err := jwt.Parse(token, func(tk *jwt.Token) (any, error) {
		require.Equal(t, jwt.SigningMethodHS256, tk.Method)
		return []byte("test-secret"), nil
	})
	require.NoError(t, err)
	require.True(t, parsed.Valid)

	claims, ok := parsed.Claims.(jwt.MapClaims)
	require.True(t, ok)
	assert.Equal(t, "test-key", claims["iss"])
	assert.Equal(t, "10301", claims["sub"])
	assert.Equal(t, "涂将", claims["name"])

	video, ok := claims["video"].(map[string]any)
	require.True(t, ok, "必须携带 video grant")
	assert.Equal(t, true, video["roomJoin"])
	assert.Equal(t, "conf_group_1_1", video["room"])
	assert.Equal(t, true, video["canPublish"])
	assert.Equal(t, true, video["canSubscribe"])
}

// TestLiveKitSettingsDefaults dev 缺省值(未配置 env 时可直接本地联调)。
func TestLiveKitSettingsDefaults(t *testing.T) {
	t.Setenv("LIVEKIT_URL", "")
	t.Setenv("LIVEKIT_API_KEY", "")
	t.Setenv("LIVEKIT_API_SECRET", "")
	cfg := LiveKitSettings()
	assert.Equal(t, "wss://localhost:5173/livekit", cfg.URL)
	assert.Equal(t, "devkey", cfg.APIKey)
	assert.Equal(t, "secret", cfg.APISecret)
}
