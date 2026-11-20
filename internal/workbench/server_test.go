package workbench

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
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

func agentTestController(t *testing.T) *Server {
	t.Helper()
	s := testServer(t)
	identity, err := core.CurrentController()
	if err != nil {
		t.Fatal(err)
	}
	s.setIdentity(identity)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handler().ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	u, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(u.Port())
	s.setOrigin("http://localhost:" + u.Port())
	lock, err := core.OpenControllerLock(s.profile, os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	if err = core.LockController(lock); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = core.UnlockController(lock); _ = lock.Close() })
	if err := core.WritePrivate(filepath.Join(s.profile, "control.json"), core.ControlFile{
		Port:       port,
		Token:      s.token,
		PID:        os.Getpid(),
		Controller: identity,
	}); err != nil {
		t.Fatal(err)
	}
	return s
}

// setJobForTest seeds a published job snapshot without running a background job.
func (s *Server) setJobForTest(job Job) {
	s.envSvc.SetJobForTest(job)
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

func windowsBrowserRequestForTest(s *Server, method, path string, body []byte) *httptest.ResponseRecorder {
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

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func installBrowserTransportForTest(t *testing.T, s *Server, fn func(*http.Request) (*http.Response, error)) {
	t.Helper()
	cleanup := s.browserSvc.SetBrowserTransportForTest(t.Context(), roundTripperFunc(fn))
	t.Cleanup(cleanup)
}

type testDesktopLocalController struct {
	endpoint *httptest.Server
	status   remote.DesktopLocalStatus
}

func (f *testDesktopLocalController) Connect(ctx context.Context) (*remotehost.Session, error) {
	return &remotehost.Session{
		Context:   ctx,
		Origin:    f.endpoint.URL,
		Client:    f.endpoint.Client(),
		Transport: f.endpoint.Client().Transport,
		Manifest:  remotehost.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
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

func terminalChildCommand(mode string) *exec.Cmd {
	cmd := exec.Command(os.Args[0], "-test.run=^TestWorkbenchTerminalChild$")
	cmd.Env = append(os.Environ(), "CAGE_WORKBENCH_TERMINAL_CHILD=1", "CAGE_WORKBENCH_TERMINAL_MODE="+mode)
	return cmd
}

func terminalInputLine(text string) string {
	if runtime.GOOS == "windows" {
		return text + "\r"
	}
	return text + "\n"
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
	// A Windows guest's browser takes each viewer's density with its size.
	creds = s.envSvc.Credentials()
	creds.DynamicScale = false
	s.envSvc.SetCredentials(creds)
	s.setWindowsGuest(&guestos.WindowsProfile{})
	w = windowsBrowserRequestForTest(s, http.MethodGet, "/api/vnc-credentials", nil)
	s.setWindowsGuest(nil)
	if json.Unmarshal(w.Body.Bytes(), &active) != nil || !active.Dynamic {
		t.Fatalf("a Windows guest viewer was not told that the browser follows its screen: %d %s", w.Code, w.Body)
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
	if len(spec.Paths) < 80 {
		t.Fatalf("expected full API surface in OpenAPI spec, got only %d paths", len(spec.Paths))
	}
	for _, required := range []string{
		"/healthz",
		"/api/session",
		"/api/launch",
		"/api/handoff",
		"/api/status",
		"/api/settings",
		"/api/proxy",
		"/api/safety/check",
		"/api/control/ws",
		"/api/agent/routes",
		"/api/openapi.json",
		"/api/browser/{action}",
		"/api/claude-accounts",
		"/api/terminals/{id}/stream",
		"/api/mobile/cli/sessions",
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
		"ControlWsDesktopStatusPayload",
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
