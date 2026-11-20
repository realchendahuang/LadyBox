package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"net/http"
	"net/url"
	"runtime/debug"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

// SessionCookieName returns the port-scoped session cookie name for origin.
func SessionCookieName(origin string) string {
	u, _ := url.Parse(origin)
	return CookieName + "_" + u.Port()
}

// TrustedViewProof computes the launcher desktop view cookie proof from token.
func TrustedViewProof(token string) string {
	digest := sha256.Sum256([]byte("trusted desktop view\x00" + token))
	return hex.EncodeToString(digest[:])
}

// RemoteViewProof computes the remote Windows view cookie proof from token.
func RemoteViewProof(token string) string {
	digest := sha256.Sum256([]byte("windows remote view\x00" + token))
	return hex.EncodeToString(digest[:])
}

// HasTrustedView checks whether the request carries the local desktop launcher view cookie.
func HasTrustedView(r *http.Request, origin, token string) bool {
	c, err := r.Cookie(SessionCookieName(origin) + "-desktop")
	return err == nil && EqualSecret(c.Value, TrustedViewProof(token))
}

// HasRemoteWindowsView checks whether the request carries the remote Windows view cookie.
func HasRemoteWindowsView(r *http.Request, origin, token string) bool {
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	c, err := r.Cookie("cage_remote_view_" + u.Port())
	return err == nil && EqualSecret(c.Value, RemoteViewProof(token))
}

// HostCheck rejects any HTTP Host header that does not exactly match origin's host,
// protecting localhost listeners against DNS rebinding.
func HostCheck(origin string) gin.HandlerFunc {
	parsed, parseErr := url.Parse(origin)
	expectedHost := ""
	if parseErr == nil {
		expectedHost = parsed.Host
	}
	return func(c *gin.Context) {
		if parseErr != nil || expectedHost == "" || c.Request.Host != expectedHost {
			AbortErrorCode(c, http.StatusForbidden, "host_refused", "Host refused")
			return
		}
		c.Next()
	}
}

// SecurityHeaders attaches strict anti-framing, no-store, and CSP response headers.
func SecurityHeaders(origin string) gin.HandlerFunc {
	parsed, _ := url.Parse(origin)
	wsScheme := "ws://"
	if parsed != nil && parsed.Scheme == "https" {
		wsScheme = "wss://"
	}
	host := ""
	if parsed != nil {
		host = parsed.Host
	}
	csp := "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' " +
		wsScheme + host +
		"; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

	return func(c *gin.Context) {
		h := c.Writer.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", csp)
		c.Next()
	}
}

// OriginCheck rejects cross-origin mutating requests and cross-origin WebSocket upgrades.
func OriginCheck(origin string) gin.HandlerFunc {
	return func(c *gin.Context) {
		method := c.Request.Method
		isWS := strings.EqualFold(c.GetHeader("Upgrade"), "websocket")
		if (method != http.MethodGet && method != http.MethodHead) || isWS {
			if c.GetHeader("Origin") != origin {
				AbortErrorCode(c, http.StatusForbidden, "origin_refused", "Origin refused")
				return
			}
		}
		c.Next()
	}
}

// SessionAuth enforces the HttpOnly session cookie on /api/* endpoints,
// exempting bootstrap and launcher-authenticated routes.
func SessionAuth(cookieName, expectedSession string, extraExempt ...string) gin.HandlerFunc {
	exempt := map[string]bool{
		"/api/session":       true,
		"/api/launch":        true,
		"/api/handoff":       true,
		"/api/desktop-owner": true,
	}
	for _, p := range extraExempt {
		exempt[p] = true
	}
	return func(c *gin.Context) {
		path := c.Request.URL.Path
		if !strings.HasPrefix(path, "/api/") || exempt[path] || strings.HasPrefix(path, "/api/desktop-local/") {
			c.Next()
			return
		}
		val, err := c.Cookie(cookieName)
		if err != nil || !EqualSecret(val, expectedSession) {
			AbortErrorCode(c, http.StatusUnauthorized, "session_required", "请从 Cage 应用重新打开工作台")
			return
		}
		c.Next()
	}
}

// VerifyLauncherToken checks the one-time/control launcher token from a parsed input.
func VerifyLauncherToken(c *gin.Context, token, expectedToken string) bool {
	if !EqualSecret(token, expectedToken) {
		AbortErrorCode(c, http.StatusUnauthorized, "launcher_refused", "Launcher refused")
		return false
	}
	return true
}

// LauncherAuth is a Gin middleware that reads `{"token": "..."}` strictly and
// verifies it against expectedToken. Only use on routes whose entire body is `{"token"}`.
func LauncherAuth(expectedToken string) gin.HandlerFunc {
	return func(c *gin.Context) {
		var input struct {
			Token string `json:"token"`
		}
		if !ReadJSON(c, &input) {
			return
		}
		if !VerifyLauncherToken(c, input.Token, expectedToken) {
			return
		}
		c.Next()
	}
}

// UpgradeWebSocket upgrades a Gin request to a gorilla/websocket connection,
// enforcing exact Origin equality and closing the socket when the request context cancels.
func UpgradeWebSocket(c *gin.Context, origin string, compression bool) (*websocket.Conn, error) {
	up := websocket.Upgrader{
		CheckOrigin:       func(r *http.Request) bool { return r.Header.Get("Origin") == origin },
		ReadBufferSize:    16384,
		WriteBufferSize:   16384,
		EnableCompression: compression,
	}
	ws, err := up.Upgrade(c.Writer, c.Request, nil)
	if err == nil {
		context.AfterFunc(c.Request.Context(), func() { _ = ws.Close() })
	}
	return ws, err
}

// InterruptOnCancel sets immediate read/write deadlines and closes the request body
// when the request context is canceled so slow/blocked I/O unwinds promptly.
func InterruptOnCancel() gin.HandlerFunc {
	return func(c *gin.Context) {
		done := make(chan struct{})
		body := c.Request.Body
		stop := context.AfterFunc(c.Request.Context(), func() {
			defer close(done)
			controller := http.NewResponseController(c.Writer)
			_ = controller.SetReadDeadline(time.Now())
			_ = controller.SetWriteDeadline(time.Now())
			if body != nil {
				_ = body.Close()
			}
		})
		defer func() {
			if !stop() {
				<-done
			}
		}()
		c.Next()
	}
}

const routePatternContextKey = "workbench.route_pattern"

// SetRoutePattern stores a normalized route pattern (e.g. "/api/proxy/{action}")
// on the Gin context for diagnostics and structured logging.
func SetRoutePattern(c *gin.Context, pattern string) {
	c.Set(routePatternContextKey, pattern)
}

// RoutePattern returns the normalized route pattern for logging, falling back to c.FullPath().
func RoutePattern(c *gin.Context) string {
	if v, ok := c.Get(routePatternContextKey); ok {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	if full := c.FullPath(); full != "" {
		return full
	}
	return c.Request.URL.Path
}

// SlogLogger logs failed/slow HTTP requests via slog and invokes onErrorStatus for >= 400 responses.
func SlogLogger(logger *slog.Logger, onErrorStatus func(status int, method, route, path string)) gin.HandlerFunc {
	if logger == nil {
		logger = slog.Default()
	}
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		status := c.Writer.Status()
		path := c.Request.URL.Path
		route := RoutePattern(c)
		if status >= http.StatusBadRequest && path != "/api/diagnostics/events" {
			logger.Warn("http request failed",
				slog.String("method", c.Request.Method),
				slog.String("route", route),
				slog.String("path", path),
				slog.Int("status", status),
				slog.Duration("duration", time.Since(start)),
			)
			if onErrorStatus != nil {
				onErrorStatus(status, c.Request.Method, route, path)
			}
		}
	}
}

// SlogRecovery recovers handler panics, logs stack traces via slog, and returns HTTP 500 JSON.
func SlogRecovery(logger *slog.Logger) gin.HandlerFunc {
	if logger == nil {
		logger = slog.Default()
	}
	return func(c *gin.Context) {
		defer func() {
			if failure := recover(); failure != nil {
				logger.Error("http handler panic",
					slog.Any("panic", failure),
					slog.String("method", c.Request.Method),
					slog.String("path", c.Request.URL.Path),
					slog.String("stack", string(debug.Stack())),
				)
				if !c.Writer.Written() {
					AbortErrorCode(c, http.StatusInternalServerError, "internal_error", "服务内部异常")
				}
			}
		}()
		c.Next()
	}
}

// PlatformGuardConfig configures mode- and guest-specific route guards.
type PlatformGuardConfig struct {
	ClientOnly       bool
	DesktopEntry     bool
	HasWindowsGuest  bool
	WindowsRemote    bool
	HasMacOSGuest    bool
	MacSetupPending  func() bool
	HasPendingMacOS  func() (pending bool, err error)
	CheckStorage     func() error
	HandleRemote     func(*gin.Context) bool
	BeginActivity    func(context.Context) (context.Context, func(), error)
	HasTrustedView   func(*gin.Context) bool
	HasRemoteWinView func(*gin.Context) bool
	PairedPhoneRoom  func(*gin.Context) context.Context
	HasPhoneHeader   func(*gin.Context) bool
	OnWindowsBlocked func(*gin.Context)
}

// PlatformGuard applies the workbench's platform, installation recovery,
// remote forwarding, activity lifetime, mobile room, and storage readiness checks.
func PlatformGuard(cfg PlatformGuardConfig) gin.HandlerFunc {
	return func(c *gin.Context) {
		r := c.Request
		path := r.URL.Path

		// Launcher-local routes are always handled by this listener only.
		if strings.HasPrefix(path, "/api/desktop-local/") || path == "/api/desktop-owner" {
			if (strings.HasPrefix(path, "/api/desktop-local/") && (cfg.DesktopEntry || cfg.ClientOnly)) ||
				(path == "/api/desktop-owner" && !cfg.DesktopEntry) {
				AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
				return
			}
			c.Next()
			return
		}
		if path == "/api/remote/manifest" && (cfg.DesktopEntry || cfg.ClientOnly) {
			AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
			return
		}
		if path == "/api/client/about" {
			c.Next()
			return
		}
		if !cfg.HasMacOSGuest && !cfg.DesktopEntry && !cfg.ClientOnly && strings.HasPrefix(path, "/api/") && cfg.HasPendingMacOS != nil {
			pending, err := cfg.HasPendingMacOS()
			if err != nil {
				if !MacOSInstallRecoveryRoute(r.Method, path) {
					AbortErrorCode(c, http.StatusConflict, "install_unreadable", "安装记录无法读取，请保留现有数据")
					return
				}
			} else if pending && !MacOSInstallRecoveryRoute(r.Method, path) {
				AbortErrorCode(c, http.StatusConflict, "macos_install_pending", "macOS 客机尚未完成安装")
				return
			}
		}
		if strings.HasPrefix(path, "/api/agent/native") || path == "/api/agent/routes" {
			c.Next()
			return
		}
		if cfg.HasWindowsGuest && (!WindowsWorkbenchRoute(path) || (cfg.WindowsRemote && strings.HasPrefix(path, "/api/projects/"))) {
			if cfg.OnWindowsBlocked != nil {
				cfg.OnWindowsBlocked(c)
			} else {
				AbortErrorCode(c, http.StatusConflict, "windows_unavailable", "此功能尚未接入 Windows 客机")
			}
			return
		}
		if cfg.HasMacOSGuest {
			setupPending := cfg.MacSetupPending != nil && cfg.MacSetupPending()
			if !MacOSWorkbenchRoute(path) || (setupPending && !MacOSSetupRoute(path)) {
				AbortErrorCode(c, http.StatusConflict, "macos_unavailable", "此功能尚未接入 macOS 客机")
				return
			}
		}
		if strings.HasPrefix(path, "/api/mobile/") {
			if cfg.DesktopEntry && !cfg.ClientOnly && r.Header.Get(ConnectionHeader) != "" && cfg.HandleRemote != nil {
				if cfg.HandleRemote(c) {
					c.Abort()
					return
				}
			}
			if cfg.ClientOnly || cfg.DesktopEntry {
				AbortErrorCode(c, http.StatusConflict, "host_required", "请连接运行 Cage 环境的主机")
				return
			}
		} else if !cfg.HasMacOSGuest && !cfg.HasWindowsGuest && cfg.HandleRemote != nil {
			if cfg.HandleRemote(c) {
				c.Abort()
				return
			}
		}

		if cfg.BeginActivity != nil {
			ctx, finish, err := cfg.BeginActivity(r.Context())
			if err != nil {
				AbortErrorCode(c, http.StatusServiceUnavailable, "updating", "后台正在更新，请重新打开 Cage。")
				return
			}
			defer finish()
			c.Request = r.WithContext(ctx)
		}

		bootstrapRoute := IsBootstrapRoute(path)
		trustedDesktop := cfg.HasTrustedView != nil && cfg.HasTrustedView(c)
		var phoneRoom context.Context
		if cfg.PairedPhoneRoom != nil {
			phoneRoom = cfg.PairedPhoneRoom(c)
		}
		hasPhoneHdr := cfg.HasPhoneHeader != nil && cfg.HasPhoneHeader(c)
		if strings.HasPrefix(path, "/api/") && !bootstrapRoute && hasPhoneHdr && phoneRoom == nil {
			AbortErrorCode(c, http.StatusForbidden, "phone_auth_required", "请通过当前配对手机或本机 Cage 窗口访问")
			return
		}
		remoteWin := cfg.HasRemoteWinView != nil && cfg.HasRemoteWinView(c)
		if (cfg.HasWindowsGuest || cfg.HasMacOSGuest) && strings.HasPrefix(path, "/api/") && !bootstrapRoute && !trustedDesktop && phoneRoom == nil && !remoteWin {
			AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请通过本机 Cage 窗口或当前配对手机打开客机")
			return
		}
		if strings.HasPrefix(path, "/api/") && phoneRoom != nil {
			ctx, cancel := context.WithCancel(c.Request.Context())
			stopPhone := context.AfterFunc(phoneRoom, cancel)
			defer func() { stopPhone(); cancel() }()
			c.Request = c.Request.WithContext(ctx)
		}
		if !StorageRecoveryRoute(c.Request.Method, path) && cfg.CheckStorage != nil {
			if err := cfg.CheckStorage(); err != nil {
				AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
				return
			}
		}
		c.Next()
	}
}
