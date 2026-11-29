package ide

import (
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
	profile          string
	origin           string
	ready            bool
	running          bool
	lockProjectOpFn  func(context.Context) bool
	opUnlockFn       func()
}

func (m *mockRuntime) Profile() string                                        { return m.profile }
func (m *mockRuntime) ConfigPath() string                                     { return filepath.Join(m.profile, "config.json") }
func (m *mockRuntime) Exe() string                                            { return "/bin/cage" }
func (m *mockRuntime) Origin() string                                         { return m.origin }
func (m *mockRuntime) InstanceID() string                                     { return strings.Repeat("a", 64) }
func (m *mockRuntime) IsReady() bool                                          { return m.ready }
func (m *mockRuntime) SetReady(bool)                                          {}
func (m *mockRuntime) IsClosing() bool                                        { return false }
func (m *mockRuntime) SetClosing(bool)                                        {}
func (m *mockRuntime) IsVMRunning() bool                                      { return m.running }
func (m *mockRuntime) IsDesktopEntry() bool                                   { return false }
func (m *mockRuntime) LocalVMStorage() bool                                   { return true }
func (m *mockRuntime) StorageRecoveryRequired() bool                          { return false }
func (m *mockRuntime) IsGuestUpdateRequired() bool                            { return false }
func (m *mockRuntime) GuestCredentials() core.GuestCredentials                { return core.GuestCredentials{} }
func (m *mockRuntime) ToolsNetworkAllowed() bool                              { return true }
func (m *mockRuntime) DesktopKey() ([]byte, error)                            { return nil, nil }
func (m *mockRuntime) OpLocker() core.TryLocker                               { return nil }
func (m *mockRuntime) OpTryLock() bool                                        { return true }
func (m *mockRuntime) OpUnlock() {
	if m.opUnlockFn != nil {
		m.opUnlockFn()
	}
}
func (m *mockRuntime) SafetyLocker() sync.Locker                              { return &sync.Mutex{} }
func (m *mockRuntime) LifetimeContext() context.Context                       { return context.Background() }
func (m *mockRuntime) ControlContext() (context.Context, context.CancelFunc)  { return context.WithCancel(context.Background()) }
func (m *mockRuntime) BeginActivity(p context.Context) (context.Context, func(), error) {
	return p, func() {}, nil
}
func (m *mockRuntime) NetworkMonitorDone() <-chan struct{}         { return make(chan struct{}) }
func (m *mockRuntime) IncProjectOperationWaiters()                 {}
func (m *mockRuntime) DecProjectOperationWaiters()                 {}
func (m *mockRuntime) LockProjectOperation(ctx context.Context) bool {
	if m.lockProjectOpFn != nil {
		return m.lockProjectOpFn(ctx)
	}
	return true
}
func (m *mockRuntime) Shutdown()                                   {}

type mockProjects struct {
	authorized     []string
	ensureShareErr error
	ensureShareFn  func(path string) error
	ensuredPaths   []string
}

func (m *mockProjects) ProjectPaths() ([]string, error) { return append([]string(nil), m.authorized...), nil }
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
func (m *mockProjects) ProjectFolders(w string) ([]string, error)               { return []string{w}, nil }
func (m *mockProjects) ProjectAdditionalDirectories(string) ([]string, error)   { return nil, nil }
func (m *mockProjects) ProjectErrors() []core.ProjectShareError                 { return nil }
func (m *mockProjects) ProjectShareCount() int                                  { return len(m.authorized) }
func (m *mockProjects) CLIWorkspace(raw string) string                          { return "/workspace/" + filepath.Base(raw) }
func (m *mockProjects) ConnectProject(w string, _ bool) (string, error)         { return w, nil }
func (m *mockProjects) EnsureProjectShare(path string) error {
	m.ensuredPaths = append(m.ensuredPaths, path)
	if m.ensureShareFn != nil {
		return m.ensureShareFn(path)
	}
	return m.ensureShareErr
}
func (m *mockProjects) RestoreProjectShares()                                   {}
func (m *mockProjects) CloseProjectShares()                                     {}
func (m *mockProjects) RequireCurrentLinuxTransferMount() error                 { return nil }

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
func (g *mockGuest) InspectVMLayout() (bool, bool)            { return true, true }
func (g *mockGuest) Credentials() core.GuestCredentials       { return core.GuestCredentials{} }
func (g *mockGuest) EnvironmentDir() string                   { return "" }
func (g *mockGuest) InstanceDir() string                      { return "" }
func (g *mockGuest) Workspace() string                        { return g.workspace }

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
