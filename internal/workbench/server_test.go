package workbench

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
	"github.com/sylvinus/agent-vm/internal/workbench/providers"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func testServer(t *testing.T) *Server {
	t.Helper()
	profile := t.TempDir()
	path := filepath.Join(profile, "config.json")
	c := cage.DefaultConfig()
	p, _ := managedproxy.Load(profile)
	p.Auth = strings.Repeat("secret", 8)
	if err := p.Import("test", "", []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1}]`), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "test-revision"
	if err := p.Save(profile); err != nil {
		t.Fatal(err)
	}
	c.ProxyURL = p.Endpoint()
	c.ProxyRevision = p.Revision
	if e := core.WritePrivate(path, c); e != nil {
		t.Fatal(e)
	}
	s := newServer(serverOptions{
		profile:    profile,
		configPath: path,
		origin:     "http://localhost:17777",
		token:      strings.Repeat("a", 64),
		session:    strings.Repeat("b", 64),
	})
	s.envSvc.SetPreferences(core.Preferences{Keyboard: "mac"})
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func awaitJobIdle(t *testing.T, s *Server) env.Job {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		job := s.envSvc.Snapshot()
		if !job.Running {
			return job
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("workbench job did not become idle")
	return env.Job{}
}

func request(s *Server, method, path, origin, body string, auth bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, s.origin+path, strings.NewReader(body))
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	r.Header.Set("Content-Type", "application/json")
	if auth {
		r.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})
	}
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	return w
}

func trustedBrowserRequestForTest(s *Server, method, path string, body []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, s.origin+path, bytes.NewReader(body))
	if s.origin != "" {
		r.Header.Set("Origin", s.origin)
	}
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})
	r.AddCookie(&http.Cookie{Name: s.cookieName() + "-desktop", Value: core.TrustedViewProof(s.token)})
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	return w
}

func callProposedSettings(s *Server, w *httptest.ResponseRecorder, r *http.Request) (core.SavedProfile, bool) {
	c, _ := gin.CreateTestContext(w)
	c.Request = r
	return s.envSvc.ProposedSettings(c)
}

type testDesktopLocalController struct {
	endpoint *httptest.Server
	status   remote.DesktopLocalStatus
}

func (f *testDesktopLocalController) Connect(ctx context.Context) (*remote.Session, error) {
	return &remote.Session{
		Context:   ctx,
		Origin:    f.endpoint.URL,
		Client:    f.endpoint.Client(),
		Transport: f.endpoint.Client().Transport,
		Manifest:  core.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
	}, nil
}

func (f *testDesktopLocalController) Status(context.Context) (remote.DesktopLocalStatus, error) {
	return f.status, nil
}

func (f *testDesktopLocalController) Release(context.Context, remote.DesktopLocalStatus, bool) error {
	return nil
}

func (f *testDesktopLocalController) ReleaseOwnedIdle(context.Context, remote.DesktopLocalStatus) (bool, error) {
	return true, nil
}

func TestWorkbenchTerminalChild(t *testing.T) {
	if os.Getenv("CAGE_WORKBENCH_TERMINAL_CHILD") != "1" {
		return
	}
	buf := make([]byte, 1)
	var line bytes.Buffer
	for {
		n, err := os.Stdin.Read(buf)
		if n > 0 {
			if buf[0] == '\n' || buf[0] == '\r' {
				text := line.String()
				line.Reset()
				fmt.Println("child:" + text)
				if text == "exit" {
					os.Exit(0)
				}
			} else {
				line.WriteByte(buf[0])
			}
		}
		if err != nil {
			os.Exit(0)
		}
	}
}

func TestHostManagementBoundary(t *testing.T) {
	s := testServer(t)
	if w := request(s, "GET", "/api/settings", "", "", false); w.Code != 401 {
		t.Fatalf("unauthenticated settings: %d", w.Code)
	}
	for _, origin := range []string{"", "http://127.0.0.1:18080", "https://attacker.example"} {
		if w := request(s, "POST", "/api/start", origin, "{}", true); w.Code != 403 {
			t.Fatalf("cross-origin %q: %d", origin, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "http://rebind.example:17777/api/status", nil)
	r.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("DNS rebinding Host accepted: %d", w.Code)
	}
	w = request(s, "GET", "/api/settings", "", "", true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), strings.Repeat("secret", 8)) || strings.Contains(w.Body.String(), "proxy_url") {
		t.Fatal("password returned to UI")
	}
	if w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("CORS unexpectedly enabled")
	}
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-src 'none'") {
		t.Fatal("guest frames allowed")
	}
}

func TestServerWithIDESetsScopedFrameSrc(t *testing.T) {
	profile := t.TempDir()
	path := filepath.Join(profile, "config.json")
	_ = core.WritePrivate(path, cage.DefaultConfig())
	s := newServer(serverOptions{
		profile:    profile,
		configPath: path,
		origin:     "http://localhost:17777",
		idePort:    18999,
		ideOrigin:  "http://localhost:18999",
		token:      strings.Repeat("a", 64),
		session:    strings.Repeat("b", 64),
	})
	defer func() { _ = s.Close() }()
	w := request(s, "GET", "/api/settings", "", "", true)
	if w.Code != 200 {
		t.Fatalf("settings got %d: %s", w.Code, w.Body.String())
	}
	csp := w.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-src http://localhost:18999") || !strings.Contains(csp, "frame-ancestors 'none'") {
		t.Fatalf("expected scoped frame-src in CSP, got: %s", csp)
	}
}

func TestBootstrapRequiresSecretAndIssuesHostOnlyCookie(t *testing.T) {
	s := testServer(t)
	if w := request(s, "POST", "/api/session", s.origin, `{"token":"wrong"}`, false); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := request(s, "POST", "/api/session", s.origin, `{"token":"`+s.token+`"}{}`, false); w.Code != 400 {
		t.Fatal("extra JSON accepted")
	}
	ticket := s.issueTicket()
	w := request(s, "POST", "/api/session", s.origin, `{"token":"`+ticket+`"}`, false)
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	if replay := request(s, "POST", "/api/session", s.origin, `{"token":"`+ticket+`"}`, false); replay.Code != 401 {
		t.Fatal("bootstrap ticket may be replayed")
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal("missing cookie")
	}
	c := cookies[0]
	if !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Domain != "" {
		t.Fatalf("unsafe cookie attributes: %+v", c)
	}
}

func TestSettingsPreserveSecretsAndRejectHostSharing(t *testing.T) {
	s := testServer(t)
	old, e := cage.Load(s.configPath)
	if e != nil {
		t.Fatal(e)
	}
	input := core.SettingsView(old, s.envSvc.GetPreferences())
	input.Keyboard = "native"
	next, _, e := core.ProposedSettings(input, old, s.profile)
	if e != nil {
		t.Fatal(e)
	}
	if next.ProxyURL != old.ProxyURL {
		t.Fatal("blank password erased existing authentication")
	}
	input.Workspace = s.profile
	if _, _, e = core.ProposedSettings(input, old, s.profile); e == nil {
		t.Fatal("profile may be shared")
	}
	input.Workspace = filepath.Dir(s.profile)
	if _, _, e = core.ProposedSettings(input, old, s.profile); e == nil {
		t.Fatal("profile ancestor may be shared")
	}
	workspace := t.TempDir()
	link := filepath.Join(workspace, "private-link")
	if e = os.Symlink(s.profile, link); e != nil {
		t.Fatal(e)
	}
	input.Workspace = link
	if _, _, e = core.ProposedSettings(input, old, s.profile); e == nil {
		t.Fatal("symlink bypassed share guard")
	}
}

func TestInvalidSettingsDoNotReplaceCurrentProfile(t *testing.T) {
	s := testServer(t)
	before, _ := os.ReadFile(s.configPath)
	old, _ := cage.Load(s.configPath)
	input := core.SettingsView(old, s.envSvc.GetPreferences())
	input.Timezone = "Invented/Invalid"
	body, _ := json.Marshal(input)
	w := request(s, "POST", "/api/settings", s.origin, string(body), true)
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	after, _ := os.ReadFile(s.configPath)
	if string(before) != string(after) {
		t.Fatal("invalid save changed profile")
	}
}

func TestKeyboardPreferenceDoesNotRestartOrChangeNetwork(t *testing.T) {
	s := testServer(t)
	old, _ := cage.Load(s.configPath)
	s.envSvc.SetReady(true)
	p := s.envSvc.GetPreferences()
	p.Keyboard = "native"
	if e := s.envSvc.Apply(core.SavedProfile{Config: old, Preferences: p}, true); e != nil {
		t.Fatal(e)
	}
	after, _ := cage.Load(s.configPath)
	if after != old || !s.envSvc.IsReady() {
		t.Fatal("keyboard-only save changed runtime")
	}
	b, _ := os.ReadFile(filepath.Join(s.profile, "workbench.json"))
	var saved Preferences
	_ = json.Unmarshal(b, &saved)
	if saved.Keyboard != "native" {
		t.Fatal("preference not persisted")
	}
	if host.CheckPrivateFile(s.configPath) != nil {
		t.Fatal("profile permissions")
	}
}

func TestDisplayPreferenceAppliesAtNextLaunch(t *testing.T) {
	s := testServer(t)
	cfg, err := cage.Load(s.configPath)
	if err != nil {
		t.Fatal(err)
	}
	s.envSvc.SetReady(true)
	creds := s.envSvc.Credentials()
	creds.DisplayScale = 2
	s.envSvc.SetCredentials(creds)
	p := s.envSvc.GetPreferences()
	p.BalancedDisplay = true
	if err := s.envSvc.Apply(core.SavedProfile{Config: cfg, Preferences: p}, true); err != nil {
		t.Fatal(err)
	}
	// Reconnecting before the next launch must still size the active 2x display.
	w := request(s, "GET", "/api/vnc-credentials", "", "", true)
	var active struct {
		Scale   float64 `json:"display_scale"`
		Dynamic bool    `json:"dynamic_scale"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &active) != nil || active.Scale != 2 || active.Dynamic {
		t.Fatal("reconnect lost the running display density")
	}
	// A guest with a settings manager lets each viewer choose its density.
	creds = s.envSvc.Credentials()
	creds.DynamicScale = true
	s.envSvc.SetCredentials(creds)
	w = request(s, "GET", "/api/vnc-credentials", "", "", true)
	if json.Unmarshal(w.Body.Bytes(), &active) != nil || !active.Dynamic {
		t.Fatal("viewer was not told that the display follows its screen")
	}
	// A client that omits the new preference must preserve the user's choice.
	settings := request(s, "GET", "/api/settings", "", "", true)
	var payload map[string]any
	if err = json.Unmarshal(settings.Body.Bytes(), &payload); err != nil || payload["balanced_display"] != true {
		t.Fatal("saved display preference unavailable")
	}
	delete(payload, "balanced_display")
	body, _ := json.Marshal(payload)
	r := httptest.NewRequest("POST", "/api/settings", strings.NewReader(string(body)))
	r.Header.Set("Content-Type", "application/json")
	next, ok := callProposedSettings(s, httptest.NewRecorder(), r)
	if !ok || !next.Preferences.BalancedDisplay || next.Config != cfg {
		t.Fatal("legacy settings save changed the display preference or network configuration")
	}
}

func TestLocationProbeHasNoDirectFallback(t *testing.T) {
	c := cage.DefaultConfig()
	c.ProxyURL = "socks5://127.0.0.1:1"
	if _, e := proxy.ProbeLocation(context.Background(), c); e == nil {
		t.Fatal("location probe bypassed unavailable proxy")
	}
}

func TestLocationLiveIntegration(t *testing.T) {
	path := os.Getenv("CAGE_TEST_CONFIG")
	if path == "" {
		t.Skip("explicit proxy profile required")
	}
	c, e := cage.Load(path)
	if e != nil {
		t.Fatal(e)
	}
	loc, e := proxy.ProbeLocation(context.Background(), c)
	if e != nil {
		t.Fatal(e)
	}
	if loc.IP == "" || loc.Timezone == "" {
		t.Fatal("missing location")
	}
	t.Log("Proxy geolocation returned a valid IP and IANA timezone; sensitive values omitted")
}

func TestRestoreCannotReplaceManagedEndpoint(t *testing.T) {
	s := testServer(t)
	s.envSvc.SetReady(true)
	old, _ := cage.Load(s.configPath)
	bad := old
	bad.ProxyURL = "socks5://127.0.0.1:1"
	if e := s.envSvc.Apply(core.SavedProfile{Config: bad, Preferences: s.envSvc.GetPreferences()}, true); e != nil {
		t.Fatal(e)
	}
	after, _ := core.LoadConfig(s.configPath)
	if after != old || !s.envSvc.IsReady() {
		t.Fatal("restore changed the managed endpoint or interrupted the environment")
	}
}

func TestSSHIsolationOverridesLocalClientSettings(t *testing.T) {
	if _, err := os.Stat(core.SSHExecutable()); err != nil {
		t.Skip("OpenSSH is required")
	}
	s := testServer(t)
	p := s.envSvc.GetPreferences()
	p.Workspace = t.TempDir()
	s.envSvc.SetPreferences(p)
	dir := filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, s.envSvc.EnvironmentDir()))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	config := "Host *\n  BatchMode no\n  ForwardAgent yes\n  ForwardX11 yes\n  PermitLocalCommand yes\n  EscapeChar ~\n  PasswordAuthentication yes\n"
	if err := os.WriteFile(filepath.Join(dir, "ssh.config"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAGE_TEST_HOST_SECRET", "must-not-cross-the-boundary")
	cmd := s.envSvc.SSHCommand(context.Background(), "-G", "lima-test")
	if cmd.Env == nil {
		t.Fatal("SSH inherits the host environment")
	}
	for _, v := range cmd.Env {
		if strings.HasPrefix(v, "CAGE_TEST_HOST_SECRET=") {
			t.Fatal("host secret forwarded")
		}
	}
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	effective := strings.ToLower(string(out))
	for _, expected := range []string{"batchmode yes", "forwardagent no", "forwardx11 no", "permitlocalcommand no", "escapechar none", "passwordauthentication no"} {
		if !strings.Contains(effective, expected) {
			t.Errorf("SSH effective configuration lacks %q", expected)
		}
	}
}

func TestImplicitHostTimezonesAreRejected(t *testing.T) {
	for _, zone := range []string{"", "Local"} {
		c := cage.DefaultConfig()
		c.Timezone = zone
		if c.Validate() == nil {
			t.Errorf("implicit timezone %q accepted", zone)
		}
	}
}

func TestOpenAPI31CompletenessAndExport(t *testing.T) {
	spec := BuildOpenAPISpec()
	if spec.OpenAPI != "3.1.0" {
		t.Fatalf("unexpected OpenAPI version: %q", spec.OpenAPI)
	}
	if len(spec.Paths) < 60 {
		t.Fatalf("expected full API surface in OpenAPI spec, got only %d paths", len(spec.Paths))
	}
	for _, required := range []string{
		"/healthz",
		"/api/session",
		"/api/launch",
		"/api/handoff",
		"/api/status",
		"/api/restart",
		"/api/settings",
		"/api/proxy",
		"/api/safety/check",
		"/api/control/ws",
		"/api/openapi.json",
		"/api/browser/{action}",
		"/api/claude-accounts",
		"/api/terminals/{id}/stream",
		"/api/cli/sessions",
		"/api/ide/status",
		"/api/ide/projects/sessions",
		"/api/ide/ticket",
		"/api/ide/command",
		"/api/ide/mode",
		"/api/ide/account",
	} {
		if _, ok := spec.Paths[required]; !ok {
			t.Fatalf("OpenAPI spec missing required path %q", required)
		}
	}
	for _, schemaName := range []string{
		"ControlWsEnvelope",
		"ControlWsStatusPayload",
		"ControlWsBrowserEventPayload",
		"ControlWsDownloadsPayload",
		"ControlWsSafetyPayload",
		"ControlWsClaudeAccountsPayload",
		"ControlWsDiagnosticsPayload",
		"ControlWsIdeStatusPayload",
		"ControlWsIdeSessionsPayload",
	} {
		if _, ok := spec.Components.Schemas[schemaName]; !ok {
			t.Fatalf("OpenAPI spec missing Control WS component schema %q", schemaName)
		}
	}
	if dest := os.Getenv("CAGE_EXPORT_OPENAPI"); dest != "" {
		if err := ExportOpenAPISpec(dest); err != nil {
			t.Fatalf("ExportOpenAPISpec(%q): %v", dest, err)
		}
	}
}

func TestQuiesceBrowserOnExitSwitchWaitsForAuditPortAndSkipsWhenPrepared(t *testing.T) {
	t.Run("restarts ws-browser and waits for 127.0.0.1:18500 on normal exit switch", func(t *testing.T) {
		var commands []string
		restarted := quiesceBrowserOnExitSwitch(context.Background(), false, func(_ context.Context, cmd string) ([]byte, error) {
			commands = append(commands, cmd)
			if strings.Contains(cmd, "systemctl restart ws-browser") {
				return []byte("restarted"), nil
			}
			return nil, nil
		})
		if !restarted {
			t.Fatal("expected quiescedBrowser=true when ws-browser was active and restarted")
		}
		if len(commands) != 2 {
			t.Fatalf("expected 2 commands (dns flush + restart/wait), got %d: %v", len(commands), commands)
		}
		if !strings.Contains(commands[1], "127.0.0.1/18500") {
			t.Fatalf("expected ws-browser restart command to wait for 127.0.0.1:18500 readiness, got: %s", commands[1])
		}
	})

	t.Run("skips redundant ws-browser restart when atomicSwitchAccount already prepared browser", func(t *testing.T) {
		var commands []string
		restarted := quiesceBrowserOnExitSwitch(context.Background(), true, func(_ context.Context, cmd string) ([]byte, error) {
			commands = append(commands, cmd)
			return nil, nil
		})
		if restarted {
			t.Fatal("expected quiescedBrowser=false when browser was already prepared by atomic switch")
		}
		for _, cmd := range commands {
			if strings.Contains(cmd, "systemctl restart ws-browser") {
				t.Fatalf("must not double-restart ws-browser during atomic switch: %s", cmd)
			}
		}
	})
}

func TestInterruptOnCancelRunsBeforePlatformGuardRemoteRouting(t *testing.T) {
	upstreamEntered := make(chan struct{})
	upstreamReleased := make(chan struct{})
	testDone := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(upstreamEntered)
		bodyDone := make(chan struct{})
		go func() {
			defer close(bodyDone)
			_, _ = io.Copy(io.Discard, r.Body)
		}()
		select {
		case <-bodyDone:
		case <-r.Context().Done():
		case <-testDone:
		}
		close(upstreamReleased)
	}))
	defer upstream.Close()
	defer close(testDone)

	profile := t.TempDir()
	s := newServer(serverOptions{
		profile:      profile,
		configPath:   filepath.Join(profile, "config.json"),
		origin:       "http://localhost:17777",
		token:        strings.Repeat("a", 64),
		session:      strings.Repeat("b", 64),
		desktopEntry: true,
		localDesktop: &testDesktopLocalController{endpoint: upstream},
	})
	defer func() { _ = s.Close() }()

	connID := s.remoteSvc.Gateway().SetActiveSessionForTest(context.Background(), &remote.Session{
		Context:   context.Background(),
		Origin:    upstream.URL,
		Client:    upstream.Client(),
		Transport: upstream.Client().Transport,
		Manifest:  core.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
	})

	reqCtx, cancelReq := context.WithCancel(context.Background())
	defer cancelReq()
	pr, pw := io.Pipe()
	defer func() { _ = pw.Close() }()

	req := httptest.NewRequest(http.MethodPost, s.origin+"/api/settings", pr).WithContext(reqCtx)
	req.Header.Set("Origin", s.origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(core.ConnectionHeader, connID)
	req.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})

	done := make(chan struct{})
	go func() {
		defer close(done)
		w := httptest.NewRecorder()
		s.handler().ServeHTTP(w, req)
	}()

	select {
	case <-upstreamEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("remote forwarded request did not reach upstream")
	}

	cancelReq()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("InterruptOnCancel did not unwind blocked remote forwarded request promptly")
	}
	if _, err := pw.Write([]byte("after-cancel")); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("expected InterruptOnCancel to close request body before PlatformGuard, got write err=%v", err)
	}
	select {
	case <-upstreamReleased:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream handler did not observe cancellation")
	}
}

func TestDesktopGatewayDisconnectResetsIDERelaySessions(t *testing.T) {
	ideListener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ideListener.Close()
	idePort := ideListener.Addr().(*net.TCPAddr).Port
	ideOrigin := fmt.Sprintf("http://localhost:%d", idePort)

	upIDEListener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upIDEListener.Close()
	upIDEPort := upIDEListener.Addr().(*net.TCPAddr).Port
	upIDEOrigin := fmt.Sprintf("http://localhost:%d", upIDEPort)
	upIDEHTTP := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("ticket") != "" {
			http.SetCookie(w, &http.Cookie{Name: fmt.Sprintf("cage_ide_session_%d", upIDEPort), Value: "upstream-session", Path: "/"})
			http.Redirect(w, r, "/?folder=/workspace", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, "<html><body>ide</body></html>")
	})}
	go func() { _ = upIDEHTTP.Serve(upIDEListener) }()
	defer upIDEHTTP.Close()

	upstreamWorkbench := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/ide/ticket" && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"url":%q,"origin":%q,"port":%d}`, upIDEOrigin+"/?ticket=up-ticket-1&folder=/workspace", upIDEOrigin, upIDEPort)
			return
		}
		http.NotFound(w, r)
	}))
	defer upstreamWorkbench.Close()

	profile := t.TempDir()
	s := newServer(serverOptions{
		profile:      profile,
		configPath:   filepath.Join(profile, "config.json"),
		origin:       "http://localhost:17777",
		idePort:      idePort,
		ideOrigin:    ideOrigin,
		token:        strings.Repeat("a", 64),
		session:      strings.Repeat("b", 64),
		desktopEntry: true,
		localDesktop: &testDesktopLocalController{endpoint: upstreamWorkbench},
	})
	defer func() { _ = s.Close() }()

	ideHTTP := &http.Server{Handler: s.ideSvc.ProxyHandler()}
	go func() { _ = ideHTTP.Serve(ideListener) }()
	defer ideHTTP.Close()

	connID := s.remoteSvc.Gateway().SetActiveSessionForTest(context.Background(), &remote.Session{
		Context:   context.Background(),
		Origin:    upstreamWorkbench.URL,
		Client:    upstreamWorkbench.Client(),
		Transport: upstreamWorkbench.Client().Transport,
		Manifest:  core.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
	})

	// Issue a gateway-relayed IDE ticket through /api/ide/ticket.
	ticketReq := httptest.NewRequest(http.MethodPost, s.origin+"/api/ide/ticket", strings.NewReader(`{"workspace":"/workspace"}`))
	ticketReq.Header.Set("Origin", s.origin)
	ticketReq.Header.Set("Content-Type", "application/json")
	ticketReq.Header.Set(core.ConnectionHeader, connID)
	ticketReq.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})
	ticketRec := httptest.NewRecorder()
	s.handler().ServeHTTP(ticketRec, ticketReq)
	if ticketRec.Code != http.StatusOK {
		t.Fatalf("POST /api/ide/ticket = %d: %s", ticketRec.Code, ticketRec.Body.String())
	}
	var ticketResp struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(ticketRec.Body.Bytes(), &ticketResp); err != nil || ticketResp.URL == "" {
		t.Fatalf("invalid ticket response: %s (%v)", ticketRec.Body.String(), err)
	}

	// Redeem the relay ticket for a gateway IDE session cookie.
	noRedirect := &http.Client{
		Timeout: 3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	redeemResp, err := noRedirect.Get(ticketResp.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = redeemResp.Body.Close()
	var ideCookie *http.Cookie
	for _, ck := range redeemResp.Cookies() {
		if ck.Value != "" {
			ideCookie = ck
			break
		}
	}
	if ideCookie == nil {
		t.Fatalf("expected gateway IDE session cookie on ticket redeem, status=%d cookies=%v", redeemResp.StatusCode, redeemResp.Cookies())
	}

	// Verify session cookie works before disconnect.
	okReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/", nil)
	okReq.AddCookie(ideCookie)
	okResp, err := noRedirect.Do(okReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 before disconnect, got %d", okResp.StatusCode)
	}

	// Disconnecting the desktop gateway must fire OnSelectionChanged -> ideSvc.ResetRelaySessions().
	if err := s.remoteSvc.Gateway().Disconnect(context.Background(), remote.SwitchRequest{ConnectionID: connID}); err != nil {
		t.Fatalf("Disconnect failed: %v", err)
	}

	staleReq, _ := http.NewRequest(http.MethodGet, ideOrigin+"/", nil)
	staleReq.AddCookie(ideCookie)
	staleResp, err := noRedirect.Do(staleReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after DesktopGateway Disconnect resets IDE relay sessions, got %d", staleResp.StatusCode)
	}
}

func TestStartupSelfHealsCorruptConfigEnvironmentAndProjectsJSON(t *testing.T) {
	const helperEnv = "CAGE_TEST_CORRUPT_JSON_BOOT_CONFIG"
	if cfgPath := os.Getenv(helperEnv); cfgPath != "" {
		if err := Serve(cfgPath); err != nil {
			t.Fatal(err)
		}
		return
	}

	profile := t.TempDir()
	cfgPath := filepath.Join(profile, "config.json")
	envPath := filepath.Join(profile, "environment.json")
	projPath := filepath.Join(profile, "projects.json")
	initPath := filepath.Join(profile, "initialization.json")
	appPath := filepath.Join(profile, "appearance.json")

	// Seed 0-byte / truncated JSON across all startup-critical profile files.
	if err := os.WriteFile(cfgPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPath, []byte(`{"directory":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projPath, []byte(`{"paths":[`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(initPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appPath, []byte(`{"mode":`), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestStartupSelfHealsCorruptConfigEnvironmentAndProjectsJSON$", "-test.timeout=20s")
	cmd.Env = append(os.Environ(), helperEnv+"="+cfgPath)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	finished := false
	t.Cleanup(func() {
		if !finished {
			_ = cmd.Process.Kill()
			<-done
		}
		if t.Failed() {
			t.Log(out.String())
		}
	})

	var control core.ControlFile
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(filepath.Join(profile, "control.json"))
		if err == nil && json.Unmarshal(data, &control) == nil && control.PID == cmd.Process.Pid {
			break
		}
		select {
		case err := <-done:
			finished = true
			t.Fatalf("Serve failed to boot with corrupt JSON files: %v\n%s", err, out.String())
		default:
		}
		time.Sleep(15 * time.Millisecond)
	}
	if control.PID != cmd.Process.Pid {
		t.Fatalf("Serve did not publish control.json within timeout\n%s", out.String())
	}

	origin := fmt.Sprintf("http://localhost:%d", control.Port)
	base, _ := url.Parse(origin)
	jar, _ := cookiejar.New(nil)
	jar.SetCookies(base, []*http.Cookie{{Name: core.CookieName + "_" + base.Port() + "-desktop", Value: core.TrustedViewProof(control.Token), Path: "/"}})
	client := &http.Client{Jar: jar, Timeout: 3 * time.Second}
	call := func(method, path, body string) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, origin+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("%s %s returned %d: %s (%v)", method, path, resp.StatusCode, data, err)
		}
		return data
	}

	var launch core.LaunchResponse
	if err := json.Unmarshal(call(http.MethodPost, "/api/launch", fmt.Sprintf(`{"token":%q}`, control.Token)), &launch); err != nil {
		t.Fatal(err)
	}
	entry, err := url.Parse(launch.URL)
	if err != nil || entry.Fragment == "" {
		t.Fatalf("missing ticket in launch URL: %q", launch.URL)
	}
	call(http.MethodPost, "/api/session", fmt.Sprintf(`{"token":%q}`, entry.Fragment))

	var status struct {
		StorageRecovery core.StorageRecoveryView `json:"storage_recovery"`
	}
	if err := json.Unmarshal(call(http.MethodGet, "/api/status", ""), &status); err != nil {
		t.Fatal(err)
	}
	if status.StorageRecovery.Required {
		t.Fatalf("corrupt environment.json should have self-healed instead of entering storage recovery: %+v", status.StorageRecovery)
	}
	call(http.MethodGet, "/api/settings", "")
	call(http.MethodGet, "/api/environment/initialization", "")
	call(http.MethodGet, "/api/appearance", "")

	for _, orig := range []string{cfgPath, envPath, projPath, initPath, appPath} {
		matches, _ := filepath.Glob(orig + ".corrupt.*")
		if len(matches) != 1 {
			t.Fatalf("expected 1 quarantined backup for %s, got %v", filepath.Base(orig), matches)
		}
	}
	cfg, err := core.LoadConfig(cfgPath)
	if err != nil {
		t.Fatalf("recovered config.json failed to load: %v", err)
	}
	if cfg.RequireManagedProxy(profile) == nil {
		t.Fatalf("recovered config.json must stay fail-closed offline: %+v", cfg)
	}
}

func TestServerProviderHostBridgeEnforcesLiveEgressGate(t *testing.T) {
	s := testServer(t)
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		t.Fatal(err)
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Close("test complete")

	instDir := s.envSvc.InstanceDir()
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stopControl, err := cage.StartGateControl(s.configPath, instDir, gate)
	if err != nil {
		t.Fatal(err)
	}
	defer stopControl()

	target, err := providers.ParseAndValidateBaseURL("https://api.anthropic.com")
	if err != nil {
		t.Fatal(err)
	}

	grantGate := func(tb testing.TB) {
		tb.Helper()
		if err := gate.BeginCheck(); err != nil {
			tb.Fatal(err)
		}
		st := gate.Status()
		var checks []cage.SafetyCheck
		for _, id := range []string{"egress_policy", "proxy_transport", "dns_transport", "guest_settings", "browser_settings", "filesystem_boundary", "management_boundary", "fail_closed", "udp_policy", "ipv6_policy", "exit_consistency"} {
			checks = append(checks, cage.SafetyCheck{ID: id, Title: id, Critical: true, State: cage.CheckPassed, Evidence: "synthetic unit-test evidence", CheckedAt: st.CheckStartedAt})
		}
		if err := gate.Grant(cage.SafetyReport{
			ID:            "rpt-srv-" + time.Now().Format("150405.000000000"),
			RunID:         st.RunID,
			CheckID:       st.CheckID,
			Policy:        st.Policy,
			Configuration: st.Configuration,
			CreatedAt:     st.CheckStartedAt,
			Checks:        checks,
		}); err != nil {
			tb.Fatal(err)
		}
	}

	for _, mode := range []string{providers.NetworkModeProxy, providers.NetworkModeAuto} {
		t.Run("mode="+mode, func(t *testing.T) {
			tok := "bridge-tok-server-" + mode
			if err := s.providersSvc.Bridge().Configure(context.Background(), providers.StoredProvider{
				ID:          "prov-" + mode,
				NetworkMode: mode,
				AuthMode:    providers.AuthModeAPIKey,
				APIKey:      "sk-test-secret",
			}, target, tok, false); err != nil {
				t.Fatalf("Bridge.Configure: %v", err)
			}

			doBridgeReq := func() *httptest.ResponseRecorder {
				req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
				req.Header.Set("x-api-key", tok)
				w := httptest.NewRecorder()
				s.providersSvc.Bridge().ServeHTTP(w, req)
				return w
			}

			// 1. GateClosed -> must reject with 503 egress_gate_closed.
			wClosed := doBridgeReq()
			if wClosed.Code != http.StatusServiceUnavailable || !strings.Contains(wClosed.Body.String(), "egress_gate_closed") {
				t.Fatalf("mode=%s GateClosed: code=%d body=%s, want 503 egress_gate_closed", mode, wClosed.Code, wClosed.Body.String())
			}

			// 2. GateChecking -> must still reject with 503 egress_gate_closed.
			if err := gate.BeginCheck(); err != nil {
				t.Fatal(err)
			}
			wChecking := doBridgeReq()
			if wChecking.Code != http.StatusServiceUnavailable || !strings.Contains(wChecking.Body.String(), "egress_gate_closed") {
				t.Fatalf("mode=%s GateChecking: code=%d body=%s, want 503 egress_gate_closed", mode, wChecking.Code, wChecking.Body.String())
			}

			// 3. Grant GateOpen -> EgressGateCheck passes (reaches proxy check which fails with 502 because mock proxy port isn't running, NOT 503 egress_gate_closed).
			grantGate(t)
			wOpen := doBridgeReq()
			if strings.Contains(wOpen.Body.String(), "egress_gate_closed") && strings.Contains(wOpen.Body.String(), "外网安全门控未放行") {
				t.Fatalf("mode=%s GateOpen unexpectedly blocked by EgressGateCheck: code=%d body=%s", mode, wOpen.Code, wOpen.Body.String())
			}

			// 4. RevokeNetworkNow (safety check failure, pause=false) -> immediately rejects with 503 egress_gate_closed again!
			if err := s.safetySvc.RevokeNetworkNow("出口安全检查失败，外网已关闭", false); err != nil {
				t.Fatalf("RevokeNetworkNow: %v", err)
			}
			wRevoked := doBridgeReq()
			if wRevoked.Code != http.StatusServiceUnavailable || !strings.Contains(wRevoked.Body.String(), "egress_gate_closed") {
				t.Fatalf("mode=%s after RevokeNetworkNow: code=%d body=%s, want 503 egress_gate_closed", mode, wRevoked.Code, wRevoked.Body.String())
			}
		})
	}
}
