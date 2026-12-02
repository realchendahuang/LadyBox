package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

// ProxyBufferSize is the shared 32 KiB copy buffer size used across workbench reverse proxies.
const ProxyBufferSize = 32 << 10

type proxyBufferPool struct {
	pool sync.Pool
}

func (p *proxyBufferPool) Get() []byte {
	if bufPtr, ok := p.pool.Get().(*[]byte); ok && bufPtr != nil && cap(*bufPtr) >= ProxyBufferSize {
		return (*bufPtr)[:ProxyBufferSize]
	}
	return make([]byte, ProxyBufferSize)
}

func (p *proxyBufferPool) Put(b []byte) {
	if cap(b) < ProxyBufferSize {
		return
	}
	b = b[:ProxyBufferSize]
	p.pool.Put(&b)
}

var (
	sharedProxyBufferPool httputil.BufferPool = &proxyBufferPool{}
	wsWriteBufferPool16K                      = &sync.Pool{}
	wsWriteBufferPool64K                      = &sync.Pool{}
)

// ProxyBufferPool returns the process-wide 32 KiB httputil.BufferPool shared by
// desktop, IDE, and provider reverse proxies.
func ProxyBufferPool() httputil.BufferPool {
	return sharedProxyBufferPool
}

// NewProxyBufferPool constructs an isolated 32 KiB httputil.BufferPool (useful for tests).
func NewProxyBufferPool() httputil.BufferPool {
	return &proxyBufferPool{}
}

type userActivityNotifierKey struct{}
type userActivityNotifiedKey struct{}
type passiveActivityKey struct{}

// WithPassiveActivity marks a request context as a resident passive background
// stream (such as /api/clipboard WS or SSE event listeners other than /api/control/ws)
// so Close() still waits for stream cleanup without blocking idle auto-suspend
// or Browser.Audit backoff.
func WithPassiveActivity(ctx context.Context) context.Context {
	if ctx == nil {
		return nil
	}
	return context.WithValue(ctx, passiveActivityKey{}, true)
}

// IsPassiveActivity reports whether ctx was tagged via WithPassiveActivity.
func IsPassiveActivity(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(passiveActivityKey{}).(bool)
	return v
}

// IsNonControlPassiveStream reports whether r is a passive background listener
// stream NOT already accounted for by controlws.Hub.ClientCount() (namely
// /api/clipboard WebSocket upgrades, /api/events, and /api/browser/events).
func IsNonControlPassiveStream(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	switch r.URL.Path {
	case "/api/events", "/api/browser/events":
		return r.Method == http.MethodGet || r.Method == http.MethodHead
	case "/api/clipboard":
		return websocket.IsWebSocketUpgrade(r) || strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
	default:
		return false
	}
}

// WithUserActivityNotifier attaches a UserActivityNotifier to ctx so downstream
// middleware and interactive WebSocket handlers can report explicit user activity
// without coupling read-only background polling to idle-suspend tracking.
func WithUserActivityNotifier(ctx context.Context, notifier UserActivityNotifier) context.Context {
	if ctx == nil || notifier == nil {
		return ctx
	}
	return context.WithValue(ctx, userActivityNotifierKey{}, notifier)
}

// UserActivityNotifierFromContext extracts a UserActivityNotifier from ctx if present.
func UserActivityNotifierFromContext(ctx context.Context) (UserActivityNotifier, bool) {
	if ctx == nil {
		return nil, false
	}
	n, ok := ctx.Value(userActivityNotifierKey{}).(UserActivityNotifier)
	return n, ok && n != nil
}

// ShouldNotifyUserActivity reports whether an HTTP request represents explicit user
// interaction (mutating HTTP verbs or interactive WebSocket streams such as /api/vnc
// and /api/terminals/*) rather than background read-only polling or passive event streams.
func ShouldNotifyUserActivity(r *http.Request) bool {
	if r == nil {
		return false
	}
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	if websocket.IsWebSocketUpgrade(r) || strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		path := ""
		if r.URL != nil {
			path = r.URL.Path
		}
		switch path {
		case "/api/control/ws", "/api/events", "/api/browser/events", "/api/clipboard":
			return false
		default:
			return true
		}
	}
	return false
}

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

// HasTrustedView checks whether the request carries the local desktop launcher view cookie.
func HasTrustedView(r *http.Request, origin, token string) bool {
	c, err := r.Cookie(SessionCookieName(origin) + "-desktop")
	return err == nil && EqualSecret(c.Value, TrustedViewProof(token))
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
// Optional frameOrigins allow embedding scoped first-party loopback subframes (e.g. ideOrigin);
// when omitted or empty, frame-src remains 'none'.
func SecurityHeaders(origin string, frameOrigins ...string) gin.HandlerFunc {
	parsed, _ := url.Parse(origin)
	wsScheme := "ws://"
	if parsed != nil && parsed.Scheme == "https" {
		wsScheme = "wss://"
	}
	host := ""
	if parsed != nil {
		host = parsed.Host
	}
	var frames []string
	for _, fo := range frameOrigins {
		if fo = strings.TrimSpace(fo); fo != "" {
			frames = append(frames, fo)
		}
	}
	frameSrc := "'none'"
	if len(frames) > 0 {
		frameSrc = strings.Join(frames, " ")
	}
	csp := "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' " +
		wsScheme + host +
		"; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; object-src 'none'; frame-src " + frameSrc + "; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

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

// OriginCheck rejects cross-origin mutating requests, cross-origin WebSocket upgrades,
// and cross-origin/same-site browser requests to /api/* (e.g. localhost cross-port).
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
		if strings.HasPrefix(c.Request.URL.Path, "/api/") {
			if fetchSite := strings.TrimSpace(c.GetHeader("Sec-Fetch-Site")); fetchSite != "" &&
				!strings.EqualFold(fetchSite, "same-origin") &&
				!strings.EqualFold(fetchSite, "none") {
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
			AbortErrorCode(c, http.StatusUnauthorized, "session_required", "请从 LadyBox 应用重新打开工作台")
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
	writeBufSize := 16 << 10
	writePool := wsWriteBufferPool16K
	if c != nil && c.Request != nil && c.Request.URL != nil && c.Request.URL.Path == "/api/vnc" {
		writeBufSize = 64 << 10
		writePool = wsWriteBufferPool64K
	}
	up := websocket.Upgrader{
		CheckOrigin:       func(r *http.Request) bool { return r.Header.Get("Origin") == origin },
		ReadBufferSize:    16 << 10,
		WriteBufferSize:   writeBufSize,
		WriteBufferPool:   writePool,
		EnableCompression: compression,
	}
	ws, err := up.Upgrade(c.Writer, c.Request, nil)
	if err == nil {
		reqCtx := c.Request.Context()
		if ShouldNotifyUserActivity(c.Request) {
			if notified, _ := reqCtx.Value(userActivityNotifiedKey{}).(bool); !notified {
				if notifier, ok := UserActivityNotifierFromContext(reqCtx); ok {
					notifier.NotifyUserActivity()
				}
			}
		}
		context.AfterFunc(reqCtx, func() { _ = ws.Close() })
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

// PlatformGuardConfig configures mode- and storage-specific route guards.
type PlatformGuardConfig struct {
	DesktopEntry       bool
	CheckStorage       func() error
	HandleRemote       func(*gin.Context) bool
	BeginActivity      func(context.Context) (context.Context, func(), error)
	HasTrustedView     func(*gin.Context) bool
	Lifecycle          any    // optional duck-typed interface{ NotifyUserActivity() }
	NotifyUserActivity func() // optional explicit callback for user interaction tracking
}

func notifyPlatformUserActivity(cfg PlatformGuardConfig, ctx context.Context) bool {
	if cfg.NotifyUserActivity != nil {
		cfg.NotifyUserActivity()
		return true
	}
	if cfg.Lifecycle != nil {
		if n, ok := cfg.Lifecycle.(interface{ NotifyUserActivity() }); ok {
			n.NotifyUserActivity()
			return true
		}
	}
	if n, ok := UserActivityNotifierFromContext(ctx); ok {
		n.NotifyUserActivity()
		return true
	}
	return false
}

// PlatformGuard applies the workbench's platform, remote forwarding,
// activity lifetime, and storage readiness checks.
func PlatformGuard(cfg PlatformGuardConfig) gin.HandlerFunc {
	return func(c *gin.Context) {
		r := c.Request
		path := r.URL.Path

		// Launcher-local routes are always handled by this listener only.
		if strings.HasPrefix(path, "/api/desktop-local/") || path == "/api/desktop-owner" {
			if (strings.HasPrefix(path, "/api/desktop-local/") && cfg.DesktopEntry) ||
				(path == "/api/desktop-owner" && !cfg.DesktopEntry) {
				AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
				return
			}
			c.Next()
			return
		}
		if path == "/api/remote/manifest" && cfg.DesktopEntry {
			AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
			return
		}
		if path == "/api/client/about" {
			c.Next()
			return
		}
		if strings.HasPrefix(path, "/api/mobile/") {
			if cfg.DesktopEntry && r.Header.Get(ConnectionHeader) != "" && cfg.HandleRemote != nil {
				if cfg.HandleRemote(c) {
					c.Abort()
					return
				}
			}
			if cfg.DesktopEntry {
				AbortErrorCode(c, http.StatusConflict, "host_required", "请连接运行 LadyBox 环境的主机")
				return
			}
		} else if cfg.HandleRemote != nil {
			if cfg.HandleRemote(c) {
				c.Abort()
				return
			}
		}

		if cfg.BeginActivity != nil {
			actParent := r.Context()
			if IsNonControlPassiveStream(r) {
				actParent = WithPassiveActivity(actParent)
			}
			ctx, finish, err := cfg.BeginActivity(actParent)
			if err != nil {
				AbortErrorCode(c, http.StatusServiceUnavailable, "updating", "后台正在更新，请重新打开 LadyBox。")
				return
			}
			defer finish()
			c.Request = r.WithContext(ctx)
		}

		if !StorageRecoveryRoute(c.Request.Method, path) && cfg.CheckStorage != nil {
			if err := cfg.CheckStorage(); err != nil {
				AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
				return
			}
		}

		if ShouldNotifyUserActivity(c.Request) {
			reqCtx := c.Request.Context()
			if notifyPlatformUserActivity(cfg, reqCtx) {
				c.Request = c.Request.WithContext(context.WithValue(reqCtx, userActivityNotifiedKey{}, true))
			}
		}
		c.Next()
	}
}
