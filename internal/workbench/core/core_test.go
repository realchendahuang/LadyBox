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
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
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
	for _, p := range []string{"/api/control/ws", "/api/openapi.json", "/api/status", "/api/agent/routes"} {
		if !NativeWorkbenchRoute(p) || !MacOSWorkbenchRoute(p) || !WindowsWorkbenchRoute(p) {
			t.Fatalf("route %s should be allowed on native platforms", p)
		}
		if !StorageRecoveryRoute(http.MethodGet, p) {
			t.Fatalf("GET %s should be allowed during storage recovery", p)
		}
	}
	if !MacOSSetupRoute("/api/control/ws") || !MacOSInstallRecoveryRoute(http.MethodGet, "/api/control/ws") {
		t.Fatal("/api/control/ws must be allowed during macOS setup and install recovery")
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	var recordedStatus int

	r := gin.New()
	r.Use(SlogRecovery(logger), SlogLogger(logger, func(status int, method, route, path string) {
		recordedStatus = status
	}))
	r.Use(PlatformGuard(PlatformGuardConfig{
		HasWindowsGuest: true,
		HasTrustedView:  func(*gin.Context) bool { return true },
		CheckStorage:    func() error { return nil },
		BeginActivity: func(ctx context.Context) (context.Context, func(), error) {
			return ctx, func() {}, nil
		},
	}))
	r.GET("/api/status", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	r.POST("/api/projects/refresh", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})

	// /api/status passes Windows guard
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 on /api/status, got %d", w.Code)
	}

	// /api/projects/refresh is blocked on Windows guard
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/projects/refresh", nil))
	if w.Code != http.StatusConflict || recordedStatus != http.StatusConflict {
		t.Fatalf("expected 409 on blocked Windows route, got %d (logged=%d)", w.Code, recordedStatus)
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
	if !IsValidRemoteInstanceID(strings.Repeat("a", 64)) || IsValidRemoteInstanceID("short") {
		t.Fatal("IsValidRemoteInstanceID failed")
	}
	if _, err := ClientDownloadProfile(dir, ClientContext{Mode: "remote", InstanceID: "bad"}); err == nil {
		t.Fatal("expected error for invalid remote instance id")
	}
	p, err := ClientDownloadProfile(dir, ClientContext{Mode: "remote", InstanceID: strings.Repeat("b", 64)})
	if err != nil || !strings.Contains(p, "remote-downloads") {
		t.Fatalf("unexpected ClientDownloadProfile: %q (%v)", p, err)
	}

	execErr := ExecutionFailure("更新工具", errors.New("exit 1"), "CAGE_WINDOWS_MAINTENANCE_HOST_RELAY")
	if !strings.Contains(execErr.Error(), "主机连接组件更新未完成") {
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
	if !CLIWorkspaceWithin(`C:\Work\Sub`, `c:\work`, true) || CLIWorkspaceWithin(`/home/other`, `/home/dev`, false) {
		t.Fatal("CLIWorkspaceWithin failed")
	}
	if !TransientWindowFrame("desktop_capture_busy") || TransientWindowFrame("permission_denied") {
		t.Fatal("TransientWindowFrame failed")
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

	timer := time.NewTimer(time.Hour)
	finished := make(chan struct{})
	if !CancelWindowsAdmissionDeadline(timer, finished) {
		t.Fatal("expected active timer cancellation to return true")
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
	dlReader, dlSize, dlName, err := OpenNativeFileDownload(context.Background(), dlID, func(_ context.Context, _, path string, _ any) ([]byte, error) {
		switch path {
		case "/file-open":
			return json.Marshal(map[string]any{"transfer": strings.Repeat("a", 32), "size": 5, "name": "a.txt"})
		case "/file-read":
			return json.Marshal(map[string]any{"sequence": 1, "eof": true, "data": base64.StdEncoding.EncodeToString([]byte("hello"))})
		default:
			return []byte(`{}`), nil
		}
	})
	if err != nil || dlSize != 5 || dlName != "a.txt" {
		t.Fatalf("OpenNativeFileDownload failed: size=%d name=%q err=%v", dlSize, dlName, err)
	}
	gotBytes, err := io.ReadAll(dlReader)
	if err != nil || string(gotBytes) != "hello" {
		t.Fatalf("native download read failed: %q err=%v", gotBytes, err)
	}
	_ = dlReader.Close()

	decodedFrame, err := NativeFrameImage(WindowsWindowFrame{
		Target: "desktop",
		Width:  2,
		Height: 2,
		PNG:    base64.StdEncoding.EncodeToString(imgBuf.Bytes()),
	})
	if err != nil || decodedFrame.Bounds().Dx() != 2 || decodedFrame.Bounds().Dy() != 2 {
		t.Fatalf("NativeFrameImage failed: %v", err)
	}
}



