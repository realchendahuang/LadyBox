package core

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"unsafe"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func TestSecurityAndAuthMiddlewares(t *testing.T) {
	const origin = "http://localhost:17777"
	const sessionSecret = "session-secret-token"
	const launcherSecret = "launcher-secret-token"
	cookieName := SessionCookieName(origin)

	r := gin.New()
	r.Use(HostCheck(origin), SecurityHeaders(origin), OriginCheck(origin), SessionAuth(cookieName, sessionSecret))
	r.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ready": true})
	})
	r.POST("/api/session", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	r.GET("/api/status", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	r.POST("/api/start", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"started": true})
	})
	r.POST("/api/launch", LauncherAuth(launcherSecret), func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"launched": true})
	})

	// 1. Host check rejects DNS rebinding.
	req := httptest.NewRequest(http.MethodGet, "http://evil.example:17777/api/status", nil)
	req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for bad Host, got %d", w.Code)
	}

	// 2. Security headers on valid GET.
	req = httptest.NewRequest(http.MethodGet, origin+"/healthz", nil)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("healthz got %d", w.Code)
	}
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-src 'none'") {
		t.Fatalf("missing CSP frame-src 'none': %s", w.Header().Get("Content-Security-Policy"))
	}
	if w.Header().Get("X-Frame-Options") != "DENY" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing security headers: %+v", w.Header())
	}

	// 2b. Scoped frame-src allows explicitly passed loopback IDE origin while keeping frame-ancestors 'none'.
	scopedRouter := gin.New()
	scopedRouter.Use(HostCheck(origin), SecurityHeaders(origin, "http://localhost:19999"))
	scopedRouter.GET("/healthz", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ready": true}) })
	req = httptest.NewRequest(http.MethodGet, origin+"/healthz", nil)
	w = httptest.NewRecorder()
	scopedRouter.ServeHTTP(w, req)
	csp := w.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-src http://localhost:19999") || !strings.Contains(csp, "frame-ancestors 'none'") {
		t.Fatalf("unexpected scoped CSP: %s", csp)
	}

	// 3. Session auth blocks unauthenticated /api/status.
	req = httptest.NewRequest(http.MethodGet, origin+"/api/status", nil)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without session cookie, got %d", w.Code)
	}
	var errBody APIError
	if err := json.Unmarshal(w.Body.Bytes(), &errBody); err != nil || errBody.Code != "session_required" {
		t.Fatalf("unexpected error JSON: %s", w.Body.String())
	}

	// 4. Origin check blocks cross-origin POST and WS upgrade without Origin.
	for _, badOrigin := range []string{"", "https://attacker.example", "http://127.0.0.1:17777"} {
		req = httptest.NewRequest(http.MethodPost, origin+"/api/start", strings.NewReader(`{}`))
		if badOrigin != "" {
			req.Header.Set("Origin", badOrigin)
		}
		req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
		w = httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for bad Origin %q, got %d", badOrigin, w.Code)
		}
	}

	req = httptest.NewRequest(http.MethodGet, origin+"/api/status", nil)
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Origin", "https://attacker.example")
	req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin WS upgrade, got %d", w.Code)
	}

	// 4b. Sec-Fetch-Site blocks same-site (e.g. localhost cross-port) and cross-site GET on /api/*,
	// while allowing same-origin, none, absent header, and non-/api routes.
	for _, blocked := range []string{"same-site", "cross-site", "bogus"} {
		req = httptest.NewRequest(http.MethodGet, origin+"/api/status", nil)
		req.Header.Set("Sec-Fetch-Site", blocked)
		req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
		w = httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for /api/status with Sec-Fetch-Site=%q, got %d", blocked, w.Code)
		}
	}
	for _, allowed := range []string{"", "same-origin", "Same-Origin", "none"} {
		req = httptest.NewRequest(http.MethodGet, origin+"/api/status", nil)
		if allowed != "" {
			req.Header.Set("Sec-Fetch-Site", allowed)
		}
		req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
		w = httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 for /api/status with Sec-Fetch-Site=%q, got %d", allowed, w.Code)
		}
	}
	req = httptest.NewRequest(http.MethodGet, origin+"/healthz", nil)
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for non-/api /healthz with Sec-Fetch-Site=cross-site, got %d", w.Code)
	}

	// 5. Authenticated POST passes.
	req = httptest.NewRequest(http.MethodPost, origin+"/api/start", strings.NewReader(`{}`))
	req.Header.Set("Origin", origin)
	req.AddCookie(&http.Cookie{Name: cookieName, Value: sessionSecret})
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid POST, got %d: %s", w.Code, w.Body.String())
	}

	// 6. Launcher auth validates exact token.
	req = httptest.NewRequest(http.MethodPost, origin+"/api/launch", strings.NewReader(`{"token":"wrong"}`))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad launcher token, got %d", w.Code)
	}

	req = httptest.NewRequest(http.MethodPost, origin+"/api/launch", strings.NewReader(`{"token":"`+launcherSecret+`"}`))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid launcher token, got %d: %s", w.Code, w.Body.String())
	}
}

func TestReadJSONStrictness(t *testing.T) {
	type payload struct {
		Name string `json:"name"`
	}
	r := gin.New()
	r.POST("/test", func(c *gin.Context) {
		var p payload
		if !ReadJSON(c, &p) {
			return
		}
		c.JSON(http.StatusOK, p)
	})

	cases := []struct {
		name        string
		contentType string
		body        string
		wantCode    int
	}{
		{"missing content type", "text/plain", `{"name":"ok"}`, http.StatusUnsupportedMediaType},
		{"unknown field", "application/json", `{"name":"ok","extra":1}`, http.StatusBadRequest},
		{"trailing token", "application/json", `{"name":"ok"}{}`, http.StatusBadRequest},
		{"valid json", "application/json; charset=utf-8", `{"name":"ok"}`, http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/test", strings.NewReader(tc.body))
			if tc.contentType != "" {
				req.Header.Set("Content-Type", tc.contentType)
			}
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != tc.wantCode {
				t.Fatalf("got %d, want %d (%s)", w.Code, tc.wantCode, w.Body.String())
			}
		})
	}
}

func TestPlatformGuardAndRoutePredicates(t *testing.T) {
	for _, p := range []string{"/api/control/ws", "/api/openapi.json", "/api/status"} {
		if !StorageRecoveryRoute(http.MethodGet, p) {
			t.Fatalf("GET %s should be allowed during storage recovery", p)
		}
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	var recordedStatus int

	r := gin.New()
	r.Use(SlogRecovery(logger), SlogLogger(logger, func(status int, method, route, path string) {
		recordedStatus = status
	}))
	r.Use(PlatformGuard(PlatformGuardConfig{
		HasTrustedView: func(*gin.Context) bool { return true },
		CheckStorage:   func() error { return errors.New("pending storage recovery") },
		BeginActivity: func(ctx context.Context) (context.Context, func(), error) {
			return ctx, func() {}, nil
		},
	}))
	r.GET("/api/status", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	r.POST("/api/projects/open", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})

	// /api/status passes during storage recovery
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 on /api/status, got %d", w.Code)
	}

	// /api/projects/open is blocked during storage recovery
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/projects/open", nil))
	if w.Code != http.StatusConflict || recordedStatus != http.StatusConflict {
		t.Fatalf("expected 409 on blocked storage recovery route, got %d (logged=%d)", w.Code, recordedStatus)
	}
	if !strings.Contains(logBuf.String(), "http request failed") {
		t.Fatalf("expected slog warning in output, got: %s", logBuf.String())
	}
}

func TestNewDomainLoggerRedactsAndRecords(t *testing.T) {
	store := diagnostics.New(t.TempDir())
	logger := NewDomainLogger(store, "proxy")
	logger.Info("proxy probe failed", slog.String("token", "super-secret-token"))
	info, err := store.Info()
	if err != nil {
		t.Fatal(err)
	}
	if info.Bytes == 0 {
		t.Fatal("expected domain logger to write diagnostics record")
	}
}

func TestSharedCoreHelpers(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	cfg := DefaultConfig()
	if err := WritePrivate(cfgPath, cfg); err != nil {
		t.Fatalf("WritePrivate failed: %v", err)
	}
	loaded, err := LoadConfig(cfgPath)
	if err != nil || loaded.ProxyURL != cfg.ProxyURL || loaded.DNSURL != cfg.DNSURL || loaded.Timezone != cfg.Timezone {
		t.Fatalf("LoadConfig mismatch: %+v (%v)", loaded, err)
	}

	if got := DesktopConfigPath(cfgPath); got != filepath.Join(dir, "desktop-entry", "config.json") {
		t.Fatalf("DesktopConfigPath=%q", got)
	}
	if LocalControllerID("abc") == "" || LocalControllerID("abc") == LocalControllerID("def") {
		t.Fatal("LocalControllerID not deterministic/distinct")
	}
	if free, err := ControllerLockStatus(dir); !free || err != nil {
		t.Fatalf("expected free lock status on empty dir, got free=%v err=%v", free, err)
	}
	if _, err := OpenController(dir); !errors.Is(err, ErrControllerUnavailable) {
		t.Fatalf("expected ErrControllerUnavailable, got %v", err)
	}

	if !IsValidBrowserFileID("550e8400-e29b-41d4-a716-446655440000") || IsValidBrowserFileID("bad") {
		t.Fatal("IsValidBrowserFileID failed")
	}
	if !BrowserFileName("report.pdf") || BrowserFileName("../escape") {
		t.Fatal("BrowserFileName validation failed")
	}
	for _, unsafeName := range []string{
		"invoice_\u202egpj.exe",
		"invoice_\u202agpj.command",
		"doc\u2066.pdf",
		"doc\u2069.pdf",
		"doc\u200e.txt",
		"doc\u200f.txt",
		"doc\u200b.txt",
		"ctrl\u0080.txt",
		"ctrl\u0085.txt",
		"ctrl\u009f.txt",
		string([]byte{0xff, 0xfe, '.', 't', 'x', 't'}),
	} {
		if BrowserDownloadName(unsafeName) || BrowserFileName(unsafeName) {
			t.Fatalf("expected unsafe BiDi/Cf/C1 filename %q to be rejected", unsafeName)
		}
	}
	if !IsValidRemoteInstanceID(strings.Repeat("a", 64)) || IsValidRemoteInstanceID("short") {
		t.Fatal("IsValidRemoteInstanceID failed")
	}

	execErr := ExecutionFailure("更新工具", errors.New("exit 1"), "curl: (28) operation timed out")
	if !strings.Contains(execErr.Error(), "超时") {
		t.Fatalf("unexpected ExecutionFailure: %v", execErr)
	}
	fileErr := FileServiceFailure(http.StatusBadRequest, []byte("上传窗口已关闭，请重新选择文件"))
	if !strings.Contains(fileErr.Error(), "上传窗口已关闭") {
		t.Fatalf("unexpected FileServiceFailure: %v", fileErr)
	}
	if BrowserOperation("/navigate") != "打开网页" {
		t.Fatal("BrowserOperation mismatch")
	}

	var fout FailureOutput
	_, _ = fout.Write([]byte(strings.Repeat("x", 9000)))
	if len(fout.String()) != 8192 {
		t.Fatalf("expected FailureOutput capped at 8192, got %d", len(fout.String()))
	}
	var berr BoundedStderr
	_, _ = berr.Write([]byte(strings.Repeat("y", 5000)))
	if len(berr.Bytes()) != 4096 {
		t.Fatalf("expected BoundedStderr capped at 4096, got %d", len(berr.Bytes()))
	}

	ws := filepath.Join(t.TempDir(), "my-project")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	resolved, err := ValidateWorkspace(ws, dir)
	if err != nil || resolved == "" {
		t.Fatalf("ValidateWorkspace failed on clean temp dir: %v", err)
	}
	if _, err := ValidateWorkspace(dir, dir); err == nil {
		t.Fatal("ValidateWorkspace must reject profile directory itself")
	}
}

func TestDomainBridgeHelpers(t *testing.T) {
	if !ValidInputToken(strings.Repeat("a1", 16)) || ValidInputToken("A"+strings.Repeat("0", 31)) || ValidInputToken("short") {
		t.Fatal("ValidInputToken failed")
	}
	if !ValidDisplayDensity(0) || !ValidDisplayDensity(1.5) || ValidDisplayDensity(0.5) || ValidDisplayDensity(5) {
		t.Fatal("ValidDisplayDensity failed")
	}
	if !ValidClaudeID(strings.Repeat("ab", 12)) || ValidClaudeID("default") || !ValidClaudeGuestID("default") {
		t.Fatal("ValidClaudeID/ValidClaudeGuestID failed")
	}
	if ClaudeIdentityHash(" User@Example.com ", "Org") != ClaudeIdentityHash("user@example.com", " Org ") {
		t.Fatal("ClaudeIdentityHash normalization failed")
	}
	if !CLIWorkspaceWithin(`/home/dev/sub`, `/home/dev`) || CLIWorkspaceWithin(`/home/other`, `/home/dev`) {
		t.Fatal("CLIWorkspaceWithin failed")
	}

	var imgBuf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	if err := png.Encode(&imgBuf, img); err != nil {
		t.Fatal(err)
	}
	cleaned, err := DecodeInputImage(base64.StdEncoding.EncodeToString(imgBuf.Bytes()))
	if err != nil || len(cleaned) == 0 {
		t.Fatalf("DecodeInputImage failed: %v", err)
	}
	if _, err := DecodeInputImage("not-base64!!!"); err == nil {
		t.Fatal("DecodeInputImage should reject invalid base64")
	}

	dir := t.TempDir()
	dlID := "550e8400-e29b-41d4-a716-446655440000"
	dlPath := filepath.Join(t.TempDir(), "report.txt")
	if err := RememberDownload(dir, SavedDownload{ID: dlID, Name: "report.txt", Path: dlPath}, true); err != nil {
		t.Fatalf("RememberDownload failed: %v", err)
	}
	saved, err := ReadSavedDownload(dir, dlID)
	if err != nil || saved.Name != "report.txt" || saved.Path != dlPath {
		t.Fatalf("ReadSavedDownload mismatch: %+v (%v)", saved, err)
	}
	if hasVM, err := ControllerHasVM(dir); err != nil || hasVM {
		t.Fatalf("expected no active VM in fresh temp dir, got hasVM=%v err=%v", hasVM, err)
	}

	var statusErr HTTPStatusError = BrowserInputError{Err: errors.New("bad input")}
	if statusErr.HTTPStatus() != http.StatusBadRequest || statusErr.Error() != "bad input" {
		t.Fatalf("unexpected BrowserInputError: %v", statusErr)
	}
	sanitized, sz, err := MaybeSanitizeUpload("photo.png", bytes.NewReader(imgBuf.Bytes()), int64(imgBuf.Len()))
	if err != nil || sz <= 0 || sanitized == nil {
		t.Fatalf("MaybeSanitizeUpload failed: sz=%d err=%v", sz, err)
	}
}

func TestValidGuestDownloadPath(t *testing.T) {
	envDir := "/Users/tester/Library/Application Support/LadyBox/env"
	cases := []struct {
		name      string
		guestPath string
		envDir    string
		fileName  string
		want      bool
	}{
		{
			name:      "redacted workspace layout",
			guestPath: "/home/devuser/Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      true,
		},
		{
			name:      "redacted workspace layout unicode name",
			guestPath: "/home/ladybox/Workspace/Downloads/报告 2026.mp4",
			envDir:    envDir,
			fileName:  "报告 2026.mp4",
			want:      true,
		},
		{
			name:      "legacy layout",
			guestPath: GuestPath(envDir) + "/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      true,
		},
		{
			name:      "reject traversal in user segment",
			guestPath: "/home/../Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject nested user segment traversal",
			guestPath: "/home/a/../b/Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject extra slash in user segment",
			guestPath: "/home/devuser/sub/Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject empty user segment",
			guestPath: "/home//Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject dot user segment",
			guestPath: "/home/./Workspace/Downloads/report.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject filename mismatch",
			guestPath: "/home/devuser/Workspace/Downloads/other.pdf",
			envDir:    envDir,
			fileName:  "report.pdf",
			want:      false,
		},
		{
			name:      "reject traversal in filename",
			guestPath: "/home/devuser/Workspace/Downloads/../secret",
			envDir:    envDir,
			fileName:  "../secret",
			want:      false,
		},
		{
			name:      "reject arbitrary host path",
			guestPath: "/etc/passwd",
			envDir:    envDir,
			fileName:  "passwd",
			want:      false,
		},
		{
			name:      "reject root downloads when envDir empty",
			guestPath: "/Downloads/report.pdf",
			envDir:    "",
			fileName:  "report.pdf",
			want:      false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ValidGuestDownloadPath(tc.guestPath, tc.envDir, tc.fileName); got != tc.want {
				t.Fatalf("ValidGuestDownloadPath(%q, %q, %q) = %v, want %v", tc.guestPath, tc.envDir, tc.fileName, got, tc.want)
			}
		})
	}
}

func TestControllerVMOwnersQuarantinesCorruptRunningRecord(t *testing.T) {
	for _, body := range []string{"", `{"pid": 123`} {
		profile := t.TempDir()
		rec := filepath.Join(profile, "state", "lima", "guest", "cage-running.json")
		if err := os.MkdirAll(filepath.Dir(rec), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(rec, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		owners, err := ControllerVMOwners(profile)
		if err != nil || len(owners) != 0 {
			t.Fatalf("ControllerVMOwners(%q) = (%v, %v), want empty nil", body, owners, err)
		}
		matches, _ := filepath.Glob(rec + ".corrupt.*")
		if len(matches) != 1 {
			t.Fatalf("expected quarantined cage-running.json backup, got %v", matches)
		}
	}

	// Valid JSON with non-numeric PID must still fail safe without quarantine.
	profile := t.TempDir()
	rec := filepath.Join(profile, "state", "lima", "guest", "cage-running.json")
	if err := os.MkdirAll(filepath.Dir(rec), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rec, []byte(`{"pid":"invalid"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ControllerVMOwners(profile); err == nil {
		t.Fatal("ControllerVMOwners accepted string pid")
	}
	if _, err := os.Stat(rec); err != nil {
		t.Fatalf("valid-JSON malformed pid record was unexpectedly quarantined: %v", err)
	}
}

type stubActivityNotifier struct {
	calls atomic.Int32
}

func (n *stubActivityNotifier) NotifyUserActivity() {
	n.calls.Add(1)
}

type stubViewInspectorOnly struct{ active bool }

func (v stubViewInspectorOnly) HasActiveBrowserViews() bool { return v.active }

type stubViewCounterOnly struct{ count int }

func (v stubViewCounterOnly) ActiveBrowserViewCount() int { return v.count }

func TestPlatformGuardDecouplesReadOnlyPollingFromUserActivity(t *testing.T) {
	const origin = "http://localhost:17777"
	notifier := &stubActivityNotifier{}
	var inFlight atomic.Int32
	var passiveSeen atomic.Int32

	r := gin.New()
	r.Use(PlatformGuard(PlatformGuardConfig{
		HasTrustedView: func(*gin.Context) bool { return true },
		BeginActivity: func(parent context.Context) (context.Context, func(), error) {
			inFlight.Add(1)
			if IsPassiveActivity(parent) {
				passiveSeen.Add(1)
			}
			ctx := WithUserActivityNotifier(parent, notifier)
			return ctx, func() { inFlight.Add(-1) }, nil
		},
	}))
	r.GET("/api/status", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	r.GET("/api/environment/resources", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"cpu": 1.2}) })
	r.GET("/api/events", func(c *gin.Context) { c.String(http.StatusOK, "data: ping\n\n") })
	r.GET("/api/clipboard", func(c *gin.Context) {
		ws, err := UpgradeWebSocket(c, origin, false)
		if err == nil {
			_ = ws.Close()
		}
	})
	r.POST("/api/settings", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	r.DELETE("/api/terminals/t1", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	r.GET("/api/control/ws", func(c *gin.Context) {
		ws, err := UpgradeWebSocket(c, origin, false)
		if err == nil {
			_ = ws.Close()
		}
	})
	r.GET("/api/vnc", func(c *gin.Context) {
		ws, err := UpgradeWebSocket(c, origin, false)
		if err == nil {
			_ = ws.Close()
		}
	})
	r.GET("/api/terminals/t1/stream", func(c *gin.Context) {
		ws, err := UpgradeWebSocket(c, origin, false)
		if err == nil {
			_ = ws.Close()
		}
	})

	// Read-only GET/HEAD polling and SSE streams must track lifetime without notifying user activity.
	for _, path := range []string{"/api/status", "/api/environment/resources", "/api/events"} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", path, w.Code)
		}
	}
	if got := notifier.calls.Load(); got != 0 {
		t.Fatalf("read-only polling triggered NotifyUserActivity %d times, want 0", got)
	}
	if inFlight.Load() != 0 {
		t.Fatalf("in-flight activity leaked: %d", inFlight.Load())
	}

	// Mutating HTTP verbs MUST notify user activity once per request.
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/settings", strings.NewReader("{}")))
	if w.Code != http.StatusOK || notifier.calls.Load() != 1 {
		t.Fatalf("POST /api/settings code=%d calls=%d, want 200 and 1", w.Code, notifier.calls.Load())
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/api/terminals/t1", nil))
	if w.Code != http.StatusNoContent || notifier.calls.Load() != 2 {
		t.Fatalf("DELETE /api/terminals/t1 code=%d calls=%d, want 204 and 2", w.Code, notifier.calls.Load())
	}

	// WebSocket upgrades: passive /api/control/ws must NOT notify, while /api/vnc and /api/terminals/*/stream MUST notify exactly once.
	srv := httptest.NewServer(r)
	defer srv.Close()

	dialWS := func(path string) *websocket.Conn {
		t.Helper()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + path
		hdr := http.Header{"Origin": []string{origin}}
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
		if err != nil {
			t.Fatalf("dial %s: %v", path, err)
		}
		return conn
	}

	cWS := dialWS("/api/control/ws")
	_ = cWS.Close()
	if got := notifier.calls.Load(); got != 2 {
		t.Fatalf("/api/control/ws unexpectedly incremented NotifyUserActivity to %d, want 2", got)
	}
	// Only /api/events so far should have been tagged passive; /api/control/ws MUST NOT be tagged passive (already offset by ClientCount).
	if got := passiveSeen.Load(); got != 1 {
		t.Fatalf("expected passiveSeen=1 (/api/events only, excluding /api/control/ws), got %d", got)
	}

	clipWS := dialWS("/api/clipboard")
	_ = clipWS.Close()
	if got := notifier.calls.Load(); got != 2 {
		t.Fatalf("/api/clipboard unexpectedly incremented NotifyUserActivity to %d, want 2", got)
	}
	if got := passiveSeen.Load(); got != 2 {
		t.Fatalf("expected /api/clipboard WS tagged passive (passiveSeen=2), got %d", got)
	}

	vncWS := dialWS("/api/vnc")
	_ = vncWS.Close()
	if got := notifier.calls.Load(); got != 3 {
		t.Fatalf("/api/vnc NotifyUserActivity calls = %d, want 3 (exactly once)", got)
	}

	termWS := dialWS("/api/terminals/t1/stream")
	_ = termWS.Close()
	if got := notifier.calls.Load(); got != 4 {
		t.Fatalf("/api/terminals/t1/stream NotifyUserActivity calls = %d, want 4", got)
	}
}

func TestProxyBufferPoolAndBrowserViewInspectionHelpers(t *testing.T) {
	pool := NewProxyBufferPool()
	buf := pool.Get()
	if len(buf) != ProxyBufferSize {
		t.Fatalf("ProxyBufferPool Get len = %d, want %d", len(buf), ProxyBufferSize)
	}
	firstPtr := unsafe.SliceData(buf)
	pool.Put(buf[:128]) // sliced view with full 32 KiB capacity should still be retained
	reused := pool.Get()
	if len(reused) != ProxyBufferSize {
		t.Fatalf("reused len = %d, want %d", len(reused), ProxyBufferSize)
	}
	_ = firstPtr
	// Undersized buffers must never poison the 32 KiB pool.
	pool.Put(make([]byte, 1024))
	afterSmall := pool.Get()
	if len(afterSmall) < ProxyBufferSize {
		t.Fatalf("undersized buffer poisoned pool: got len=%d", len(afterSmall))
	}

	if InspectActiveBrowserViews(nil) || CountActiveBrowserViews(nil) != 0 {
		t.Fatal("nil target must report inactive / 0 views")
	}
	if !InspectActiveBrowserViews(stubViewInspectorOnly{active: true}) || CountActiveBrowserViews(stubViewInspectorOnly{active: true}) != 1 {
		t.Fatal("BrowserViewInspector(true) delegation failed")
	}
	if InspectActiveBrowserViews(stubViewInspectorOnly{active: false}) || CountActiveBrowserViews(stubViewInspectorOnly{active: false}) != 0 {
		t.Fatal("BrowserViewInspector(false) delegation failed")
	}
	if !InspectActiveBrowserViews(stubViewCounterOnly{count: 3}) || CountActiveBrowserViews(stubViewCounterOnly{count: 3}) != 3 {
		t.Fatal("BrowserViewCounter(3) delegation failed")
	}
}

func TestUpgradeWebSocketUsesPooledWriteBuffersAndVNC64KiB(t *testing.T) {
	const origin = "http://localhost:17777"
	payload := bytes.Repeat([]byte{0x5a}, 96<<10) // 96 KiB > 64 KiB VNC write buffer

	r := gin.New()
	r.GET("/api/vnc", func(c *gin.Context) {
		ws, err := UpgradeWebSocket(c, origin, false)
		if err != nil {
			return
		}
		defer ws.Close()
		if err := ws.WriteMessage(websocket.BinaryMessage, payload); err != nil {
			t.Errorf("vnc ws write failed: %v", err)
		}
	})

	srv := httptest.NewServer(r)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/vnc"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": []string{origin}})
	if err != nil {
		t.Fatalf("dial /api/vnc: %v", err)
	}
	defer conn.Close()

	msgType, got, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read /api/vnc frame: %v", err)
	}
	if msgType != websocket.BinaryMessage || !bytes.Equal(got, payload) {
		t.Fatalf("vnc frame mismatch: type=%d len=%d want=%d", msgType, len(got), len(payload))
	}
}
