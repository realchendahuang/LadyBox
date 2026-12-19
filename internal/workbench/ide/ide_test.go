package ide

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type mockRuntime struct {
	profile         string
	origin          string
	ready           bool
	running         bool
	lockProjectOpFn func(context.Context) bool
	opUnlockFn      func()
}

func (m *mockRuntime) Profile() string                         { return m.profile }
func (m *mockRuntime) ConfigPath() string                      { return filepath.Join(m.profile, "config.json") }
func (m *mockRuntime) Exe() string                             { return "/bin/cage" }
func (m *mockRuntime) Origin() string                          { return m.origin }
func (m *mockRuntime) InstanceID() string                      { return strings.Repeat("a", 64) }
func (m *mockRuntime) IsReady() bool                           { return m.ready }
func (m *mockRuntime) SetReady(bool)                           {}
func (m *mockRuntime) IsClosing() bool                         { return false }
func (m *mockRuntime) SetClosing(bool)                         {}
func (m *mockRuntime) IsVMRunning() bool                       { return m.running }
func (m *mockRuntime) IsDesktopEntry() bool                    { return false }
func (m *mockRuntime) LocalVMStorage() bool                    { return true }
func (m *mockRuntime) StorageRecoveryRequired() bool           { return false }
func (m *mockRuntime) IsGuestUpdateRequired() bool             { return false }
func (m *mockRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (m *mockRuntime) ToolsNetworkAllowed() bool               { return true }
func (m *mockRuntime) DesktopKey() ([]byte, error)             { return nil, nil }
func (m *mockRuntime) OpLocker() core.TryLocker                { return nil }
func (m *mockRuntime) OpTryLock() bool                         { return true }
func (m *mockRuntime) OpUnlock() {
	if m.opUnlockFn != nil {
		m.opUnlockFn()
	}
}
func (m *mockRuntime) SafetyLocker() sync.Locker        { return &sync.Mutex{} }
func (m *mockRuntime) LifetimeContext() context.Context { return context.Background() }
func (m *mockRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(context.Background())
}
func (m *mockRuntime) BeginActivity(p context.Context) (context.Context, func(), error) {
	return p, func() {}, nil
}
func (m *mockRuntime) NetworkMonitorDone() <-chan struct{} { return make(chan struct{}) }
func (m *mockRuntime) IncProjectOperationWaiters()         {}
func (m *mockRuntime) DecProjectOperationWaiters()         {}
func (m *mockRuntime) LockProjectOperation(ctx context.Context) bool {
	if m.lockProjectOpFn != nil {
		return m.lockProjectOpFn(ctx)
	}
	return true
}
func (m *mockRuntime) Shutdown() {}

type mockProjects struct {
	authorized     []string
	ensureShareErr error
	ensureShareFn  func(path string) error
	ensuredPaths   []string
}

func (m *mockProjects) ProjectPaths() ([]string, error) {
	return append([]string(nil), m.authorized...), nil
}
func (m *mockProjects) ProjectWorkspace(path string) (string, error) {
	if slices.Contains(m.authorized, path) {
		return path, nil
	}
	return "", fmt.Errorf("unauthorized workspace: %s", path)
}
func (m *mockProjects) ProjectGroups() ([]core.ProjectGroup, error) {
	out := make([]core.ProjectGroup, 0, len(m.authorized))
	for _, p := range m.authorized {
		out = append(out, core.ProjectGroup{Workspace: p, Name: filepath.Base(p), Folders: []string{p}})
	}
	return out, nil
}
func (m *mockProjects) ProjectFolders(w string) ([]string, error)             { return []string{w}, nil }
func (m *mockProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }
func (m *mockProjects) ProjectErrors() []core.ProjectShareError               { return nil }
func (m *mockProjects) ProjectShareCount() int                                { return len(m.authorized) }
func (m *mockProjects) ProjectMountModes() map[string]string                  { return nil }
func (m *mockProjects) CLIWorkspace(raw string) string                        { return "/workspace/" + filepath.Base(raw) }
func (m *mockProjects) ConnectProject(w string, _ bool) (string, error)       { return w, nil }
func (m *mockProjects) EnsureProjectShare(path string) error {
	m.ensuredPaths = append(m.ensuredPaths, path)
	if m.ensureShareFn != nil {
		return m.ensureShareFn(path)
	}
	return m.ensureShareErr
}
func (m *mockProjects) RestoreProjectShares()                   {}
func (m *mockProjects) CloseProjectShares()                     {}
func (m *mockProjects) RequireCurrentLinuxTransferMount() error { return nil }

type mockGuest struct {
	workspace string
	quickFn   func(ctx context.Context, script string) ([]byte, error)
}

func (g *mockGuest) Guest(ctx context.Context, cmd string) ([]byte, error) {
	if g.quickFn != nil {
		return g.quickFn(ctx, cmd)
	}
	return nil, nil
}
func (g *mockGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	if g.quickFn != nil {
		return g.quickFn(ctx, cmd)
	}
	return nil, nil
}
func (g *mockGuest) GuestControl(ctx context.Context, script, _ string) ([]byte, error) {
	return g.GuestQuick(ctx, script)
}
func (g *mockGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *mockGuest) SSHCommand(context.Context, ...string) *exec.Cmd               { return nil }
func (g *mockGuest) SSHCommandWithForwarding(context.Context, ...string) *exec.Cmd { return nil }
func (g *mockGuest) SSHTarget() string                                             { return "lima-test" }
func (g *mockGuest) LinuxTemplate(s string) (string, error)                        { return s, nil }
func (g *mockGuest) LinuxPathHasPrefix(p, prefix string) bool                      { return strings.HasPrefix(p, prefix) }
func (g *mockGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *mockGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (g *mockGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (g *mockGuest) EnvironmentDir() string             { return "" }
func (g *mockGuest) InstanceDir() string                { return "" }
func (g *mockGuest) Workspace() string                  { return g.workspace }

type recordedEvent struct {
	topic   string
	payload any
}

type mockEvents struct {
	mu     sync.Mutex
	events []recordedEvent
}

func (e *mockEvents) Publish(eventType string, payload any) uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, recordedEvent{topic: eventType, payload: payload})
	return uint64(len(e.events))
}

func (e *mockEvents) count(topic string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	n := 0
	for _, ev := range e.events {
		if ev.topic == topic {
			n++
		}
	}
	return n
}

func startMockUpstreamCodeServer(t *testing.T, receivedCookies *[]string, mu *sync.Mutex) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		*receivedCookies = append(*receivedCookies, r.Header.Get("Cookie"))
		mu.Unlock()

		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"alive"}`))
			return
		}
		if r.URL.Path == "/ws" {
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			for {
				mt, data, err := ws.ReadMessage()
				if err != nil {
					return
				}
				if err := ws.WriteMessage(mt, append([]byte("echo:"), data...)); err != nil {
					return
				}
			}
		}
		if r.URL.Path == "/webview/browser/pre/index.html" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<!doctype html><html><head><title>webview</title></head><body>ok</body></html>"))
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Set-Cookie", "upstream_secret=leak; Path=/")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'self'")
		_, _ = w.Write([]byte("<!doctype html><html><head><title>code</title></head><body><div class=\"monaco-workbench\"></div></body></html>"))
	}))
}

func listenLocalhost(t *testing.T, handler http.Handler) (string, int) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	port := ln.Addr().(*net.TCPAddr).Port
	return fmt.Sprintf("http://localhost:%d", port), port
}

func newTestAPIRouter(svc *Service) *gin.Engine {
	r := gin.New()
	reg := openapi.NewRegistry("test", "0.0.1")
	svc.RegisterRoutes(reg)
	reg.Mount(r)
	return r
}

func TestIDEProxySecurityTicketCookieInjectionAndWS(t *testing.T) {
	var cookieMu sync.Mutex
	var upstreamCookies []string
	upstream := startMockUpstreamCodeServer(t, &upstreamCookies, &cookieMu)
	defer upstream.Close()
	upstreamURL, _ := url.Parse(upstream.URL)

	nowTime := time.Date(2026, 11, 21, 12, 0, 0, 0, time.UTC)
	var timeMu sync.Mutex
	nowFn := func() time.Time {
		timeMu.Lock()
		defer timeMu.Unlock()
		return nowTime
	}

	profile := t.TempDir()
	projA := filepath.Join(t.TempDir(), "alpha")
	_ = os.MkdirAll(projA, 0o755)
	events := &mockEvents{}

	svc := New(Deps{
		Runtime:         &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
		Projects:        &mockProjects{authorized: []string{projA}},
		Guest:           &mockGuest{workspace: projA},
		Events:          events,
		WorkbenchOrigin: "http://localhost:17777",
		GuestBaseURL:    upstream.URL,
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", upstreamURL.Host)
		},
		Now: nowFn,
	})
	defer svc.Close()

	ideOrigin, idePort := listenLocalhost(t, svc.ProxyHandler())
	svc.SetIDEOrigin(idePort, ideOrigin)
	apiRouter := newTestAPIRouter(svc)

	// 1. Issue ticket for authorized project.
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, projA)+`}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	apiRouter.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("issue ticket failed: %d %s", w.Code, w.Body.String())
	}
	var ticketResp IDETicketResponse
	if err := json.Unmarshal(w.Body.Bytes(), &ticketResp); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(ticketResp.URL, ideOrigin+"/?ticket=") || !strings.Contains(ticketResp.URL, "folder=%2Fworkspace%2Falpha") {
		t.Fatalf("unexpected ticket URL: %q", ticketResp.URL)
	}

	// 2. Unauthenticated HTTP and WebSocket must fail with 401.
	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	unauthResp, err := noRedirectClient.Get(ideOrigin + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without cookie, got %d", unauthResp.StatusCode)
	}
	_, wsUnauthResp, wsErr := websocket.DefaultDialer.Dial("ws://"+strings.TrimPrefix(ideOrigin, "http://")+"/ws", http.Header{
		"Origin": {ideOrigin},
	})
	if wsErr == nil || wsUnauthResp == nil || wsUnauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated WS, got err=%v resp=%v", wsErr, wsUnauthResp)
	}

	// 3. DNS rebinding Host check must fail with 403.
	rebindReq, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/", idePort), nil)
	rebindReq.Host = fmt.Sprintf("evil.example:%d", idePort)
	rebindResp, err := noRedirectClient.Do(rebindReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = rebindResp.Body.Close()
	if rebindResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for DNS rebinding Host, got %d", rebindResp.StatusCode)
	}

	// 4. Redeem single-use ticket -> 302 redirect stripping ?ticket= and setting scoped HttpOnly cookie.
	redeemResp, err := noRedirectClient.Get(ticketResp.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = redeemResp.Body.Close()
	if redeemResp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 from ticket redemption, got %d", redeemResp.StatusCode)
	}
	loc := redeemResp.Header.Get("Location")
	if strings.Contains(loc, "ticket=") || !strings.Contains(loc, "folder=") {
		t.Fatalf("ticket leaked or folder missing in redirect Location: %q", loc)
	}
	cookies := redeemResp.Cookies()
	if len(cookies) != 1 || cookies[0].Name != fmt.Sprintf("cage_ide_session_%d", idePort) || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("unexpected IDE cookie attributes: %+v", cookies)
	}
	ideCookie := cookies[0]

	// Replay same ticket must fail with 401.
	replayResp, err := noRedirectClient.Get(ticketResp.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed ticket accepted with %d", replayResp.StatusCode)
	}

	// Expired ticket must fail with 401.
	wExp := httptest.NewRecorder()
	expReq := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, projA)+`}`))
	expReq.Header.Set("Content-Type", "application/json")
	apiRouter.ServeHTTP(wExp, expReq)
	var expTicket IDETicketResponse
	_ = json.Unmarshal(wExp.Body.Bytes(), &expTicket)
	timeMu.Lock()
	nowTime = nowTime.Add(ticketTTL + time.Second)
	timeMu.Unlock()
	expiredResp, err := noRedirectClient.Get(expTicket.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = expiredResp.Body.Close()
	if expiredResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired ticket accepted with %d", expiredResp.StatusCode)
	}

	// 5. Authenticated root HTML request with RFC 6265 workbench cookie contamination check.
	rootReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/", nil)
	rootReq.AddCookie(ideCookie)
	rootReq.AddCookie(&http.Cookie{Name: "cage_session_17777", Value: "SUPER_SECRET_WORKBENCH_SESSION"})
	rootResp, err := noRedirectClient.Do(rootReq)
	if err != nil {
		t.Fatal(err)
	}
	bodyBytes, _ := io.ReadAll(rootResp.Body)
	_ = rootResp.Body.Close()
	if rootResp.StatusCode != http.StatusOK {
		t.Fatalf("root HTML request got %d", rootResp.StatusCode)
	}
	if !strings.Contains(string(bodyBytes), pureCSSLinkTag) {
		t.Fatalf("root HTML missing pure.css injection: %s", string(bodyBytes))
	}
	if rootResp.Header.Get("X-Frame-Options") != "" {
		t.Fatalf("X-Frame-Options not stripped: %q", rootResp.Header.Get("X-Frame-Options"))
	}
	if len(rootResp.Cookies()) != 0 {
		t.Fatalf("upstream Set-Cookie leaked to browser: %+v", rootResp.Cookies())
	}
	csp := rootResp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-ancestors http://localhost:17777 "+ideOrigin) {
		t.Fatalf("unexpected frame-ancestors CSP: %q", csp)
	}

	cookieMu.Lock()
	for _, seen := range upstreamCookies {
		if seen != "" {
			t.Fatalf("RFC 6265 cookie leaked upstream: %q", seen)
		}
	}
	cookieMu.Unlock()

	// Nested webview HTML must NOT receive pure.css injection.
	wvReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/webview/browser/pre/index.html", nil)
	wvReq.AddCookie(ideCookie)
	wvResp, err := noRedirectClient.Do(wvReq)
	if err != nil {
		t.Fatal(err)
	}
	wvBody, _ := io.ReadAll(wvResp.Body)
	_ = wvResp.Body.Close()
	if strings.Contains(string(wvBody), pureCSSPath) {
		t.Fatalf("pure.css must NOT be injected into nested webview HTML: %s", string(wvBody))
	}

	// 6. Toggle layout mode -> persists ide-state.json, changes pure.css, emits ide.status.
	modeReq := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/mode", strings.NewReader(`{"mode":"ide"}`))
	modeReq.Header.Set("Content-Type", "application/json")
	wMode := httptest.NewRecorder()
	apiRouter.ServeHTTP(wMode, modeReq)
	if wMode.Code != http.StatusOK {
		t.Fatalf("set mode failed: %d %s", wMode.Code, wMode.Body.String())
	}
	if events.count("ide.status") == 0 {
		t.Fatal("expected ide.status Control WS event")
	}
	cssReq, _ := http.NewRequest(http.MethodGet, ideOrigin+pureCSSPath, nil)
	cssReq.AddCookie(ideCookie)
	cssResp, err := noRedirectClient.Do(cssReq)
	if err != nil {
		t.Fatal(err)
	}
	cssBody, _ := io.ReadAll(cssResp.Body)
	_ = cssResp.Body.Close()
	if strings.Contains(string(cssBody), "display: none") {
		t.Fatalf("ide mode should not hide chrome: %s", string(cssBody))
	}

	// 7. Cross-origin WebSocket rejected (403); valid WebSocket passes (101) and echoes.
	_, crossWSResp, crossErr := websocket.DefaultDialer.Dial("ws://"+strings.TrimPrefix(ideOrigin, "http://")+"/ws", http.Header{
		"Origin": {"https://attacker.example"},
		"Cookie": {ideCookie.String()},
	})
	if crossErr == nil || crossWSResp == nil || crossWSResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin WS, got err=%v resp=%v", crossErr, crossWSResp)
	}

	wsConn, validWSResp, err := websocket.DefaultDialer.Dial("ws://"+strings.TrimPrefix(ideOrigin, "http://")+"/ws", http.Header{
		"Origin": {ideOrigin},
		"Cookie": {ideCookie.String()},
	})
	if err != nil || validWSResp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected valid WS upgrade, got err=%v resp=%v", err, validWSResp)
	}
	defer wsConn.Close()
	if err := wsConn.WriteMessage(websocket.TextMessage, []byte("hello-claude")); err != nil {
		t.Fatal(err)
	}
	_, msg, err := wsConn.ReadMessage()
	if err != nil || string(msg) != "echo:hello-claude" {
		t.Fatalf("unexpected WS echo: msg=%q err=%v", string(msg), err)
	}

	// 8. Unauthorized project path rejected on POST /api/ide/ticket.
	badProjReq := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":"/etc"}`))
	badProjReq.Header.Set("Content-Type", "application/json")
	wBad := httptest.NewRecorder()
	apiRouter.ServeHTTP(wBad, badProjReq)
	if wBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized project, got %d %s", wBad.Code, wBad.Body.String())
	}
}

func TestIDEGatewayRelayAcrossLoopbackPorts(t *testing.T) {
	var cookieMu sync.Mutex
	var upstreamCookies []string
	upstream := startMockUpstreamCodeServer(t, &upstreamCookies, &cookieMu)
	defer upstream.Close()
	upstreamURL, _ := url.Parse(upstream.URL)

	proj := filepath.Join(t.TempDir(), "gamma")
	_ = os.MkdirAll(proj, 0o755)

	// Workload service & listeners
	workloadSvc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17780", ready: true, running: true},
		Projects:        &mockProjects{authorized: []string{proj}},
		Guest:           &mockGuest{workspace: proj},
		WorkbenchOrigin: "http://localhost:17780",
		GuestBaseURL:    upstream.URL,
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", upstreamURL.Host)
		},
	})
	defer workloadSvc.Close()
	workloadIDEOrigin, workloadIDEPort := listenLocalhost(t, workloadSvc.ProxyHandler())
	workloadSvc.SetIDEOrigin(workloadIDEPort, workloadIDEOrigin)
	workloadAPI := newTestAPIRouter(workloadSvc)
	workloadAPIOrigin, _ := listenLocalhost(t, workloadAPI)

	// Desktop gateway service & listeners
	gatewaySvc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17790", ready: true, running: true},
		WorkbenchOrigin: "http://localhost:17790",
		DesktopEntry:    true,
	})
	defer gatewaySvc.Close()
	gwIDEOrigin, gwIDEPort := listenLocalhost(t, gatewaySvc.ProxyHandler())
	gatewaySvc.SetIDEOrigin(gwIDEPort, gwIDEOrigin)

	gwRouter := gin.New()
	gwRouter.Any("/api/ide/*path", func(c *gin.Context) {
		if !gatewaySvc.HandleGatewayRoute(c, workloadAPIOrigin, http.DefaultClient) {
			core.AbortError(c, http.StatusNotFound, "not handled")
		}
	})

	// Request ticket through gateway
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17790/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	gwRouter.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("gateway ticket failed: %d %s", w.Code, w.Body.String())
	}
	var ticket IDETicketResponse
	_ = json.Unmarshal(w.Body.Bytes(), &ticket)
	if ticket.Origin != gwIDEOrigin || ticket.Port != gwIDEPort || !strings.HasPrefix(ticket.URL, gwIDEOrigin+"/?ticket=") {
		t.Fatalf("unexpected gateway ticket: %+v", ticket)
	}

	// Browser redeems ONLY on gateway IDE port; workload cookie stays inside Go memory.
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	redeemResp, err := noRedirect.Get(ticket.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = redeemResp.Body.Close()
	if redeemResp.StatusCode != http.StatusFound || len(redeemResp.Cookies()) != 1 {
		t.Fatalf("unexpected gateway ticket redemption: code=%d cookies=%+v", redeemResp.StatusCode, redeemResp.Cookies())
	}
	gwCookie := redeemResp.Cookies()[0]
	if gwCookie.Name != fmt.Sprintf("cage_ide_session_%d", gwIDEPort) {
		t.Fatalf("gateway returned wrong cookie name %q", gwCookie.Name)
	}

	// Fetch root HTML through gateway -> workload -> upstream code-server.
	htmlReq, _ := http.NewRequest(http.MethodGet, gwIDEOrigin+"/", nil)
	htmlReq.AddCookie(gwCookie)
	htmlResp, err := noRedirect.Do(htmlReq)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(htmlResp.Body)
	_ = htmlResp.Body.Close()
	if htmlResp.StatusCode != http.StatusOK || strings.Count(string(body), pureCSSLinkTag) != 1 {
		t.Fatalf("gateway relayed HTML invalid: code=%d body=%s", htmlResp.StatusCode, string(body))
	}
	if !strings.Contains(htmlResp.Header.Get("Content-Security-Policy"), "frame-ancestors http://localhost:17790 "+gwIDEOrigin) {
		t.Fatalf("gateway CSP did not rewrite frame-ancestors: %q", htmlResp.Header.Get("Content-Security-Policy"))
	}

	// Fetch /__ladybox/chrome.js through gateway: parentOrigin MUST be rewritten to gateway's
	// workbench origin (http://localhost:17790), never left as workload's (http://localhost:17780).
	chromeReq, _ := http.NewRequest(http.MethodGet, gwIDEOrigin+chromeJSPath, nil)
	chromeReq.AddCookie(gwCookie)
	chromeResp, err := noRedirect.Do(chromeReq)
	if err != nil {
		t.Fatal(err)
	}
	chromeBody, _ := io.ReadAll(chromeResp.Body)
	_ = chromeResp.Body.Close()
	if chromeResp.StatusCode != http.StatusOK {
		t.Fatalf("gateway relayed chrome.js failed: code=%d body=%s", chromeResp.StatusCode, string(chromeBody))
	}
	if !strings.Contains(string(chromeBody), `var parentOrigin="http://localhost:17790";`) {
		t.Fatalf("gateway chrome.js did not rewrite parentOrigin to gateway wbOrigin: %s", string(chromeBody))
	}
	if strings.Contains(string(chromeBody), "http://localhost:17780") {
		t.Fatalf("gateway chrome.js leaked workload wbOrigin: %s", string(chromeBody))
	}
	if cl := chromeResp.Header.Get("Content-Length"); cl != "" && cl != fmt.Sprintf("%d", len(chromeBody)) {
		t.Fatalf("gateway chrome.js Content-Length mismatch: header=%q bodyLen=%d", cl, len(chromeBody))
	}

	// WebSocket echo through gateway -> workload -> upstream.
	wsConn, wsResp, err := websocket.DefaultDialer.Dial("ws://"+strings.TrimPrefix(gwIDEOrigin, "http://")+"/ws", http.Header{
		"Origin": {gwIDEOrigin},
		"Cookie": {gwCookie.String()},
	})
	if err != nil || wsResp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("gateway relayed WS failed: err=%v resp=%v", err, wsResp)
	}
	defer wsConn.Close()
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte("gw-ping"))
	_, reply, err := wsConn.ReadMessage()
	if err != nil || string(reply) != "echo:gw-ping" {
		t.Fatalf("unexpected gateway WS reply: %q err=%v", string(reply), err)
	}

	// ResetRelaySessions invalidates gateway IDE cookies AND terminates live relayed WS connections.
	gatewaySvc.ResetRelaySessions()
	_ = wsConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, readErr := wsConn.ReadMessage(); readErr == nil {
		t.Fatal("expected live gateway relay WebSocket to close after ResetRelaySessions")
	}
	staleReq, _ := http.NewRequest(http.MethodGet, gwIDEOrigin+"/", nil)
	staleReq.AddCookie(gwCookie)
	staleResp, err := noRedirect.Do(staleReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after ResetRelaySessions, got %d", staleResp.StatusCode)
	}

	cookieMu.Lock()
	for _, seen := range upstreamCookies {
		if seen != "" {
			t.Fatalf("upstream code-server saw leaked cookies: %q", seen)
		}
	}
	cookieMu.Unlock()
}

func TestIDEProjectsSessionsGrouping(t *testing.T) {
	proj1 := filepath.Join(t.TempDir(), "app-one")
	proj2 := filepath.Join(t.TempDir(), "app-two")
	_ = os.MkdirAll(proj1, 0o755)
	_ = os.MkdirAll(proj2, 0o755)

	scannerReply, _ := json.Marshal(rawGuestSessionsReply{
		ConfigDir: "/home/devuser/.claude",
		Sessions: []rawGuestSessionEntry{
			{
				ID:        "sess-1",
				Title:     "Fix build script",
				Workspace: "/workspace/app-one",
				UpdatedAt: 1700000100,
				Running:   true,
				Active:    true,
			},
			{
				ID:        "sess-2",
				Title:     "Earlier task",
				Workspace: "/workspace/app-one",
				UpdatedAt: 1700000000,
			},
		},
	})

	svc := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{proj1, proj2}},
		Guest: &mockGuest{
			workspace: proj1,
			quickFn: func(context.Context, string) ([]byte, error) {
				return scannerReply, nil
			},
		},
	})
	defer svc.Close()

	resp, err := svc.scanGuestSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Projects) != 2 {
		t.Fatalf("expected 2 authorized projects, got %d", len(resp.Projects))
	}
	if len(resp.Projects[0].Sessions) != 2 || resp.Projects[0].Sessions[0].ID != "sess-1" {
		t.Fatalf("unexpected grouped sessions for proj1: %+v", resp.Projects[0])
	}
	if resp.Projects[1].Sessions == nil || len(resp.Projects[1].Sessions) != 0 {
		t.Fatalf("expected non-nil empty slice for proj2, got %+v", resp.Projects[1].Sessions)
	}
	if !strings.Contains(cage.IDESessionsScript(), "scan(") {
		t.Fatal("expected embedded IDESessionsScript")
	}
}

func TestIssueTicketEnsuresProjectShare(t *testing.T) {
	proj := filepath.Join(t.TempDir(), "delta")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	projects := &mockProjects{
		authorized:     []string{proj},
		ensureShareErr: fmt.Errorf("virtiofs mount unavailable"),
	}
	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects:        projects,
		Guest:           &mockGuest{workspace: proj},
		WorkbenchOrigin: "http://localhost:17777",
	})
	defer svc.Close()

	apiRouter := newTestAPIRouter(svc)
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	apiRouter.ServeHTTP(w, req)

	if len(projects.ensuredPaths) != 1 || projects.ensuredPaths[0] != proj {
		t.Fatalf("expected EnsureProjectShare(%q), got %+v", proj, projects.ensuredPaths)
	}
	if w.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 when EnsureProjectShare fails, got %d %s", w.Code, w.Body.String())
	}
}

func jsonString(t *testing.T, v string) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestIssueTicketLocksProjectOperationAroundEnsureProjectShare(t *testing.T) {
	proj := filepath.Join(t.TempDir(), "gamma")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}

	var opMu sync.Mutex
	var lockCount, unlockCount int
	var countMu sync.Mutex
	entered := make(chan struct{})
	release := make(chan struct{})

	rt := &mockRuntime{
		profile: t.TempDir(),
		origin:  "http://localhost:17777",
		ready:   true,
		running: true,
		lockProjectOpFn: func(context.Context) bool {
			if !opMu.TryLock() {
				return false
			}
			countMu.Lock()
			lockCount++
			countMu.Unlock()
			return true
		},
		opUnlockFn: func() {
			countMu.Lock()
			unlockCount++
			countMu.Unlock()
			opMu.Unlock()
		},
	}

	var inShare int32
	projects := &mockProjects{
		authorized: []string{proj},
		ensureShareFn: func(string) error {
			countMu.Lock()
			inShare++
			overlap := inShare > 1
			first := lockCount == 1
			countMu.Unlock()
			if overlap {
				t.Error("concurrent EnsureProjectShare overlap detected")
			}
			if first {
				close(entered)
				<-release
			}
			countMu.Lock()
			inShare--
			countMu.Unlock()
			return fmt.Errorf("mount failed after lock test")
		},
	}

	svc := New(Deps{
		Runtime:         rt,
		Projects:        projects,
		Guest:           &mockGuest{workspace: proj},
		WorkbenchOrigin: "http://localhost:17777",
	})
	defer svc.Close()

	apiRouter := newTestAPIRouter(svc)
	done1 := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		apiRouter.ServeHTTP(w, req)
		done1 <- w
	}()

	<-entered
	// Second concurrent ticket request while first holds project op lock gets 409 immediately.
	req2 := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req2.Header.Set("Content-Type", "application/json")
	w2 := httptest.NewRecorder()
	apiRouter.ServeHTTP(w2, req2)
	if w2.Code != http.StatusConflict {
		t.Fatalf("expected 409 while EnsureProjectShare holds project lock, got %d %s", w2.Code, w2.Body.String())
	}
	var conflictBody map[string]string
	if err := json.Unmarshal(w2.Body.Bytes(), &conflictBody); err != nil {
		t.Fatalf("expected JSON 409 payload, got %q: %v", w2.Body.String(), err)
	}
	if conflictBody["code"] != "job_busy" || conflictBody["error"] != core.ErrJobBusy.Error() {
		t.Fatalf("expected code=job_busy error=%q, got %+v", core.ErrJobBusy.Error(), conflictBody)
	}

	close(release)
	w1 := <-done1
	if w1.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from first request, got %d %s", w1.Code, w1.Body.String())
	}
	countMu.Lock()
	defer countMu.Unlock()
	if lockCount != 1 || unlockCount != 1 {
		t.Fatalf("expected balanced lock/unlock (1/1), got %d/%d", lockCount, unlockCount)
	}
}

type fakeIDEAccounts struct {
	core.AccountManager
	resolveFn func(id string) (string, error)
}

func (a *fakeIDEAccounts) ResolveActiveGuestAccount(id string) (string, error) {
	return a.resolveFn(id)
}

func TestSwitchAccountResolvesAdoptedProfileAndRejectsIneligible(t *testing.T) {
	const (
		adoptedID      = "111111111111111111111111"
		adoptedProfile = "222222222222222222222222"
		bannedID       = "333333333333333333333333"
		missingID      = "444444444444444444444444"
	)

	var lastScript string
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			lastScript = script
			return nil, nil
		},
	}
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthSrv.Close()

	accounts := &fakeIDEAccounts{
		resolveFn: func(id string) (string, error) {
			switch id {
			case adoptedID, adoptedProfile:
				return adoptedProfile, nil
			case bannedID:
				return "", fmt.Errorf("该账号已标记封禁，无法使用或切换")
			default:
				return "", core.ErrClaudeAccountNotFound
			}
		},
	}

	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:           guest,
		Accounts:        accounts,
		WorkbenchOrigin: "http://localhost:17777",
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", healthSrv.Listener.Addr().String())
		},
	})
	defer svc.Close()

	// 1. Adopted account requested by ID resolves to canonical ProfileID in guest script & state.
	if err := svc.SwitchAccount(context.Background(), adoptedID); err != nil {
		t.Fatalf("expected adopted account switch to succeed, got %v", err)
	}
	if !strings.Contains(lastScript, adoptedProfile) {
		t.Fatalf("expected guest script to target canonical ProfileID %q, got:\n%s", adoptedProfile, lastScript)
	}
	if svc.state.ActiveAccountID != adoptedProfile {
		t.Fatalf("expected ActiveAccountID=%q, got %q", adoptedProfile, svc.state.ActiveAccountID)
	}

	// 2. Banned account returns 409 Conflict.
	if err := svc.SwitchAccount(context.Background(), bannedID); err == nil {
		t.Fatal("expected banned account switch to fail")
	} else {
		var he core.HTTPStatusError
		if !errors.As(err, &he) || he.HTTPStatus() != http.StatusConflict {
			t.Fatalf("expected 409 Conflict for banned account, got %v", err)
		}
	}

	// 3. Unknown account returns 404 NotFound.
	if err := svc.SwitchAccount(context.Background(), missingID); err == nil {
		t.Fatal("expected unknown account switch to fail")
	} else {
		var he core.HTTPStatusError
		if !errors.As(err, &he) || he.HTTPStatus() != http.StatusNotFound {
			t.Fatalf("expected 404 NotFound for unknown account, got %v", err)
		}
	}
}

type fakeIDEProviders struct {
	mu              sync.Mutex
	info            core.ActiveProviderInfo
	ensureCount     int
	deactivateCount int
}

func (p *fakeIDEProviders) ActiveProvider() core.ActiveProviderInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.info
}

func (p *fakeIDEProviders) EnsureActiveBridge(context.Context) error {
	p.mu.Lock()
	p.ensureCount++
	p.mu.Unlock()
	return nil
}

func (p *fakeIDEProviders) DeactivateForAccountSwitch(context.Context) error {
	p.mu.Lock()
	p.deactivateCount++
	p.info = core.ActiveProviderInfo{}
	p.mu.Unlock()
	return nil
}

func TestIDEStatusIncludesActiveProviderAndSwitchAccountDeactivatesProvider(t *testing.T) {
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthSrv.Close()

	guest := &mockGuest{
		quickFn: func(_ context.Context, _ string) ([]byte, error) {
			return nil, nil
		},
	}
	// Simulate an official account with mismatched exit node that would block subscription mode.
	accounts := &fakeIDEAccounts{
		resolveFn: func(id string) (string, error) {
			if id == "default" {
				return "default", nil
			}
			return "", errors.New("exit node mismatch")
		},
	}
	providers := &fakeIDEProviders{
		info: core.ActiveProviderInfo{
			Active:         true,
			ID:             "magpie-a1b2c3d4",
			Name:           "Magpie 本机路由",
			Model:          "claude-sonnet-4-5",
			GuestConfigDir: ".local/share/workbench/claude-providers/magpie-a1b2c3d4/config",
			BridgeBaseURL:  "http://127.0.0.1:18970",
			BridgeRunning:  true,
		},
	}

	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:           guest,
		Accounts:        accounts,
		Providers:       providers,
		WorkbenchOrigin: "http://localhost:17777",
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", healthSrv.Listener.Addr().String())
		},
	})
	defer svc.Close()

	// 1. Status exposes active custom provider metadata.
	st := svc.Status(context.Background())
	if st.ActiveMode != "provider" || st.ActiveProviderID != "magpie-a1b2c3d4" || st.ActiveProviderName != "Magpie 本机路由" || st.ActiveProviderModel != "claude-sonnet-4-5" {
		t.Fatalf("unexpected provider IDE status: %+v", st)
	}

	// 2. ensureGuestIDERunning restores bridge and does not fail on official account exit bindings.
	svc.mu.Lock()
	svc.state.ActiveAccountID = "111111111111111111111111"
	svc.mu.Unlock()
	if err := svc.ensureGuestIDERunning(context.Background()); err != nil {
		t.Fatalf("expected ensureGuestIDERunning to succeed in custom provider mode, got %v", err)
	}
	providers.mu.Lock()
	ensured := providers.ensureCount
	providers.mu.Unlock()
	if ensured != 1 {
		t.Fatalf("expected EnsureActiveBridge called once, got %d", ensured)
	}

	// 3. StopIfAccountMismatched must NOT stop ws-ide when custom provider is active.
	if stopped := svc.StopIfAccountMismatched(context.Background()); stopped {
		t.Fatal("did not expect StopIfAccountMismatched to stop ws-ide in custom provider mode")
	}

	// 4. Switching back to an official subscription account automatically deactivates custom provider.
	if err := svc.SwitchAccount(context.Background(), "default"); err != nil {
		t.Fatalf("expected switch back to default official account to succeed, got %v", err)
	}
	providers.mu.Lock()
	deactivated := providers.deactivateCount
	providers.mu.Unlock()
	if deactivated != 1 {
		t.Fatalf("expected DeactivateForAccountSwitch called once, got %d", deactivated)
	}
	stAfter := svc.Status(context.Background())
	if stAfter.ActiveMode != "subscription" || stAfter.ActiveProviderID != "" {
		t.Fatalf("expected subscription mode after switching official account, got %+v", stAfter)
	}
}

func TestPureChromeCSSPreservesSplitDiffAndMultiTabLayout(t *testing.T) {
	for _, forbidden := range []string{
		".editor-group-container,\n",
		"width: 100% !important",
		"left: 0 !important",
		".tabs-and-actions-container",
	} {
		if strings.Contains(pureChromeCSS, forbidden) {
			t.Fatalf("pureChromeCSS must not contain %q:\n%s", forbidden, pureChromeCSS)
		}
	}
	for _, want := range []string{
		`.monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.titlebar)`,
		`.monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.panel)`,
		`.monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(.part.editor)`,
		`top: 0 !important;`,
		`height: 100% !important;`,
		`.editor-group-container:not(.empty) > .editor-container`,
		`html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor:not(:has(.split-view-view:not(:only-child))) .split-view-view:only-child .editor-group-container > .title`,
		`.monaco-split-view2.horizontal > .monaco-scrollable-element > .split-view-container > .split-view-view:first-child:not(:has(.monaco-split-view2)) .editor-group-container > .title`,
	} {
		if !strings.Contains(pureChromeCSS, want) {
			t.Fatalf("pureChromeCSS missing expected pure-mode layout rule %q:\n%s", want, pureChromeCSS)
		}
	}
	js := buildChromeJS(ModePure, "http://localhost:17777")
	for _, want := range []string{
		"ladybox:layoutMode",
		"/__ladybox/mode",
		"ladybox:ready",
		"ladybox:shortcut",
		"newConversation",
		"toggleSidebar",
		"toggleTerminal",
		"toggleIdeMode",
		"settings",
		"openProject",
		"newTerminal",
		"fireResize()",
	} {
		if !strings.Contains(js, want) {
			t.Fatalf("chrome.js missing expected hook %q:\n%s", want, js)
		}
	}
}

func TestHandleTicketAndAppearanceSyncGuestTheme(t *testing.T) {
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthSrv.Close()

	var themeScripts []string
	var rpcMethods []string
	var mu sync.Mutex
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			mu.Lock()
			defer mu.Unlock()
			if strings.Contains(script, "window.autoDetectColorScheme") {
				themeScripts = append(themeScripts, script)
			}
			if strings.Contains(script, "ws-ide-rpc") {
				rpcMethods = append(rpcMethods, script)
				return []byte(`{"ok":true,"result":{"ok":true}}`), nil
			}
			return nil, nil
		},
	}

	profile := t.TempDir()
	_ = os.WriteFile(filepath.Join(profile, "appearance.json"), []byte(`{"mode":"dark","darkTheme":{"surface":"#262624","accent":"#d97757","colors":{"chrome":"#1e1d1b","line":"#34322f"}}}`), 0o600)
	proj := filepath.Join(t.TempDir(), "theme-repo")
	_ = os.MkdirAll(proj, 0o755)
	healthURL, _ := url.Parse(healthSrv.URL)

	svc := New(Deps{
		Runtime:      &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
		Projects:     &mockProjects{authorized: []string{proj}},
		Guest:        guest,
		IDEOrigin:    "http://localhost:18443",
		IDEPort:      18443,
		GuestBaseURL: healthSrv.URL,
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", healthURL.Host)
		},
	})
	defer svc.Close()
	apiRouter := newTestAPIRouter(svc)

	// First ticket syncs appearance.json dark theme into guest settings.json.
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req.Header.Set("Content-Type", "application/json")
	apiRouter.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("ticket failed: %d %s", w.Code, w.Body.String())
	}
	mu.Lock()
	firstCount := len(themeScripts)
	mu.Unlock()
	if firstCount != 1 {
		t.Fatalf("expected 1 guest theme sync on first ticket, got %d", firstCount)
	}

	// Second ticket with unchanged theme reuses cache without re-running guest script.
	w2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req2.Header.Set("Content-Type", "application/json")
	apiRouter.ServeHTTP(w2, req2)
	mu.Lock()
	secondCount := len(themeScripts)
	mu.Unlock()
	if secondCount != 1 {
		t.Fatalf("expected cached theme sync skipped on second ticket, got %d", secondCount)
	}

	// Explicit appearance save switches to light and immediately triggers settings write + live syncTheme RPC.
	svc.SyncAppearanceTheme(context.Background(), "light", "Default Light Modern", map[string]string{"surface": "#faf9f5", "accent": "#c6613f"})
	mu.Lock()
	afterSaveCount := len(themeScripts)
	afterRPC := len(rpcMethods)
	mu.Unlock()
	if afterSaveCount != 2 || afterRPC == 0 {
		t.Fatalf("expected SyncAppearanceTheme to write guest settings and push syncTheme RPC, writes=%d rpcs=%d", afterSaveCount, afterRPC)
	}
}

func TestHandleTicketPreTrustsAuthorizedProjectInActiveClaudeJSON(t *testing.T) {
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthSrv.Close()

	var trustScripts []string
	var mu sync.Mutex
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			if strings.Contains(script, "hasTrustDialogAccepted") {
				mu.Lock()
				trustScripts = append(trustScripts, script)
				mu.Unlock()
			}
			return nil, nil
		},
	}

	proj := filepath.Join(t.TempDir(), "hotplug-repo")
	_ = os.MkdirAll(proj, 0o755)
	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:           guest,
		Projects:        &mockProjects{authorized: []string{proj}},
		IDEPort:         17788,
		IDEOrigin:       "http://localhost:17788",
		WorkbenchOrigin: "http://localhost:17777",
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", healthSrv.Listener.Addr().String())
		},
	})
	defer svc.Close()
	router := newTestAPIRouter(svc)

	// First ticket issues trust sync once; second ticket for same project hits cache.
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("ticket %d failed: %d %s", i, w.Code, w.Body.String())
		}
	}
	mu.Lock()
	count := len(trustScripts)
	mu.Unlock()
	if count != 1 {
		t.Fatalf("expected 1 cached pre-trust guest call, got %d", count)
	}

	// ResetRuntimeCache invalidates trust cache so next ticket re-syncs.
	svc.ResetRuntimeCache()
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("ticket after reset failed: %d %s", w.Code, w.Body.String())
	}
	mu.Lock()
	count = len(trustScripts)
	mu.Unlock()
	if count != 2 {
		t.Fatalf("expected trust call re-run after ResetRuntimeCache, got %d", count)
	}
}

func TestRestoreAccountEnvEnforcesDefaultExitBindingAndHandleProjectsChanged(t *testing.T) {
	var stoppedWSIDE bool
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			if strings.Contains(script, "systemctl stop ws-ide") {
				stoppedWSIDE = true
			}
			return nil, nil
		},
	}
	accounts := &fakeIDEAccounts{
		resolveFn: func(id string) (string, error) {
			return "", fmt.Errorf("account %s bound to another exit node", id)
		},
	}
	projA := filepath.Join(t.TempDir(), "proj-a")
	projB := filepath.Join(t.TempDir(), "proj-b")
	_ = os.MkdirAll(projA, 0o755)
	_ = os.MkdirAll(projB, 0o755)
	projects := &mockProjects{authorized: []string{projA, projB}}
	events := &mockEvents{}

	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: false},
		Guest:           guest,
		Projects:        projects,
		Accounts:        accounts,
		Events:          events,
		WorkbenchOrigin: "http://localhost:17777",
	})
	defer svc.Close()

	// 1. RestoreAccountEnv must NOT bypass default's exit binding when falling back to default.
	svc.mu.Lock()
	svc.state.ActiveAccountID = "111111111111111111111111"
	svc.mu.Unlock()
	err := svc.RestoreAccountEnv(context.Background())
	if err == nil {
		t.Fatal("expected RestoreAccountEnv to fail when default fallback also violates exit binding")
	}
	var httpErr core.HTTPStatusError
	if !errors.As(err, &httpErr) || httpErr.HTTPStatus() != http.StatusConflict {
		t.Fatalf("expected 409 Conflict error, got %v", err)
	}
	if !stoppedWSIDE {
		t.Fatal("expected ws-ide stopped when RestoreAccountEnv rejects mismatched default binding")
	}

	// 2. HandleProjectsChanged clears removed ActiveProject, updates state, and broadcasts ide.sessions & ide.status.
	svc.setActiveProject(projA)
	projects.authorized = []string{projB}
	svc.HandleProjectsChanged([]string{projA})
	if st := svc.Status(context.Background()); st.ActiveProject != projB {
		t.Fatalf("expected ActiveProject switched to remaining %q, got %q", projB, st.ActiveProject)
	}
	if events.count("ide.sessions") == 0 || events.count("ide.status") == 0 {
		t.Fatalf("expected ide.sessions and ide.status broadcast, got sessions=%d status=%d", events.count("ide.sessions"), events.count("ide.status"))
	}

	// Removing last project clears ActiveProject to "".
	projects.authorized = nil
	svc.HandleProjectsChanged([]string{projB})
	if st := svc.Status(context.Background()); st.ActiveProject != "" {
		t.Fatalf("expected empty ActiveProject after removing last project, got %q", st.ActiveProject)
	}
}

type mockRPCGuest struct {
	mockGuest
	rpcFn       func(ctx context.Context, method string, params any, out any) error
	sshFallback int
}

func (g *mockRPCGuest) CallGuestRPC(ctx context.Context, method string, params any, out any) error {
	return g.rpcFn(ctx, method, params, out)
}

func (g *mockRPCGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	if strings.Contains(cmd, "ws-ide-rpc") {
		g.sshFallback++
	}
	return g.mockGuest.GuestQuick(ctx, cmd)
}

func TestSendCompanionRPCReturnsFolderSocketNotReadyWithoutSSHFallback(t *testing.T) {
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthSrv.Close()

	proj := filepath.Join(t.TempDir(), "cold-proj")
	_ = os.MkdirAll(proj, 0o755)
	guest := &mockRPCGuest{
		rpcFn: func(_ context.Context, method string, _ any, out any) error {
			if method == "ide.rpc" {
				return json.Unmarshal([]byte(`{"ok":false,"error":"folder_socket_not_ready"}`), out)
			}
			return errors.New("unexpected method")
		},
	}
	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:           guest,
		Projects:        &mockProjects{authorized: []string{proj}},
		WorkbenchOrigin: "http://localhost:17777",
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", healthSrv.Listener.Addr().String())
		},
	})
	defer svc.Close()

	router := newTestAPIRouter(svc)
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/command", strings.NewReader(`{"project":`+jsonString(t, proj)+`,"method":"newSession"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"code":"folder_socket_not_ready"`) {
		t.Fatalf("expected folder_socket_not_ready error code, got %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), `"error":"folder_socket_not_ready"`) {
		t.Fatalf("expected localized Chinese message for folder_socket_not_ready, got %s", w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "正在连接") {
		t.Fatalf("expected friendly Chinese retry message, got %s", w.Body.String())
	}
	if guest.sshFallback != 0 {
		t.Fatalf("expected zero SSH fallback calls when guestd returned business JSON error, got %d", guest.sshFallback)
	}
}

func TestPublishSessionsReportsLiveStatusAndTriggerWake(t *testing.T) {
	proj := filepath.Join(t.TempDir(), "live-proj")
	_ = os.MkdirAll(proj, 0o755)
	scannerReply, _ := json.Marshal(rawGuestSessionsReply{
		ConfigDir: "/home/devuser/.claude",
		Sessions: []rawGuestSessionEntry{
			{
				ID:        "sess-live",
				Title:     "正在运行中的对话",
				Workspace: "/workspace/live-proj",
				UpdatedAt: 1700000100,
				Running:   true,
				Active:    true,
			},
		},
	})
	events := &mockEvents{}
	svc := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{proj}},
		Events:   events,
		Guest: &mockGuest{
			workspace: proj,
			quickFn: func(context.Context, string) ([]byte, error) {
				return scannerReply, nil
			},
		},
	})
	defer svc.Close()

	changed, hasLive := svc.publishSessions(context.Background(), false)
	if !changed || !hasLive {
		t.Fatalf("expected changed=true hasLive=true on first live scan, got changed=%v hasLive=%v", changed, hasLive)
	}
	changed2, hasLive2 := svc.publishSessions(context.Background(), false)
	if changed2 || !hasLive2 {
		t.Fatalf("expected changed=false hasLive=true on unchanged live scan, got changed=%v hasLive=%v", changed2, hasLive2)
	}

	// triggerSessionPoll should be non-blocking even if called repeatedly.
	svc.triggerSessionPoll()
	svc.triggerSessionPoll()
	select {
	case <-svc.pollWake:
	default:
		t.Fatal("expected pollWake signal after triggerSessionPoll")
	}
}

func TestIDEProxyInjectsCodeServerAuthCookieRotatesAndSetsCORP(t *testing.T) {
	key1 := strings.Repeat("a", 64)
	key2 := strings.Repeat("b", 64)
	var keyMu sync.Mutex
	activeKey := key1
	var seenCookies []string

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"alive"}`))
			return
		}
		keyMu.Lock()
		want := activeKey
		seenCookies = append(seenCookies, r.Header.Get("Cookie"))
		keyMu.Unlock()

		ck, err := r.Cookie(codeServerSessionCookieName)
		if err != nil || ck.Value != want {
			if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			http.Redirect(w, r, "./login?to=%2F", http.StatusFound)
			return
		}
		if r.URL.Path == "/ws" {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			mt, msg, err := conn.ReadMessage()
			if err == nil {
				_ = conn.WriteMessage(mt, msg)
			}
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!doctype html><html><head></head><body>ok</body></html>"))
	}))
	defer upstream.Close()
	upstreamURL, _ := url.Parse(upstream.URL)

	proj := filepath.Join(t.TempDir(), "proj")
	_ = os.MkdirAll(proj, 0o755)
	svc := New(Deps{
		Runtime:         &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects:        &mockProjects{authorized: []string{proj}},
		WorkbenchOrigin: "http://localhost:17777",
		GuestBaseURL:    upstream.URL,
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", upstreamURL.Host)
		},
		Guest: &mockGuest{
			workspace: proj,
			quickFn: func(_ context.Context, script string) ([]byte, error) {
				if strings.Contains(script, "/run/workbench-ide/auth.key") {
					keyMu.Lock()
					defer keyMu.Unlock()
					return []byte(activeKey + "\n"), nil
				}
				return nil, nil
			},
		},
	})
	defer svc.Close()

	ideOrigin, idePort := listenLocalhost(t, svc.ProxyHandler())
	svc.SetIDEOrigin(idePort, ideOrigin)
	apiRouter := newTestAPIRouter(svc)

	// Issue and redeem ticket.
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/ticket", strings.NewReader(`{"project":`+jsonString(t, proj)+`}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	apiRouter.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("issue ticket failed: %d %s", w.Code, w.Body.String())
	}
	var ticketResp IDETicketResponse
	_ = json.Unmarshal(w.Body.Bytes(), &ticketResp)

	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	// Error responses carry CORP: same-origin.
	errResp, err := noRedirect.Get(ideOrigin + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = errResp.Body.Close()
	if errResp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("error response missing CORP: %q", errResp.Header.Get("Cross-Origin-Resource-Policy"))
	}

	// Ticket redemption carries CORP: same-origin and Referrer-Policy: no-referrer.
	redeemResp, err := noRedirect.Get(ticketResp.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = redeemResp.Body.Close()
	if redeemResp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("ticket redirect missing CORP: %q", redeemResp.Header.Get("Cross-Origin-Resource-Policy"))
	}
	if redeemResp.Header.Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("ticket redirect missing Referrer-Policy: no-referrer, got %q", redeemResp.Header.Get("Referrer-Policy"))
	}
	ideCookie := redeemResp.Cookies()[0]

	// /__ladybox/mode carries CORP: same-origin.
	modeReq, _ := http.NewRequest(http.MethodGet, ideOrigin+modeAPIPath, nil)
	modeReq.AddCookie(ideCookie)
	modeResp, err := noRedirect.Do(modeReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = modeResp.Body.Close()
	if modeResp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("/__ladybox/mode missing CORP: %q", modeResp.Header.Get("Cross-Origin-Resource-Policy"))
	}

	// Proxied root request injects code-server-session=key1, strips workbench cookies, and sets CORP.
	rootReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/", nil)
	rootReq.AddCookie(ideCookie)
	rootReq.AddCookie(&http.Cookie{Name: "cage_session_17777", Value: "NEVER_LEAK"})
	rootResp, err := noRedirect.Do(rootReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = rootResp.Body.Close()
	if rootResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with guest auth cookie, got %d", rootResp.StatusCode)
	}
	if rootResp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("proxied response missing CORP: %q", rootResp.Header.Get("Cross-Origin-Resource-Policy"))
	}

	// Rotate guest auth.key -> next HTTP request auto-refreshes and succeeds without leaking login redirect.
	keyMu.Lock()
	activeKey = key2
	keyMu.Unlock()

	rotReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/", nil)
	rotReq.AddCookie(ideCookie)
	rotResp, err := noRedirect.Do(rotReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = rotResp.Body.Close()
	if rotResp.StatusCode != http.StatusOK {
		t.Fatalf("expected seamless 200 after guest auth.key rotation, got %d", rotResp.StatusCode)
	}

	// WebSocket upgrade also succeeds with injected code-server-session=key2.
	wsConn, wsResp, wsErr := websocket.DefaultDialer.Dial("ws://"+strings.TrimPrefix(ideOrigin, "http://")+"/ws", http.Header{
		"Origin": {ideOrigin},
		"Cookie": {ideCookie.String()},
	})
	if wsErr != nil {
		t.Fatalf("authenticated WS upgrade failed: %v (resp=%v)", wsErr, wsResp)
	}
	defer wsConn.Close()
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte("ping"))
	_, echoed, err := wsConn.ReadMessage()
	if err != nil || string(echoed) != "ping" {
		t.Fatalf("unexpected WS echo: %q err=%v", string(echoed), err)
	}

	keyMu.Lock()
	defer keyMu.Unlock()
	for _, hdr := range seenCookies {
		if strings.Contains(hdr, "NEVER_LEAK") || strings.Contains(hdr, "cage_ide_session") {
			t.Fatalf("browser cookie leaked to guest code-server: %q", hdr)
		}
	}
}

func TestIDEAccountEnvInstalledWith0640RootGroup(t *testing.T) {
	acctID := strings.Repeat("a", 24)
	var scripts []string
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			if strings.Contains(script, "/etc/workbench/ide-account.env") {
				scripts = append(scripts, script)
			}
			return nil, nil
		},
	}
	svc := New(Deps{
		Runtime: &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:   guest,
	})
	defer svc.Close()

	if err := svc.SwitchAccount(context.Background(), acctID); err != nil {
		t.Fatalf("SwitchAccount failed: %v", err)
	}
	if err := svc.RestoreAccountEnv(context.Background()); err != nil {
		t.Fatalf("RestoreAccountEnv failed: %v", err)
	}
	if len(scripts) < 2 {
		t.Fatalf("expected 2 control scripts, got %d", len(scripts))
	}
	for idx, sc := range scripts {
		if strings.Contains(sc, "install -m 644") {
			t.Fatalf("script[%d] still installs ide-account.env world-readable 0644: %s", idx, sc)
		}
		for _, want := range []string{
			`sudo mktemp /etc/workbench/.ide-account.env.XXXXXX`,
			`sudo chown "root:$(id -g)" "$stage"`,
			`sudo chmod 0640 "$stage"`,
			`sudo mv -f -- "$stage" /etc/workbench/ide-account.env`,
		} {
			if !strings.Contains(sc, want) {
				t.Fatalf("script[%d] missing atomic 0640 root:devuser install step %q: %s", idx, want, sc)
			}
		}
	}
}

func TestGuestAuthCookieCoalescesConcurrentReadsAndClearsBeforeRestart(t *testing.T) {
	key1 := strings.Repeat("1", 64)
	key2 := strings.Repeat("2", 64)

	var activeKey atomic.Value
	activeKey.Store(key1)
	var authReadCalls atomic.Int32
	gate := make(chan struct{})
	firstEntered := make(chan struct{}, 1)

	var svc *Service
	var observedCookieOnSwitch string
	var observedCookieOnRestore string

	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			if strings.Contains(script, "/run/workbench-ide/auth.key") {
				authReadCalls.Add(1)
				select {
				case firstEntered <- struct{}{}:
				default:
				}
				<-gate
				return []byte(activeKey.Load().(string) + "\n"), nil
			}
			if strings.Contains(script, "ws-ide") {
				svc.mu.Lock()
				cur := svc.guestAuthCookie
				svc.mu.Unlock()
				if strings.Contains(script, "IDE_RESTARTED=1") {
					observedCookieOnRestore = cur
				} else {
					observedCookieOnSwitch = cur
				}
				return nil, nil
			}
			return nil, nil
		},
	}

	svc = New(Deps{
		Runtime: &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Guest:   guest,
	})
	defer svc.Close()

	// 1. Coalesce 16 concurrent cold ensureGuestAuthCookie calls into a single GuestQuick.
	const workers = 16
	results := make([]string, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			results[idx] = svc.ensureGuestAuthCookie(context.Background())
		}(i)
	}
	<-firstEntered
	time.Sleep(25 * time.Millisecond)
	close(gate)
	wg.Wait()

	if got := authReadCalls.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced GuestQuick on cold ensure, got %d", got)
	}
	for i, r := range results {
		if r != key1 {
			t.Fatalf("worker %d got %q, want %q", i, r, key1)
		}
	}

	// 2. Coalesce 16 concurrent refreshGuestAuthCookie calls after key rotation into a single GuestQuick.
	activeKey.Store(key2)
	gate = make(chan struct{})
	select {
	case <-firstEntered:
	default:
	}
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			results[idx] = svc.refreshGuestAuthCookie(context.Background(), key1)
		}(i)
	}
	<-firstEntered
	time.Sleep(25 * time.Millisecond)
	close(gate)
	wg.Wait()

	if got := authReadCalls.Load(); got != 2 {
		t.Fatalf("expected total 2 coalesced GuestQuick calls after rotation, got %d", got)
	}
	for i, r := range results {
		if r != key2 {
			t.Fatalf("refresh worker %d got %q, want %q", i, r, key2)
		}
	}

	// 3. SwitchAccount & RestoreAccountEnv must clear guestAuthCookie BEFORE executing ws-ide restart.
	observedCookieOnSwitch = "SENTINEL"
	observedCookieOnRestore = "SENTINEL"
	acctID := strings.Repeat("b", 24)
	if err := svc.SwitchAccount(context.Background(), acctID); err != nil {
		t.Fatalf("SwitchAccount failed: %v", err)
	}
	if observedCookieOnSwitch != "" {
		t.Fatalf("expected guestAuthCookie cleared BEFORE ws-ide restart on SwitchAccount, saw %q", observedCookieOnSwitch)
	}
	svc.mu.Lock()
	svc.guestAuthCookie = key2
	svc.mu.Unlock()
	if err := svc.RestoreAccountEnv(context.Background()); err != nil {
		t.Fatalf("RestoreAccountEnv failed: %v", err)
	}
	if observedCookieOnRestore != "" {
		t.Fatalf("expected guestAuthCookie cleared BEFORE ws-ide restart on RestoreAccountEnv, saw %q", observedCookieOnRestore)
	}
}

func TestRewriteChromeJSParentOriginCompressedAndUncompressed(t *testing.T) {
	rawJS := buildChromeJS(ModeIDE, "http://localhost:17780")
	wantOrigin := "http://localhost:19999"

	makeCompressed := func(encoding string) *http.Response {
		var buf bytes.Buffer
		switch encoding {
		case "gzip":
			gw := gzip.NewWriter(&buf)
			_, _ = gw.Write([]byte(rawJS))
			_ = gw.Close()
		case "deflate":
			zw := zlib.NewWriter(&buf)
			_, _ = zw.Write([]byte(rawJS))
			_ = zw.Close()
		default:
			buf.WriteString(rawJS)
		}
		hdr := make(http.Header)
		if encoding != "" {
			hdr.Set("Content-Encoding", encoding)
		}
		hdr.Set("Content-Length", fmt.Sprintf("%d", buf.Len()))
		return &http.Response{
			StatusCode:    http.StatusOK,
			Header:        hdr,
			ContentLength: int64(buf.Len()),
			Body:          io.NopCloser(bytes.NewReader(buf.Bytes())),
		}
	}

	for _, enc := range []string{"", "gzip", "deflate"} {
		t.Run("encoding_"+enc, func(t *testing.T) {
			resp := makeCompressed(enc)
			if err := rewriteChromeJSParentOriginResponse(resp, wantOrigin); err != nil {
				t.Fatalf("rewriteChromeJSParentOriginResponse(%q): %v", enc, err)
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(body), `var parentOrigin="http://localhost:19999";`) {
				t.Fatalf("missing rewritten parentOrigin for %q: %s", enc, string(body))
			}
			if strings.Contains(string(body), "http://localhost:17780") {
				t.Fatalf("upstream parentOrigin remained for %q", enc)
			}
			if !strings.Contains(string(body), `var mode="ide";`) {
				t.Fatalf("mode declaration disturbed for %q", enc)
			}
			if resp.Header.Get("Content-Encoding") != "" {
				t.Fatalf("Content-Encoding should be cleared after rewrite, got %q", resp.Header.Get("Content-Encoding"))
			}
			if resp.ContentLength != int64(len(body)) || resp.Header.Get("Content-Length") != fmt.Sprintf("%d", len(body)) {
				t.Fatalf("Content-Length mismatch: struct=%d header=%q body=%d", resp.ContentLength, resp.Header.Get("Content-Length"), len(body))
			}
		})
	}
}

func TestFetchGuestAuthCookieCoalescedRetriesStaleAndRecoversFromPanic(t *testing.T) {
	key1 := strings.Repeat("a", 64)
	key2 := strings.Repeat("b", 64)

	t.Run("waiter_rejects_known_stale_token_from_concurrent_flight", func(t *testing.T) {
		var calls atomic.Int32
		firstEntered := make(chan struct{}, 1)
		releaseFirst := make(chan struct{})

		svc := New(Deps{
			Runtime: &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
			Guest: &mockGuest{
				quickFn: func(_ context.Context, script string) ([]byte, error) {
					if !strings.Contains(script, "/run/workbench-ide/auth.key") {
						return nil, nil
					}
					n := calls.Add(1)
					if n == 1 {
						firstEntered <- struct{}{}
						<-releaseFirst
						return []byte(key1 + "\n"), nil
					}
					return []byte(key2 + "\n"), nil
				},
			},
		})
		defer svc.Close()

		resA := make(chan string, 1)
		go func() {
			resA <- svc.ensureGuestAuthCookie(context.Background())
		}()
		<-firstEntered

		resB := make(chan string, 1)
		go func() {
			resB <- svc.refreshGuestAuthCookie(context.Background(), key1)
		}()
		time.Sleep(25 * time.Millisecond)
		close(releaseFirst)

		if gotA := <-resA; gotA != key1 {
			t.Fatalf("cold reader got %q, want %q", gotA, key1)
		}
		if gotB := <-resB; gotB != key2 {
			t.Fatalf("refresh waiter accepted stale token %q, want fresh %q", gotB, key2)
		}
		if gotCalls := calls.Load(); gotCalls != 2 {
			t.Fatalf("expected 2 guest reads (1 stale cold + 1 fresh refresh), got %d", gotCalls)
		}
	})

	t.Run("panic_in_leader_cleans_map_and_unblocks_waiters", func(t *testing.T) {
		var calls atomic.Int32
		firstEntered := make(chan struct{}, 1)
		releasePanic := make(chan struct{})

		svc := New(Deps{
			Runtime: &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
			Guest: &mockGuest{
				quickFn: func(_ context.Context, script string) ([]byte, error) {
					if !strings.Contains(script, "/run/workbench-ide/auth.key") {
						return nil, nil
					}
					if calls.Add(1) == 1 {
						firstEntered <- struct{}{}
						<-releasePanic
						panic("simulated guest read panic")
					}
					return []byte(key2 + "\n"), nil
				},
			},
		})
		defer svc.Close()

		panicked := make(chan bool, 1)
		go func() {
			defer func() {
				panicked <- (recover() != nil)
			}()
			_ = svc.ensureGuestAuthCookie(context.Background())
		}()
		<-firstEntered

		waiterDone := make(chan string, 1)
		go func() {
			waiterDone <- svc.ensureGuestAuthCookie(context.Background())
		}()
		time.Sleep(25 * time.Millisecond)
		close(releasePanic)

		if !<-panicked {
			t.Fatal("expected leader panic to propagate")
		}
		select {
		case got := <-waiterDone:
			if got != "" {
				t.Fatalf("expected empty token from panicked flight, got %q", got)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("waiter deadlocked after leader panicked")
		}

		// Subsequent read must succeed cleanly without stale entry in guestAuthFlights.
		if got := svc.ensureGuestAuthCookie(context.Background()); got != key2 {
			t.Fatalf("subsequent read after panic got %q, want %q", got, key2)
		}
	})
}

func TestBuildChromeJSInterceptsCloseTabAndNewTabOnlyInPureMode(t *testing.T) {
	js := buildChromeJS(ModePure, "http://localhost:17777")
	for _, want := range []string{
		`mode==="pure"`,
		`k==="w"||k==="t"`,
		`"closeTab"`,
		`"newTab"`,
		`stopImmediatePropagation`,
	} {
		if !strings.Contains(js, want) {
			t.Fatalf("chrome.js missing %q:\n%s", want, js)
		}
	}

	nodePath, err := exec.LookPath("node")
	if err != nil {
		return
	}
	harness := `
const vm = require("node:vm");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const js = fs.readFileSync(0, "utf8");

const listeners = {};
const posted = [];
const sandbox = {
  navigator: { platform: "MacIntel" },
  document: {
    readyState: "complete",
    documentElement: { dataset: {}, appendChild() {} },
    head: { appendChild() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({}),
    addEventListener() {},
  },
  Event: function(name) { this.type = name; },
  MutationObserver: function() { this.observe = () => {}; },
  setTimeout: () => 0,
  fetch: () => Promise.resolve({ ok: false }),
  window: null,
};
sandbox.window = {
  name: "ide-frame",
  parent: {
    postMessage(msg, origin) { posted.push(JSON.parse(JSON.stringify({ msg, origin }))); },
  },
  addEventListener(type, fn, capture) {
    listeners[type] = listeners[type] || [];
    listeners[type].push({ fn, capture: !!capture });
  },
  dispatchEvent() {},
};
vm.runInNewContext(js, sandbox);

function fireKey(opts) {
  let prevented = false, stopped = false, stoppedImm = false;
  const ev = {
    key: opts.key,
    metaKey: !!opts.metaKey,
    ctrlKey: !!opts.ctrlKey,
    altKey: !!opts.altKey,
    shiftKey: !!opts.shiftKey,
    repeat: !!opts.repeat,
    isComposing: false,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() { stoppedImm = true; },
  };
  for (const l of listeners.keydown || []) l.fn(ev);
  return { prevented, stopped, stoppedImm };
}

function sendMode(nextMode) {
  for (const l of listeners.message || []) {
    l.fn({ origin: "http://localhost:17777", data: { type: "ladybox:layoutMode", mode: nextMode } });
  }
}

// 1. Pure mode: Cmd+W and Cmd+T are intercepted in capture phase and forwarded to parent.
assert.deepEqual(listeners.keydown.map((l) => l.capture), [true]);
const resW = fireKey({ key: "w", metaKey: true });
assert.deepEqual(resW, { prevented: true, stopped: true, stoppedImm: true });
const resT = fireKey({ key: "t", metaKey: true });
assert.deepEqual(resT, { prevented: true, stopped: true, stoppedImm: true });
assert.deepEqual(posted, [
  { msg: { type: "ladybox:shortcut", action: "closeTab" }, origin: "http://localhost:17777" },
  { msg: { type: "ladybox:shortcut", action: "newTab" }, origin: "http://localhost:17777" },
]);

// 2. Pure mode: Cmd+Shift+W (closeWindow) is NOT intercepted.
posted.length = 0;
const resShiftW = fireKey({ key: "w", metaKey: true, shiftKey: true });
assert.deepEqual(resShiftW, { prevented: false, stopped: false, stoppedImm: false });
assert.equal(posted.length, 0);

// 3. Switch to IDE mode: Cmd+W and Cmd+T pass through to code-server Monaco editor.
sendMode("ide");
const resIdeW = fireKey({ key: "w", metaKey: true });
const resIdeT = fireKey({ key: "t", metaKey: true });
assert.deepEqual(resIdeW, { prevented: false, stopped: false, stoppedImm: false });
assert.deepEqual(resIdeT, { prevented: false, stopped: false, stoppedImm: false });
assert.equal(posted.length, 0);

// 4. Switch back to Pure mode: Cmd+W is intercepted again, and Cmd+J toggles unified terminal drawer in both modes.
sendMode("pure");
const resPureAgain = fireKey({ key: "w", metaKey: true });
assert.deepEqual(resPureAgain, { prevented: true, stopped: true, stoppedImm: true });
const resJ = fireKey({ key: "j", metaKey: true });
assert.deepEqual(resJ, { prevented: true, stopped: true, stoppedImm: true });
assert.deepEqual(posted, [
  { msg: { type: "ladybox:shortcut", action: "closeTab" }, origin: "http://localhost:17777" },
  { msg: { type: "ladybox:shortcut", action: "toggleTerminal" }, origin: "http://localhost:17777" },
]);
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodePath, "-e", harness)
	cmd.Stdin = strings.NewReader(js)
	if out, runErr := cmd.CombinedOutput(); runErr != nil {
		t.Fatalf("chrome.js behavioral test failed: err=%v\nout:\n%s", runErr, string(out))
	}
}

func TestGuestSyncThemePythonCleansStaleManagedColorKeysAndPreservesUserKeys(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	fakeHome := t.TempDir()
	settingsPath := filepath.Join(fakeHome, ".local", "share", "code-server", "User", "settings.json")
	runSync := func(payload map[string]any) map[string]any {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, pyPath, "-I", "-c", guestSyncThemePython)
		cmd.Stdin = bytes.NewReader(raw)
		cmd.Env = []string{"HOME=" + fakeHome, "PATH=/usr/bin:/bin"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("guestSyncThemePython failed: err=%v out=%s", err, string(out))
		}
		data, err := os.ReadFile(settingsPath)
		if err != nil {
			t.Fatal(err)
		}
		var cfg map[string]any
		if err := json.Unmarshal(data, &cfg); err != nil {
			t.Fatal(err)
		}
		return cfg
	}

	// Seed an unmanaged user customization to confirm it is preserved across theme syncs.
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settingsPath, []byte(`{"workbench.colorCustomizations":{"editorCursor.foreground":"#ff00ff"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Apply full dark custom colors.
	cfg1 := runSync(map[string]any{
		"variant":     "dark",
		"color_theme": "Default Dark Modern",
		"colors": map[string]string{
			"surface": "#111111",
			"chrome":  "#222222",
			"border":  "#333333",
			"accent":  "#4455ff",
		},
	})
	cc1, _ := cfg1["workbench.colorCustomizations"].(map[string]any)
	if cc1["sideBar.background"] != "#222222" || cc1["sideBar.border"] != "#333333" || cc1["editor.background"] != "#111111" || cc1["focusBorder"] != "#4455ff" || cc1["editorCursor.foreground"] != "#ff00ff" {
		t.Fatalf("unexpected initial colorCustomizations: %+v", cc1)
	}

	// 2. Switch to light theme with only accent set: old chrome/surface/border managed keys MUST be removed,
	//    while accent updates and user's unmanaged editorCursor.foreground stays intact.
	cfg2 := runSync(map[string]any{
		"variant":     "light",
		"color_theme": "Default Light Modern",
		"colors": map[string]string{
			"accent": "#0066cc",
		},
	})
	cc2, _ := cfg2["workbench.colorCustomizations"].(map[string]any)
	for _, stale := range []string{"sideBar.background", "sideBar.border", "editor.background", "editorGroupHeader.tabsBackground", "tab.border"} {
		if _, exists := cc2[stale]; exists {
			t.Fatalf("stale managed color key %q remained after clearing surface/chrome/border: %+v", stale, cc2)
		}
	}
	if cc2["focusBorder"] != "#0066cc" || cc2["editorCursor.foreground"] != "#ff00ff" {
		t.Fatalf("expected updated accent and preserved user key, got %+v", cc2)
	}

	// 3. Remove unmanaged user key and sync with empty colors: workbench.colorCustomizations itself is cleanly popped.
	if err := os.WriteFile(settingsPath, []byte(`{"workbench.colorCustomizations":{"sideBar.background":"#222222","focusBorder":"#0066cc"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg3 := runSync(map[string]any{
		"variant":     "light",
		"color_theme": "Default Light Modern",
		"colors":      map[string]string{},
	})
	if _, exists := cfg3["workbench.colorCustomizations"]; exists {
		t.Fatalf("expected empty workbench.colorCustomizations removed when all managed keys cleared: %+v", cfg3)
	}
}

func TestRewriteRedirectLocationStrictOriginBoundary(t *testing.T) {
	const (
		up  = "http://localhost:1778"
		ide = "http://localhost:28888"
	)
	cases := []struct {
		name        string
		loc         string
		want        string
		wantRewrite bool
	}{
		{name: "exact_origin_with_path_query_fragment", loc: "http://localhost:1778/login?to=%2F#s", want: "http://localhost:28888/login?to=%2F#s", wantRewrite: true},
		{name: "exact_origin_root", loc: "http://localhost:1778", want: "http://localhost:28888", wantRewrite: true},
		{name: "case_insensitive_scheme_host", loc: "HTTP://LOCALHOST:1778/a", want: "http://localhost:28888/a", wantRewrite: true},
		{name: "port_prefix_collision_rejected", loc: "http://localhost:17780/evil", wantRewrite: false},
		{name: "host_prefix_collision_rejected", loc: "http://localhost:1778.evil.com/path", wantRewrite: false},
		{name: "scheme_mismatch_rejected", loc: "https://localhost:1778/path", wantRewrite: false},
		{name: "userinfo_rejected", loc: "http://user@localhost:1778/path", wantRewrite: false},
		{name: "relative_path_untouched", loc: "/login?to=%2F", wantRewrite: false},
		{name: "scheme_relative_rejected", loc: "//localhost:1778/path", wantRewrite: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := rewriteRedirectLocation(tc.loc, up, ide)
			if ok != tc.wantRewrite {
				t.Fatalf("rewriteRedirectLocation(%q) ok=%v, want %v (got=%q)", tc.loc, ok, tc.wantRewrite, got)
			}
			if ok && got != tc.want {
				t.Fatalf("rewriteRedirectLocation(%q) = %q, want %q", tc.loc, got, tc.want)
			}
		})
	}
}

func TestIDEProxyHandlerStreamsLargeAssetViaBufferPool(t *testing.T) {
	largeJS := bytes.Repeat([]byte("console.log('chunk');\n"), 5000) // ~110 KiB > 32 KiB BufferPool
	guestSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(largeJS)
	}))
	defer guestSrv.Close()

	rt := &mockRuntime{
		profile: t.TempDir(),
		origin:  "http://localhost:17777",
		ready:   true,
	}
	svc := New(Deps{
		Runtime:         rt,
		IDEPort:         28889,
		IDEOrigin:       "http://localhost:28889",
		WorkbenchOrigin: "http://localhost:17777",
		GuestBaseURL:    guestSrv.URL,
		DialGuestIDE: func(ctx context.Context) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", guestSrv.Listener.Addr().String())
		},
	})
	defer svc.Close()

	sessToken := svc.createSession("", nil)
	req := httptest.NewRequest(http.MethodGet, "http://localhost:28889/static/workbench.js", nil)
	req.Host = "localhost:28889"
	req.AddCookie(&http.Cookie{Name: svc.cookieName(), Value: sessToken})
	w := httptest.NewRecorder()
	svc.ProxyHandler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("IDE proxy status = %d, body=%s", w.Code, w.Body.String())
	}
	if !bytes.Equal(w.Body.Bytes(), largeJS) {
		t.Fatalf("IDE proxied large asset mismatch: got %d bytes, want %d bytes", w.Body.Len(), len(largeJS))
	}
}

func TestAppearanceTypographySyncsToGuestSettingsRPCAndChromeJS(t *testing.T) {
	profile := t.TempDir()
	appearanceJSON := `{
		"mode": "dark",
		"dhAccent": "emerald",
		"uiFontSize": 14,
		"codeFontSize": 15,
		"claudeFontSize": 17,
		"darkTheme": {
			"preset": "codex",
			"surface": "#09090b",
			"accent": "#4099ff",
			"fonts": {
				"ui": "Inter",
				"code": "JetBrains Mono",
				"claude": "PingFang SC"
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(profile, "appearance.json"), []byte(appearanceJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var scripts []string
	guest := &mockGuest{
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			mu.Lock()
			scripts = append(scripts, script)
			mu.Unlock()
			if strings.Contains(script, "ws-ide-rpc") {
				return []byte(`{"ok":true,"result":{"ok":true}}`), nil
			}
			return nil, nil
		},
	}

	svc := New(Deps{
		Runtime:         &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
		Guest:           guest,
		IDEPort:         28890,
		IDEOrigin:       "http://localhost:28890",
		WorkbenchOrigin: "http://localhost:17777",
	})
	defer svc.Close()

	// 1. Saved appearance resolves emerald dhAccent and full typography.
	variant, _, colors, ok := svc.resolveSavedAppearanceTheme("")
	if !ok || variant != "dark" || colors["accent"] != "#34d399" {
		t.Fatalf("unexpected resolved theme: ok=%v variant=%q colors=%+v", ok, variant, colors)
	}
	typo := svc.resolveSavedAppearanceTypography("dark")
	if typo.CodeFontSize != 15 || typo.CodeFontFamily != "JetBrains Mono" || typo.ClaudeFontSize != 17 || typo.ClaudeFontFamily != "PingFang SC" {
		t.Fatalf("unexpected resolved typography: %+v", typo)
	}

	// 2. SyncAppearanceTheme pushes both guest settings script and live RPC including typography.
	svc.SyncAppearanceTheme(context.Background(), "dark", "Default Dark Modern", colors)
	mu.Lock()
	captured := append([]string(nil), scripts...)
	mu.Unlock()
	if len(captured) < 2 {
		t.Fatalf("expected guest settings sync + live RPC, got %d calls", len(captured))
	}
	if !strings.Contains(captured[0], "chat.editor.fontSize") || !strings.Contains(captured[0], "terminal.integrated.fontFamily") {
		t.Fatalf("guest settings script missing typography keys")
	}

	// 3. /__ladybox/chrome.js and /__ladybox/mode expose persisted typography & live message listener.
	sessToken := svc.createSession("", nil)
	reqJS := httptest.NewRequest(http.MethodGet, "http://localhost:28890/__ladybox/chrome.js", nil)
	reqJS.Host = "localhost:28890"
	reqJS.AddCookie(&http.Cookie{Name: svc.cookieName(), Value: sessToken})
	wJS := httptest.NewRecorder()
	svc.ProxyHandler().ServeHTTP(wJS, reqJS)
	if wJS.Code != http.StatusOK {
		t.Fatalf("chrome.js status=%d", wJS.Code)
	}
	js := wJS.Body.String()
	for _, want := range []string{`"claudeFontSize":17`, `"codeFontSize":15`, `"PingFang SC"`, `"JetBrains Mono"`, `ladybox:typography`, `ladybox-typography`} {
		if !strings.Contains(js, want) {
			t.Fatalf("chrome.js missing %q", want)
		}
	}

	reqMode := httptest.NewRequest(http.MethodGet, "http://localhost:28890/__ladybox/mode", nil)
	reqMode.Host = "localhost:28890"
	reqMode.AddCookie(&http.Cookie{Name: svc.cookieName(), Value: sessToken})
	wMode := httptest.NewRecorder()
	svc.ProxyHandler().ServeHTTP(wMode, reqMode)
	if wMode.Code != http.StatusOK || !strings.Contains(wMode.Body.String(), `"claudeFontSize":17`) {
		t.Fatalf("/__ladybox/mode missing typography: code=%d body=%s", wMode.Code, wMode.Body.String())
	}
}

func TestResolveSavedIDEAccentToneUIv12AndLegacy(t *testing.T) {
	cases := []struct {
		accent    string
		wantLight string
		wantDark  string
	}{
		// Tone UI v1.2.1 accents (Claude Orange default)
		{"terracotta", "#ba5b3c", "#d27f65"},
		{"cobalt", "#006fca", "#0068c0"},
		{"forest", "#1a7e64", "#17785e"},
		{"indigo", "#5b5bd6", "#5858d2"},
		{"crimson", "#ce2d32", "#c6292e"},
		{"obsidian", "#171615", "#f5f4f2"},
		// Legacy persisted accents
		{"blue", "#0b7fff", "#4099ff"},
		{"emerald", "#10b981", "#34d399"},
		{"violet", "#7c3aed", "#a78bfa"},
		{"amber", "#d97706", "#fbbf24"},
		{"rose", "#e11d48", "#fb7185"},
		{"mono", "#09090b", "#fafafa"},
	}

	for _, tc := range cases {
		for _, lightFallback := range []string{"#ba5b3c", "#1a1a17", "#cc3a1d", "#0b7fff", ""} {
			if got := resolveSavedIDEAccent("codex", tc.accent, "light", lightFallback); got != tc.wantLight {
				t.Fatalf("resolveSavedIDEAccent(codex, %q, light, %q) = %q, want %q", tc.accent, lightFallback, got, tc.wantLight)
			}
		}
		for _, darkFallback := range []string{"#d27f65", "#eeeeec", "#c43519", "#4099ff", ""} {
			if got := resolveSavedIDEAccent("codex", tc.accent, "dark", darkFallback); got != tc.wantDark {
				t.Fatalf("resolveSavedIDEAccent(codex, %q, dark, %q) = %q, want %q", tc.accent, darkFallback, got, tc.wantDark)
			}
		}
	}

	// Custom accent overrides and non-codex presets stay intact.
	if got := resolveSavedIDEAccent("codex", "indigo", "light", "#123456"); got != "#123456" {
		t.Fatalf("expected custom accent preserved, got %q", got)
	}
	if got := resolveSavedIDEAccent("zinc-studio", "crimson", "dark", "#4099ff"); got != "#4099ff" {
		t.Fatalf("expected non-codex preset accent preserved, got %q", got)
	}

	// End-to-end check with a Tone UI v1.2.1 Claude Orange appearance.json persisted on disk.
	profile := t.TempDir()
	appearanceJSON := `{
		"mode": "light",
		"dhAccent": "cobalt",
		"dhDensity": "default",
		"dhSurface": "glass",
		"lightTheme": {
			"preset": "codex",
			"surface": "#fdfdfc",
			"accent": "#ba5b3c",
			"colors": {
				"chrome": "#f9f9f8",
				"line": "#eceae6"
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(profile, "appearance.json"), []byte(appearanceJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := New(Deps{
		Runtime: &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
	})
	defer svc.Close()

	variant, colorTheme, colors, ok := svc.resolveSavedAppearanceTheme("")
	if !ok || variant != "light" || colorTheme != "Default Light Modern" ||
		colors["surface"] != "#fdfdfc" || colors["chrome"] != "#f9f9f8" || colors["border"] != "#eceae6" || colors["accent"] != "#006fca" {
		t.Fatalf("unexpected Tone UI v1.2.1 resolved saved theme: ok=%v variant=%q theme=%q colors=%+v", ok, variant, colorTheme, colors)
	}
}
