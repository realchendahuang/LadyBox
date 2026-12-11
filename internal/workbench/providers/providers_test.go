package providers

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type testRuntime struct {
	profile   string
	origin    string
	vmRunning atomic.Bool
	ready     atomic.Bool
	closing   atomic.Bool
}

func (r *testRuntime) Profile() string                         { return r.profile }
func (r *testRuntime) ConfigPath() string                      { return filepath.Join(r.profile, "config.json") }
func (r *testRuntime) Exe() string                             { return "/bin/cage" }
func (r *testRuntime) Origin() string                          { return r.origin }
func (r *testRuntime) InstanceID() string                      { return strings.Repeat("a", 64) }
func (r *testRuntime) IsReady() bool                           { return r.ready.Load() }
func (r *testRuntime) SetReady(v bool)                         { r.ready.Store(v) }
func (r *testRuntime) IsClosing() bool                         { return r.closing.Load() }
func (r *testRuntime) SetClosing(v bool)                       { r.closing.Store(v) }
func (r *testRuntime) IsVMRunning() bool                       { return r.vmRunning.Load() }
func (r *testRuntime) IsDesktopEntry() bool                    { return false }
func (r *testRuntime) LocalVMStorage() bool                    { return true }
func (r *testRuntime) StorageRecoveryRequired() bool           { return false }
func (r *testRuntime) IsGuestUpdateRequired() bool             { return false }
func (r *testRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (r *testRuntime) ToolsNetworkAllowed() bool               { return true }
func (r *testRuntime) DesktopKey() ([]byte, error)             { return nil, nil }
func (r *testRuntime) OpLocker() core.TryLocker                { return nil }
func (r *testRuntime) OpTryLock() bool                         { return true }
func (r *testRuntime) OpUnlock()                               {}
func (r *testRuntime) SafetyLocker() sync.Locker               { return &sync.Mutex{} }
func (r *testRuntime) LifetimeContext() context.Context        { return context.Background() }
func (r *testRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(context.Background())
}
func (r *testRuntime) BeginActivity(p context.Context) (context.Context, func(), error) {
	return p, func() {}, nil
}
func (r *testRuntime) NetworkMonitorDone() <-chan struct{}       { return make(chan struct{}) }
func (r *testRuntime) IncProjectOperationWaiters()               {}
func (r *testRuntime) DecProjectOperationWaiters()               {}
func (r *testRuntime) LockProjectOperation(context.Context) bool { return true }
func (r *testRuntime) Shutdown()                                 {}

type testGuest struct {
	mu           sync.Mutex
	scripts      []string
	sshArgs      [][]string
	controlFn    func(ctx context.Context, script, source string) ([]byte, error)
	sshCmdFn     func(ctx context.Context, args ...string) *exec.Cmd
	sshForwardFn func(ctx context.Context, args ...string) *exec.Cmd
}

func (g *testGuest) Guest(ctx context.Context, cmd string) ([]byte, error) {
	return g.GuestControl(ctx, cmd, "")
}
func (g *testGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	return g.GuestControl(ctx, cmd, "")
}
func (g *testGuest) GuestControl(ctx context.Context, script, source string) ([]byte, error) {
	g.mu.Lock()
	g.scripts = append(g.scripts, script)
	fn := g.controlFn
	g.mu.Unlock()
	if fn != nil {
		return fn(ctx, script, source)
	}
	return []byte("IDE_RESTARTED=1\n"), nil
}
func (g *testGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *testGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	g.mu.Lock()
	g.sshArgs = append(g.sshArgs, append([]string(nil), args...))
	fn := g.sshCmdFn
	g.mu.Unlock()
	if fn != nil {
		return fn(ctx, args...)
	}
	// Default test double: read stdin (verifying stdin delivery works) and report IDE_RESTARTED=1.
	return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; printf 'IDE_RESTARTED=1\\n'")
}
func (g *testGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshForwardFn != nil {
		return g.sshForwardFn(ctx, args...)
	}
	return nil
}
func (g *testGuest) SSHTarget() string                      { return "lima-test" }
func (g *testGuest) LinuxTemplate(s string) (string, error) { return s, nil }
func (g *testGuest) LinuxPathHasPrefix(p, prefix string) bool {
	return strings.HasPrefix(p, prefix)
}
func (g *testGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *testGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (g *testGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (g *testGuest) EnvironmentDir() string             { return "" }
func (g *testGuest) InstanceDir() string                { return "" }
func (g *testGuest) Workspace() string                  { return "" }

type testIDEHost struct {
	mu               sync.Mutex
	activeAccountID  string
	publishCount     int
	invalidateCount  int
	restoreCount     int
	restoreAccountFn func(context.Context) error
}

func (h *testIDEHost) PublishStatus(context.Context) {
	h.mu.Lock()
	h.publishCount++
	h.mu.Unlock()
}
func (h *testIDEHost) ActiveAccountID() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.activeAccountID == "" {
		return "default"
	}
	return h.activeAccountID
}
func (h *testIDEHost) RestoreAccountEnv(ctx context.Context) error {
	h.mu.Lock()
	h.restoreCount++
	fn := h.restoreAccountFn
	h.mu.Unlock()
	if fn != nil {
		return fn(ctx)
	}
	return nil
}
func (h *testIDEHost) InvalidateStateAfterProviderChange(context.Context) {
	h.mu.Lock()
	h.invalidateCount++
	h.mu.Unlock()
}

type fakeTunnelHandle struct {
	done      chan struct{}
	closeOnce sync.Once
	closed    atomic.Bool
}

func newFakeTunnelHandle() *fakeTunnelHandle {
	return &fakeTunnelHandle{done: make(chan struct{})}
}

func (h *fakeTunnelHandle) Wait() error {
	<-h.done
	return nil
}

func (h *fakeTunnelHandle) Close() error {
	h.closeOnce.Do(func() {
		h.closed.Store(true)
		close(h.done)
	})
	return nil
}

func newTestRouter(svc *Service) *gin.Engine {
	r := gin.New()
	reg := openapi.NewRegistry("test", "0.0.1")
	svc.RegisterRoutes(reg)
	reg.Mount(r)
	return r
}

func doJSON(t *testing.T, r http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, "http://localhost:17777"+path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func TestStorePersistenceRedactionAndKeyPreservation(t *testing.T) {
	profile := t.TempDir()
	rt := &testRuntime{profile: profile, origin: "http://localhost:17777"}
	svc := New(Deps{Runtime: rt})
	defer svc.Close()
	router := newTestRouter(svc)

	const secretKey = "sk-deepseek-super-secret-value-9876"

	// 1. Create provider via POST /api/providers.
	w := doJSON(t, router, http.MethodPost, "/api/providers", ProviderUpsertRequest{
		PresetID:     "deepseek",
		Name:         "DeepSeek 生产",
		BaseURL:      "https://api.deepseek.com/anthropic/",
		APIKey:       secretKey,
		AuthMode:     AuthModeToken,
		NetworkMode:  NetworkModeAuto,
		DefaultModel: "deepseek-chat",
		OpusModel:    "deepseek-reasoner",
		ExtraEnv:     map[string]string{"API_TIMEOUT_MS": "120000"},
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create got %d: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), secretKey) {
		t.Fatalf("raw API key leaked in create response: %s", w.Body.String())
	}
	var created ProviderMutationResponse
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if !created.Provider.HasAPIKey || created.Provider.APIKeyPreview != "sk-…9876" {
		t.Fatalf("unexpected key preview: %+v", created.Provider)
	}
	if created.Provider.BaseURL != "https://api.deepseek.com/anthropic" {
		t.Fatalf("expected trailing slash trimmed, got %q", created.Provider.BaseURL)
	}
	if !created.Provider.DisableNonessentialTraffic {
		t.Fatal("expected DisableNonessentialTraffic default true")
	}

	// Verify file permissions on ~/.ladybox/claude-providers.json (0600 on Unix).
	storePath := filepath.Join(profile, storeFileName)
	st, err := os.Stat(storePath)
	if err != nil {
		t.Fatalf("expected store file persisted: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 store permissions, got %o", st.Mode().Perm())
	}

	// 2. GET /api/providers returns presets and redacted list without raw secret.
	listW := doJSON(t, router, http.MethodGet, "/api/providers", nil)
	if listW.Code != http.StatusOK {
		t.Fatalf("list got %d: %s", listW.Code, listW.Body.String())
	}
	if strings.Contains(listW.Body.String(), secretKey) {
		t.Fatalf("raw API key leaked in GET /api/providers: %s", listW.Body.String())
	}
	var listed ProvidersListResponse
	if err := json.Unmarshal(listW.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if listed.ActiveMode != ModeSubscription || len(listed.Providers) != 1 {
		t.Fatalf("unexpected list response: %+v", listed)
	}
	if len(listed.Presets) < 10 {
		t.Fatalf("expected >=10 built-in presets, got %d", len(listed.Presets))
	}
	presetIDs := make([]string, 0, len(listed.Presets))
	for _, p := range listed.Presets {
		presetIDs = append(presetIDs, p.ID)
	}
	for _, reqID := range []string{"magpie", "deepseek", "zhipu", "minimax", "kimi", "dashscope", "volcengine", "openrouter", "anthropic-api", "custom"} {
		if !slices.Contains(presetIDs, reqID) {
			t.Fatalf("missing required preset %q in %v", reqID, presetIDs)
		}
	}

	// 3. PUT /api/providers/:id with blank api_key preserves existing secret.
	updW := doJSON(t, router, http.MethodPut, "/api/providers/"+created.Provider.ID, ProviderUpsertRequest{
		Name:         "DeepSeek 生产（改名）",
		BaseURL:      "https://api.deepseek.com/anthropic",
		AuthMode:     AuthModeToken,
		NetworkMode:  NetworkModeDirect,
		DefaultModel: "deepseek-reasoner",
	})
	if updW.Code != http.StatusOK {
		t.Fatalf("update got %d: %s", updW.Code, updW.Body.String())
	}
	var updated ProviderMutationResponse
	if err := json.Unmarshal(updW.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if !updated.Provider.HasAPIKey || updated.Provider.APIKeyPreview != "sk-…9876" {
		t.Fatalf("expected existing API key preserved on blank update, got %+v", updated.Provider)
	}

	// Reload from disk to verify persistence survived restart.
	svc2 := New(Deps{Runtime: rt})
	defer svc2.Close()
	if got := svc2.List(); len(got.Providers) != 1 || !got.Providers[0].HasAPIKey || got.Providers[0].Name != "DeepSeek 生产（改名）" {
		t.Fatalf("reloaded service state mismatch: %+v", got.Providers)
	}

	// 4. PUT with clear_api_key: true clears stored secret.
	clearW := doJSON(t, router, http.MethodPut, "/api/providers/"+created.Provider.ID, ProviderUpsertRequest{
		Name:        "DeepSeek 无密钥",
		BaseURL:     "https://api.deepseek.com/anthropic",
		ClearAPIKey: true,
	})
	if clearW.Code != http.StatusOK {
		t.Fatalf("clear key update got %d: %s", clearW.Code, clearW.Body.String())
	}
	var cleared ProviderMutationResponse
	_ = json.Unmarshal(clearW.Body.Bytes(), &cleared)
	if cleared.Provider.HasAPIKey || cleared.Provider.APIKeyPreview != "" {
		t.Fatalf("expected API key cleared, got %+v", cleared.Provider)
	}
}

func TestValidationSSRFAndExtraEnvWhitelist(t *testing.T) {
	forbidden := []int{17777, 18443}
	badURLs := []string{
		"",
		"ftp://api.example.com",
		"http://api.deepseek.com/anthropic",          // non-HTTPS cloud
		"https://user:pass@api.deepseek.com",         // userinfo
		"https://api.deepseek.com?foo=bar",           // query
		"https://10.0.0.5/anthropic",                 // RFC1918 private
		"https://192.168.1.10/anthropic",             // RFC1918 private
		"https://172.16.0.2/anthropic",               // RFC1918 private
		"https://169.254.169.254/latest/meta-data",   // cloud metadata link-local
		"https://100.64.0.1/anthropic",               // CGNAT
		"https://[::ffff:127.0.0.1]/anthropic",       // IPv4-mapped loopback
		"https://internal.local/anthropic",           // .local
		"https://metadata.google.internal/anthropic", // .internal
		"https://intranet/anthropic",                 // single-label hostname
		"http://127.0.0.1",                           // loopback missing port
		"http://127.0.0.1:17777",                     // workbench self control port
		"http://127.0.0.1:18970",                     // reserved guest bridge port
	}
	for _, raw := range badURLs {
		if _, err := ParseAndValidateBaseURL(raw, forbidden...); err == nil {
			t.Errorf("expected URL %q to be rejected, but it succeeded", raw)
		}
	}

	// Valid host loopback and cloud URLs.
	goodLoop, err := ParseAndValidateBaseURL("http://127.0.0.1:3425/", forbidden...)
	if err != nil || goodLoop.Kind != TargetKindLoopback || goodLoop.NormalizedURL != "http://127.0.0.1:3425" {
		t.Fatalf("expected valid Magpie loopback, got %+v (%v)", goodLoop, err)
	}
	goodCloud, err := ParseAndValidateBaseURL("https://api.deepseek.com/anthropic/", forbidden...)
	if err != nil || goodCloud.Kind != TargetKindCloud || goodCloud.NormalizedURL != "https://api.deepseek.com/anthropic" {
		t.Fatalf("expected valid cloud target, got %+v (%v)", goodCloud, err)
	}

	// Extra env whitelist enforcement.
	for _, banned := range []string{"LD_PRELOAD", "PATH", "HTTP_PROXY", "HTTPS_PROXY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"} {
		if _, err := ValidateExtraEnv(map[string]string{banned: "1"}); err == nil {
			t.Errorf("expected disallowed extra_env key %q to fail", banned)
		}
	}
	okEnv, err := ValidateExtraEnv(map[string]string{"API_TIMEOUT_MS": "60000", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "16384"})
	if err != nil || len(okEnv) != 2 {
		t.Fatalf("expected whitelisted extra_env keys accepted, got %+v (%v)", okEnv, err)
	}
}

func TestBridgeTokenAuthCredentialInjectionPathJoinAndSSEStreaming(t *testing.T) {
	var (
		upstreamHits atomic.Int32
		gotMu        sync.Mutex
		gotPath      string
		gotAuth      string
		gotXAPIKey   string
		gotCookie    string
	)

	chunk2Gate := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		gotMu.Lock()
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotXAPIKey = r.Header.Get("x-api-key")
		gotCookie = r.Header.Get("Cookie")
		gotMu.Unlock()

		if r.URL.Path == "/gw/v1/stream" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: chunk-1\n\n")
			flusher.Flush()
			// Block until client actually observes chunk-1 to prove FlushInterval=-1 streaming.
			select {
			case <-chunk2Gate:
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, "data: chunk-2\n\n")
			flusher.Flush()
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()

	bridge := newHostBridge(hostBridgeOptions{})
	defer bridge.Close()

	const (
		realSecret  = "sk-real-upstream-secret-4242"
		bridgeToken = "1111111111111111111111111111111111111111111111111111111111111111"
	)
	target, err := ParseAndValidateBaseURL(upstream.URL + "/gw")
	if err != nil {
		t.Fatal(err)
	}
	prov := StoredProvider{
		ID:          "magpie-test01",
		Name:        "Local Gateway",
		BaseURL:     target.NormalizedURL,
		APIKey:      realSecret,
		AuthMode:    AuthModeToken,
		NetworkMode: NetworkModeDirect,
		TargetKind:  TargetKindLoopback,
	}
	if err := bridge.Configure(context.Background(), prov, target, bridgeToken, false); err != nil {
		t.Fatal(err)
	}
	bridgeURL := "http://" + bridge.HostAddr()

	// 1. Missing token -> 401 and upstream not hit.
	resp, err := http.Post(bridgeURL+"/v1/messages", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || upstreamHits.Load() != 0 {
		t.Fatalf("expected 401 without hitting upstream, got status=%d hits=%d", resp.StatusCode, upstreamHits.Load())
	}

	// 2. Wrong token -> 401 and upstream not hit.
	reqBad, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/messages", strings.NewReader(`{}`))
	reqBad.Header.Set("Authorization", "Bearer wrong-token")
	respBad, err := http.DefaultClient.Do(reqBad)
	if err != nil {
		t.Fatal(err)
	}
	_ = respBad.Body.Close()
	if respBad.StatusCode != http.StatusUnauthorized || upstreamHits.Load() != 0 {
		t.Fatalf("expected 401 on wrong token, got status=%d hits=%d", respBad.StatusCode, upstreamHits.Load())
	}

	// 3. Path traversal rejected before reaching upstream.
	reqTrav, _ := http.NewRequest(http.MethodGet, bridgeURL+"/v1/../../etc/passwd", nil)
	reqTrav.Header.Set("Authorization", "Bearer "+bridgeToken)
	respTrav, err := http.DefaultClient.Do(reqTrav)
	if err != nil {
		t.Fatal(err)
	}
	_ = respTrav.Body.Close()
	if respTrav.StatusCode != http.StatusBadRequest || upstreamHits.Load() != 0 {
		t.Fatalf("expected 400 on path traversal, got status=%d hits=%d", respTrav.StatusCode, upstreamHits.Load())
	}

	// 4. Valid token in auth_token mode -> strips guest cookie & bridge token, injects Bearer realSecret.
	reqOK, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/messages", strings.NewReader(`{"hi":1}`))
	reqOK.Header.Set("Authorization", "Bearer "+bridgeToken)
	reqOK.Header.Set("Cookie", "session=guest-should-strip")
	respOK, err := http.DefaultClient.Do(reqOK)
	if err != nil {
		t.Fatal(err)
	}
	_ = respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", respOK.StatusCode)
	}
	gotMu.Lock()
	if gotPath != "/gw/v1/messages" || gotAuth != "Bearer "+realSecret || gotXAPIKey != "" || gotCookie != "" {
		gotMu.Unlock()
		t.Fatalf("unexpected upstream headers/path: path=%q auth=%q x-api-key=%q cookie=%q", gotPath, gotAuth, gotXAPIKey, gotCookie)
	}
	gotMu.Unlock()

	// 5. SSE streaming delivers chunk-1 immediately before upstream even writes chunk-2!
	reqSSE, _ := http.NewRequest(http.MethodGet, bridgeURL+"/v1/stream", nil)
	reqSSE.Header.Set("x-api-key", bridgeToken)
	respSSE, err := http.DefaultClient.Do(reqSSE)
	if err != nil {
		t.Fatal(err)
	}
	defer respSSE.Body.Close()
	if respSSE.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 SSE, got %d", respSSE.StatusCode)
	}
	reader := bufio.NewReader(respSSE.Body)
	line1, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(line1) != "data: chunk-1" {
		t.Fatalf("expected immediate first SSE chunk, got %q (%v)", line1, err)
	}
	close(chunk2Gate)
	_, _ = reader.ReadString('\n') // blank separator line
	line2, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(line2) != "data: chunk-2" {
		t.Fatalf("expected second SSE chunk, got %q (%v)", line2, err)
	}

	// 6. Hot-swap to api_key mode + /v1 path dedup + rotated bridge token.
	const bridgeToken2 = "2222222222222222222222222222222222222222222222222222222222222222"
	targetV1, _ := ParseAndValidateBaseURL(upstream.URL + "/gw/v1")
	prov.BaseURL = targetV1.NormalizedURL
	prov.AuthMode = AuthModeAPIKey
	if err := bridge.Configure(context.Background(), prov, targetV1, bridgeToken2, false); err != nil {
		t.Fatal(err)
	}

	// Old token must immediately fail with 401.
	reqOld, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/messages", nil)
	reqOld.Header.Set("Authorization", "Bearer "+bridgeToken)
	respOld, _ := http.DefaultClient.Do(reqOld)
	_ = respOld.Body.Close()
	if respOld.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected rotated old token rejected with 401, got %d", respOld.StatusCode)
	}

	// New token injects x-api-key and deduplicates /gw/v1 + /v1/messages -> /gw/v1/messages.
	reqNew, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/messages", nil)
	reqNew.Header.Set("Authorization", "Bearer "+bridgeToken2)
	respNew, err := http.DefaultClient.Do(reqNew)
	if err != nil {
		t.Fatal(err)
	}
	_ = respNew.Body.Close()
	if respNew.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after hot-swap, got %d", respNew.StatusCode)
	}
	gotMu.Lock()
	if gotPath != "/gw/v1/messages" || gotXAPIKey != realSecret || gotAuth != "" {
		gotMu.Unlock()
		t.Fatalf("unexpected api_key upstream: path=%q x-api-key=%q auth=%q", gotPath, gotXAPIKey, gotAuth)
	}
	gotMu.Unlock()
}

func TestCloudDialSSRFProtectionAndFailClosedProxyMode(t *testing.T) {
	// 1. DNS rebinding / SSRF returning private or metadata IP must be rejected before dialing.
	t.Run("dns rebinding private IP rejected", func(t *testing.T) {
		target, err := ParseAndValidateBaseURL("https://rebind.example.com")
		if err != nil {
			t.Fatal(err)
		}
		tr, _ := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: NetworkModeDirect,
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				// Dual-record: one public IP + one metadata IP — must still reject!
				return []netip.Addr{
					netip.MustParseAddr("93.184.216.34"),
					netip.MustParseAddr("169.254.169.254"),
				}, nil
			},
		})
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
		_, err = client.Get("https://rebind.example.com/v1/models")
		if err == nil || !strings.Contains(err.Error(), "私网或保留 IP") {
			t.Fatalf("expected SSRF private IP rejection, got %v", err)
		}
	})

	// 2. NetworkModeProxy fails closed when no managed proxy is running.
	t.Run("proxy mode fails closed without active proxy", func(t *testing.T) {
		target, err := ParseAndValidateBaseURL("https://api.deepseek.com/anthropic")
		if err != nil {
			t.Fatal(err)
		}
		tr, _ := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: NetworkModeProxy,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return nil, false, errors.New("托管代理核心未运行")
			},
		})
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
		_, err = client.Get("https://api.deepseek.com/anthropic/v1/models")
		if err == nil || !strings.Contains(err.Error(), "强制经托管代理") {
			t.Fatalf("expected fail-closed proxy error, got %v", err)
		}
	})
}

func TestProbeDiscoveryRedirectsFallbackAndOriginScoping(t *testing.T) {
	// Mock local gateway supporting /v1/models + testing auth headers.
	var sawAuthHeader string
	var sawModelsPath string
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuthHeader = r.Header.Get("Authorization")
		if r.URL.Path == "/v1/models" {
			sawModelsPath = r.URL.Path
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"deepseek-reasoner"},{"id":"claude-sonnet-4-5"},{"id":"deepseek-reasoner"}]}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer gateway.Close()

	profile := t.TempDir()
	svc := New(Deps{Runtime: &testRuntime{profile: profile, origin: "http://localhost:17777"}})
	defer svc.Close()
	router := newTestRouter(svc)

	// 1. Draft probe with trailing /v1 must normalize to /v1/models (not /v1/v1/models) and return sorted deduped models.
	w := doJSON(t, router, http.MethodPost, "/api/providers/test", ProviderTestRequest{
		BaseURL:  gateway.URL + "/v1",
		APIKey:   "sk-draft-key-5555",
		AuthMode: AuthModeToken,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("draft test got %d: %s", w.Code, w.Body.String())
	}
	var res ProviderTestResponse
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || sawModelsPath != "/v1/models" || sawAuthHeader != "Bearer sk-draft-key-5555" {
		t.Fatalf("unexpected probe result: %+v (path=%q auth=%q)", res, sawModelsPath, sawAuthHeader)
	}
	if !slices.Equal(res.Models, []string{"claude-sonnet-4-5", "deepseek-reasoner"}) {
		t.Fatalf("expected sorted deduped models, got %v", res.Models)
	}
	if res.EffectiveRoute != "host_loopback" {
		t.Fatalf("expected host_loopback effective_route, got %q", res.EffectiveRoute)
	}

	// 2. Saved provider test persists last_test_ok & latency, and draft edit probe reuses key ONLY for same origin.
	created, err := svc.Create(ProviderUpsertRequest{
		PresetID: "magpie",
		Name:     "Magpie",
		BaseURL:  gateway.URL,
		APIKey:   "sk-saved-key-7777",
		AuthMode: AuthModeToken,
	})
	if err != nil {
		t.Fatal(err)
	}
	wSaved := doJSON(t, router, http.MethodPost, "/api/providers/"+created.Provider.ID+"/test", nil)
	if wSaved.Code != http.StatusOK {
		t.Fatalf("saved test got %d: %s", wSaved.Code, wSaved.Body.String())
	}
	listed := svc.List()
	if len(listed.Providers) != 1 || listed.Providers[0].LastTestOK == nil || !*listed.Providers[0].LastTestOK || listed.Providers[0].LastTestLatencyMs <= 0 {
		t.Fatalf("expected persisted test telemetry, got %+v", listed.Providers)
	}

	// Same-origin edit draft with empty key reuses stored key.
	sawAuthHeader = ""
	wSameOrigin := doJSON(t, router, http.MethodPost, "/api/providers/test", ProviderTestRequest{
		ProviderID: created.Provider.ID,
		BaseURL:    gateway.URL + "/v1",
	})
	if wSameOrigin.Code != http.StatusOK || sawAuthHeader != "Bearer sk-saved-key-7777" {
		t.Fatalf("expected same-origin draft probe to reuse stored key, got code=%d auth=%q", wSameOrigin.Code, sawAuthHeader)
	}

	// Different-origin edit draft must NOT leak stored key!
	var otherOriginAuth string
	otherGateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		otherOriginAuth = r.Header.Get("Authorization") + r.Header.Get("x-api-key")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"models":[{"id":"other-model"}]}`)
	}))
	defer otherGateway.Close()

	wDiffOrigin := doJSON(t, router, http.MethodPost, "/api/providers/test", ProviderTestRequest{
		ProviderID: created.Provider.ID,
		BaseURL:    otherGateway.URL,
	})
	if wDiffOrigin.Code != http.StatusOK {
		t.Fatalf("diff origin probe got %d: %s", wDiffOrigin.Code, wDiffOrigin.Body.String())
	}
	if otherOriginAuth != "" {
		t.Fatalf("stored API key leaked to different origin: %q", otherOriginAuth)
	}

	// 3. Cross-origin redirect must be blocked to prevent API key leakage.
	var redirectTargetHit atomic.Bool
	evilTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetHit.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer evilTarget.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilTarget.URL+"/steal", http.StatusFound)
	}))
	defer redirector.Close()

	wRedir := doJSON(t, router, http.MethodPost, "/api/providers/test", ProviderTestRequest{
		BaseURL:  redirector.URL,
		APIKey:   "sk-must-not-follow-redirect",
		AuthMode: AuthModeAPIKey,
	})
	var redirRes ProviderTestResponse
	_ = json.Unmarshal(wRedir.Body.Bytes(), &redirRes)
	if redirRes.OK || redirectTargetHit.Load() || !strings.Contains(redirRes.Message, "跨源重定向") {
		t.Fatalf("expected cross-origin redirect blocked without hitting target, got %+v hit=%v", redirRes, redirectTargetHit.Load())
	}
	if strings.Contains(redirRes.Message, "sk-must-not-follow-redirect") {
		t.Fatalf("secret leaked in redirect error message: %s", redirRes.Message)
	}

	// 4. Fallback to /v1/messages when /v1/models returns 404.
	var messagesHit bool
	messagesOnly := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" && r.Method == http.MethodPost {
			messagesHit = true
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"msg_1","type":"message"}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer messagesOnly.Close()

	wFallback := doJSON(t, router, http.MethodPost, "/api/providers/test", ProviderTestRequest{
		BaseURL: messagesOnly.URL,
		APIKey:  "sk-fallback-key",
		Model:   "glm-4.7",
	})
	var fbRes ProviderTestResponse
	_ = json.Unmarshal(wFallback.Body.Bytes(), &fbRes)
	if !fbRes.OK || !messagesHit {
		t.Fatalf("expected /v1/messages fallback success, got %+v hit=%v", fbRes, messagesHit)
	}
}

func TestActivationDeactivationDeleteAndBridgeLifecycle(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()

	profile := t.TempDir()
	rt := &testRuntime{profile: profile, origin: "http://localhost:17777"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)

	guest := &testGuest{}
	ideHost := &testIDEHost{activeAccountID: "default"}

	var tunnelMu sync.Mutex
	var tunnels []*fakeTunnelHandle
	tunnelStarter := func(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, error) {
		if guestPort != GuestBridgePort {
			t.Errorf("expected guestPort=%d, got %d", GuestBridgePort, guestPort)
		}
		if !strings.HasPrefix(hostAddr, "127.0.0.1:") {
			t.Errorf("expected loopback hostAddr, got %q", hostAddr)
		}
		h := newFakeTunnelHandle()
		tunnelMu.Lock()
		tunnels = append(tunnels, h)
		tunnelMu.Unlock()
		return h, nil
	}

	svc := New(Deps{
		Runtime:       rt,
		Guest:         guest,
		IDE:           ideHost,
		TunnelStarter: tunnelStarter,
	})
	defer svc.Close()
	router := newTestRouter(svc)

	const secretKey = "sk-local-magpie-secret-8888"
	created, err := svc.Create(ProviderUpsertRequest{
		PresetID:     "magpie",
		Name:         "Magpie 本机",
		BaseURL:      upstream.URL,
		APIKey:       secretKey,
		AuthMode:     AuthModeToken,
		DefaultModel: "claude-sonnet-4-5",
		OpusModel:    "claude-opus-4-5",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Activate provider.
	actW := doJSON(t, router, http.MethodPost, "/api/providers/"+created.Provider.ID+"/activate", nil)
	if actW.Code != http.StatusOK {
		t.Fatalf("activate got %d: %s", actW.Code, actW.Body.String())
	}
	var actResp ProviderActivateResponse
	if err := json.Unmarshal(actW.Body.Bytes(), &actResp); err != nil {
		t.Fatal(err)
	}
	if !actResp.OK || actResp.ActiveMode != ModeProvider || actResp.ActiveProviderID != created.Provider.ID || !actResp.BridgeRunning || !actResp.IDERestarted {
		t.Fatalf("unexpected activate response: %+v", actResp)
	}

	// Verify ActiveProvider exposes bridge token & isolated dir, NEVER raw upstream API key!
	activeInfo := svc.ActiveProvider()
	if !activeInfo.Active || activeInfo.Name != "Magpie 本机" || activeInfo.Model != "claude-sonnet-4-5" {
		t.Fatalf("unexpected ActiveProvider: %+v", activeInfo)
	}
	if activeInfo.Env["ANTHROPIC_BASE_URL"] != GuestBridgeBaseURL || activeInfo.Env["ANTHROPIC_AUTH_TOKEN"] == "" {
		t.Fatalf("expected guest env with bridge URL & token, got %+v", activeInfo.Env)
	}
	if activeInfo.Env["ANTHROPIC_AUTH_TOKEN"] == secretKey {
		t.Fatal("raw upstream secret key MUST NOT be used as guest bridge token")
	}

	// Verify guest sync runs over SSH stdin and NEVER leaks raw upstream APIKey or bridge_token into argv.
	bridgeTok := svc.Bridge().ActiveToken()
	guest.mu.Lock()
	if len(guest.sshArgs) == 0 {
		guest.mu.Unlock()
		t.Fatal("expected guest sync executed via SSHCommand stdin")
	}
	lastArgsJoined := strings.Join(guest.sshArgs[len(guest.sshArgs)-1], " ")
	guest.mu.Unlock()
	if strings.Contains(lastArgsJoined, secretKey) || strings.Contains(lastArgsJoined, base64.StdEncoding.EncodeToString([]byte(secretKey))) {
		t.Fatal("raw API key leaked into guest sync ssh argv")
	}
	if bridgeTok != "" && (strings.Contains(lastArgsJoined, bridgeTok) || strings.Contains(lastArgsJoined, base64.StdEncoding.EncodeToString([]byte(bridgeTok)))) {
		t.Fatal("bridge_token leaked into guest sync ssh argv")
	}
	if !strings.Contains(lastArgsJoined, "hasCompletedOnboarding") || !strings.Contains(lastArgsJoined, "hasTrustDialogAccepted") || !strings.Contains(lastArgsJoined, "customApiKeyResponses") || !strings.Contains(lastArgsJoined, "/etc/workbench/ide-account.env") {
		t.Fatalf("guest sync script missing expected onboarding/trust/env directives:\n%s", lastArgsJoined)
	}

	// 2. Editing active provider hot-reloads bridge while reusing active bridgeToken so live terminals keep working,
	// without spawning a duplicate SSH tunnel.
	prevTok := svc.Bridge().ActiveToken()
	updW := doJSON(t, router, http.MethodPut, "/api/providers/"+created.Provider.ID, ProviderUpsertRequest{
		Name:         "Magpie 本机 v2",
		BaseURL:      upstream.URL,
		DefaultModel: "claude-opus-4-5",
	})
	if updW.Code != http.StatusOK {
		t.Fatalf("update active got %d: %s", updW.Code, updW.Body.String())
	}
	var updResp ProviderMutationResponse
	_ = json.Unmarshal(updW.Body.Bytes(), &updResp)
	if !updResp.BridgeRestarted || svc.Bridge().ActiveToken() != prevTok {
		t.Fatalf("expected active provider update to reuse bridge token & reload, resp=%+v prev=%q cur=%q", updResp, prevTok, svc.Bridge().ActiveToken())
	}
	tunnelMu.Lock()
	if len(tunnels) != 1 {
		tunnelMu.Unlock()
		t.Fatalf("expected existing SSH tunnel reused on hot-reload, got %d tunnels", len(tunnels))
	}
	tunnelMu.Unlock()

	// 3. Deactivate stops bridge & tunnel and restores official IDE account env.
	deactW := doJSON(t, router, http.MethodPost, "/api/providers/deactivate", nil)
	if deactW.Code != http.StatusOK {
		t.Fatalf("deactivate got %d: %s", deactW.Code, deactW.Body.String())
	}
	var deactResp ProviderDeactivateResponse
	_ = json.Unmarshal(deactW.Body.Bytes(), &deactResp)
	if !deactResp.OK || deactResp.ActiveMode != ModeSubscription {
		t.Fatalf("unexpected deactivate response: %+v", deactResp)
	}
	if running, _ := svc.Bridge().Status(); running {
		t.Fatal("expected bridge stopped after deactivate")
	}
	tunnelMu.Lock()
	if !tunnels[0].closed.Load() {
		tunnelMu.Unlock()
		t.Fatal("expected SSH tunnel handle closed on deactivate")
	}
	tunnelMu.Unlock()
	ideHost.mu.Lock()
	if ideHost.restoreCount == 0 {
		ideHost.mu.Unlock()
		t.Fatal("expected IDE.RestoreAccountEnv called on deactivate")
	}
	ideHost.mu.Unlock()

	// 4. Re-activate then delete active provider -> automatically deactivates and restores subscription mode.
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	delW := doJSON(t, router, http.MethodDelete, "/api/providers/"+created.Provider.ID, nil)
	if delW.Code != http.StatusOK {
		t.Fatalf("delete active got %d: %s", delW.Code, delW.Body.String())
	}
	var delResp ProviderDeleteResponse
	_ = json.Unmarshal(delW.Body.Bytes(), &delResp)
	if !delResp.OK || !delResp.Deactivated || delResp.ActiveMode != ModeSubscription {
		t.Fatalf("expected active provider delete to deactivate cleanly, got %+v", delResp)
	}
	if svc.ActiveProvider().Active {
		t.Fatal("expected ActiveProvider().Active == false after deleting active provider")
	}
}

func TestSSHTunnelReadinessAndCleanShutdown(t *testing.T) {
	markerPath := filepath.Join(t.TempDir(), "eof-exit.txt")
	var capturedArgs []string
	var argsMu sync.Mutex

	guest := &testGuest{
		sshForwardFn: func(ctx context.Context, args ...string) *exec.Cmd {
			// Verify explicit anti-multiplexing, ExitOnForwardFailure, and -R flags are passed.
			joined := strings.Join(args, " ")
			for _, want := range []string{
				"ControlMaster=no",
				"ControlPersist=no",
				"ExitOnForwardFailure=yes",
				"-R 127.0.0.1:18970:127.0.0.1:",
				tunnelProcessMarker,
			} {
				if !strings.Contains(joined, want) {
					t.Errorf("ssh forwarding args missing %q: %v", want, args)
				}
			}
			argsMu.Lock()
			capturedArgs = append([]string(nil), args...)
			argsMu.Unlock()
			// Simulate remote ssh + cat >/dev/null taking 120ms after stdin EOF to flush channel close
			// and release port 18970. Premature SIGKILL would kill this before writing EOF_CLEAN_EXIT.
			script := "printf 'READY\\n'; cat >/dev/null; sleep 0.12; printf 'EOF_CLEAN_EXIT\\n' >> " + markerPath
			cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
			// Simulate sshCommandOptions injecting -q so we verify replaceQuietWithErrorLogLevel works.
			return cmd
		},
	}

	// Verify replaceQuietWithErrorLogLevel replaces -q with -o LogLevel=ERROR.
	rewritten := replaceQuietWithErrorLogLevel([]string{"/usr/bin/ssh", "-q", "-e", "none", "-R", "127.0.0.1:18970:127.0.0.1:9999"})
	if slices.Contains(rewritten, "-q") || !strings.Contains(strings.Join(rewritten, " "), "-o LogLevel=ERROR") {
		t.Fatalf("expected -q rewritten to -o LogLevel=ERROR, got %v", rewritten)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	bridge := newHostBridge(hostBridgeOptions{Guest: guest})
	defer bridge.Close()

	target, _ := ParseAndValidateBaseURL(upstream.URL)
	prov := StoredProvider{ID: "magpie-ssh01", BaseURL: target.NormalizedURL, TargetKind: TargetKindLoopback, NetworkMode: NetworkModeDirect, AuthMode: AuthModeToken}

	// Run 3 consecutive activate -> deactivate cycles to verify clean EOF teardown & immediate re-activation.
	for cycle := 1; cycle <= 3; cycle++ {
		if err := bridge.Configure(context.Background(), prov, target, core.RandomToken(), true); err != nil {
			t.Fatalf("cycle %d: expected SSH tunnel startup to become ready cleanly, got %v", cycle, err)
		}
		if running, errStr := bridge.Status(); !running || errStr != "" {
			t.Fatalf("cycle %d: expected bridge running=true err='', got running=%v err=%q", cycle, running, errStr)
		}

		done := make(chan struct{})
		go func() {
			bridge.Stop()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(4 * time.Second):
			t.Fatalf("cycle %d: bridge.Stop() deadlocked waiting for SSH tunnel handle", cycle)
		}
	}

	// All 3 cycles must have exited gracefully via stdin EOF (not SIGKILL).
	rawMarker, err := os.ReadFile(markerPath)
	if err != nil {
		t.Fatalf("expected graceful EOF marker file written, got %v", err)
	}
	if count := strings.Count(string(rawMarker), "EOF_CLEAN_EXIT"); count != 3 {
		t.Fatalf("expected 3 graceful EOF exits (not premature SIGKILL), got %d (%q)", count, string(rawMarker))
	}
	argsMu.Lock()
	if len(capturedArgs) == 0 {
		argsMu.Unlock()
		t.Fatal("expected SSHCommandWithForwarding invoked")
	}
	argsMu.Unlock()
}

func TestSSHTunnelCloseFallsBackWhenPeerIgnoresEOF(t *testing.T) {
	cmdCtx, cmdCancel := context.WithCancel(context.Background())
	// Process ignores stdin EOF and traps INT so Close must fall back cleanly to cancel/kill.
	cmd := exec.CommandContext(cmdCtx, "/bin/sh", "-c", "trap '' INT; exec sleep 30")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cmdCancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		cmdCancel()
		t.Fatal(err)
	}
	h := &sshTunnelHandle{
		cancel:          cmdCancel,
		proc:            cmd.Process,
		stdin:           stdin,
		done:            make(chan struct{}),
		gracefulTimeout: 120 * time.Millisecond,
	}
	go func() {
		h.waitErr = cmd.Wait()
		close(h.done)
	}()

	start := time.Now()
	_ = h.Close()
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("expected fallback Close within 3s, took %v", elapsed)
	}
}

func TestSecurityHardeningIPsShorthandsSameOriginAndManagedProxyPorts(t *testing.T) {
	// 1. IsPublicIP rejects reserved IPv4/IPv6 ranges (NAT64, ::/96, 6to4, Teredo, TEST-NET, Class E).
	for _, blocked := range []string{
		"::127.0.0.1",
		"64:ff9b::127.0.0.1",
		"64:ff9b:1::10.0.0.1",
		"2002:7f00:0001::",
		"2001::1",
		"100::1",
		"2001:db8::1",
		"240.0.0.1",
		"192.0.0.1",
		"192.0.2.1",
		"198.51.100.1",
		"203.0.113.1",
	} {
		if IsPublicIP(netip.MustParseAddr(blocked)) {
			t.Fatalf("expected reserved IP %q rejected by IsPublicIP", blocked)
		}
	}
	for _, allowed := range []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"} {
		if !IsPublicIP(netip.MustParseAddr(allowed)) {
			t.Fatalf("expected public IP %q accepted by IsPublicIP", allowed)
		}
	}

	// 2. Non-standard IP shorthands rejected by ParseAndValidateBaseURL.
	for _, bad := range []string{
		"https://127.1:17777",
		"https://127.0.1/v1",
		"https://0177.0.0.1/v1",
		"https://0x7f.1/v1",
		"https://2130706433/v1",
	} {
		if _, err := ParseAndValidateBaseURL(bad); err == nil {
			t.Fatalf("expected ambiguous shorthand URL %q rejected", bad)
		}
	}

	// 3. SameOrigin rejects URLs containing userinfo credentials.
	if SameOrigin("https://user:pass@api.deepseek.com/v1", "https://api.deepseek.com/v1") {
		t.Fatal("SameOrigin must reject userinfo")
	}
	if SameOrigin("https://api.deepseek.com/v1", "https://u@api.deepseek.com/v1") {
		t.Fatal("SameOrigin must reject userinfo on second URL")
	}

	// 4. forbiddenLoopbackPorts includes managedproxy main & dedicated listener ports.
	profile := t.TempDir()
	mpStore := managedproxy.Store{
		Version: 1,
		Port:    17896,
		Auth:    strings.Repeat("a", 48),
		Sources: []managedproxy.Source{},
		Listeners: []managedproxy.DedicatedListener{
			{ID: "acct-1", Port: 17901, Auth: strings.Repeat("b", 48)},
		},
	}
	if err := mpStore.Save(profile); err != nil {
		t.Fatal(err)
	}
	rt := &testRuntime{profile: profile, origin: "http://localhost:17777"}
	svc := New(Deps{Runtime: rt, IDEOrigin: "http://localhost:17788"})
	defer svc.Close()

	forbidden := svc.forbiddenLoopbackPorts()
	for _, port := range []int{17777, 17788, 17896, 17901} {
		if !slices.Contains(forbidden, port) {
			t.Fatalf("expected port %d in forbiddenLoopbackPorts, got %v", port, forbidden)
		}
	}
	if _, err := svc.Create(ProviderUpsertRequest{
		Name:    "Mihomo SSRF",
		BaseURL: "http://127.0.0.1:17896",
	}); err == nil {
		t.Fatal("expected managedproxy port blocked on provider creation")
	}

	// 5. Direct mode (and Auto fallback without proxy) blocks DNS rebinding to NAT64/reserved IPs;
	//    Proxy / Auto with active managed proxy skips host plaintext DNS lookup (preventing DNS leaks
	//    and Clash/Surge Fake-IP 198.18.0.0/15 false blocks) while still blocking literal private IPs.
	for _, mode := range []string{NetworkModeDirect, NetworkModeAuto} {
		target, err := ParseAndValidateBaseURL("https://rebind-direct.example.com")
		if err != nil {
			t.Fatal(err)
		}
		tr, _ := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: mode,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return nil, false, nil
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("64:ff9b::127.0.0.1")}, nil
			},
		})
		defer tr.CloseIdleConnections()
		if tr.MaxConnsPerHost != maxBridgeConnsPerHost {
			t.Fatalf("expected MaxConnsPerHost=%d, got %d", maxBridgeConnsPerHost, tr.MaxConnsPerHost)
		}
		client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
		_, err = client.Get("https://rebind-direct.example.com/v1/models")
		if err == nil || !strings.Contains(err.Error(), "私网或保留 IP") {
			t.Fatalf("mode=%s expected SSRF rejection on direct dial, got %v", mode, err)
		}
	}

	// Managed proxy path must NOT invoke host IPLookup (avoids host DNS leak & Fake-IP false blocks).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, accErr := ln.Accept()
			if accErr != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	fakeProxyURL, _ := url.Parse("socks5://" + ln.Addr().String())
	for _, mode := range []string{NetworkModeProxy, NetworkModeAuto} {
		target, err := ParseAndValidateBaseURL("https://fakeip-safe.example.com")
		if err != nil {
			t.Fatal(err)
		}
		lookupCalls := 0
		tr, routeGetter := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: mode,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return fakeProxyURL, true, nil
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				lookupCalls++
				// Would trigger false block if host lookup ran (Clash/Surge TUN Fake-IP).
				return []netip.Addr{netip.MustParseAddr("198.18.0.42")}, nil
			},
		})
		defer tr.CloseIdleConnections()
		_, dialErr := tr.DialContext(context.Background(), "tcp", "fakeip-safe.example.com:443")
		if lookupCalls != 0 {
			t.Fatalf("mode=%s must NOT call host IPLookup when routing via managed proxy, called %d times", mode, lookupCalls)
		}
		if routeGetter() != "proxy" {
			t.Fatalf("mode=%s expected route=proxy, got %q (dialErr=%v)", mode, routeGetter(), dialErr)
		}
		if dialErr != nil && strings.Contains(dialErr.Error(), "安全拦截") {
			t.Fatalf("mode=%s must not false-block domain via host DNS when proxying: %v", mode, dialErr)
		}
	}
}

func TestBridgeLimitsScrubTokenAndEnsureTunnelTimeoutStopsSupervisor(t *testing.T) {
	// 1. Verify ensureTunnel cancels & joins superviseTunnel on ctx.Done() without goroutine leak.
	supervisorCtxDone := make(chan struct{})
	bridge := newHostBridge(hostBridgeOptions{
		TunnelStarter: func(ctx context.Context, _ int, _ string) (TunnelHandle, error) {
			<-ctx.Done()
			close(supervisorCtxDone)
			return nil, ctx.Err()
		},
	})
	defer bridge.Close()

	target, _ := ParseAndValidateBaseURL("http://127.0.0.1:19999")
	prov := StoredProvider{ID: "magpie-timeout", BaseURL: target.NormalizedURL, TargetKind: TargetKindLoopback, NetworkMode: NetworkModeDirect, AuthMode: AuthModeToken}
	shortCtx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	err := bridge.Configure(shortCtx, prov, target, "tok-super-secret-xyz", true)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
	select {
	case <-supervisorCtxDone:
	case <-time.After(2 * time.Second):
		t.Fatal("superviseTunnel goroutine leaked after ensureTunnel ctx timeout")
	}

	// 2. Verify MaxHeaderBytes configured on HostBridge HTTP server and bridgeToken scrubbed on error.
	bridge.mu.Lock()
	maxHdr := bridge.server.MaxHeaderBytes
	bridge.mu.Unlock()
	if maxHdr != maxBridgeHeaderBytes {
		t.Fatalf("expected MaxHeaderBytes=%d, got %d", maxBridgeHeaderBytes, maxHdr)
	}

	const leakToken = "bridge-tok-should-never-leak-9999"
	const leakKey = "sk-upstream-should-never-leak-9999"
	errBridge := newHostBridge(hostBridgeOptions{})
	defer errBridge.Close()
	deadTarget, _ := ParseAndValidateBaseURL("http://127.0.0.1:1")
	errProv := StoredProvider{
		ID:          "scrub-test",
		BaseURL:     deadTarget.NormalizedURL,
		APIKey:      leakKey,
		TargetKind:  TargetKindLoopback,
		NetworkMode: NetworkModeDirect,
		AuthMode:    AuthModeToken,
	}
	if err := errBridge.Configure(context.Background(), errProv, deadTarget, leakToken, false); err != nil {
		t.Fatal(err)
	}
	// Inject a transport error that echoes both apiKey and bridgeToken to verify ErrorHandler scrubs both.
	cfg := errBridge.active.Load()
	cfg.proxy.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("upstream failed with " + leakKey + " and " + leakToken)
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/v1/messages", strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer "+leakToken)
	errBridge.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), leakKey) || strings.Contains(rec.Body.String(), leakToken) {
		t.Fatalf("secret leaked in bridge error body: %s", rec.Body.String())
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type testWaitableIDEHost struct {
	testIDEHost
	waitCount atomic.Int32
}

func (h *testWaitableIDEHost) WaitForHealthz(context.Context, time.Duration) bool {
	h.waitCount.Add(1)
	return true
}

func TestProviderLifecycleUpdateExtraEnvPreservationRollbacksAndLoadValidation(t *testing.T) {
	// 1. loadStoreState re-validates tampered ExtraEnv & model fields on disk.
	profile := t.TempDir()
	tampered := StoreState{
		Version: storeSchemaVersion,
		Providers: []StoredProvider{{
			ID:           "tampered-1",
			Name:         "Tampered",
			BaseURL:      "https://api.deepseek.com/anthropic",
			AuthMode:     AuthModeToken,
			NetworkMode:  NetworkModeAuto,
			DefaultModel: "bad'model",
			OpusModel:    "valid-opus",
			ExtraEnv: map[string]string{
				"API_TIMEOUT_MS":      "60000",
				"LD_PRELOAD":          "/evil.so",
				"MAX_THINKING_TOKENS": "100'$(id)",
			},
		}},
	}
	if err := saveStoreState(profile, tampered); err != nil {
		t.Fatal(err)
	}
	loaded := loadStoreState(profile)
	if len(loaded.Providers) != 1 {
		t.Fatalf("expected 1 loaded provider, got %d", len(loaded.Providers))
	}
	lp := loaded.Providers[0]
	if lp.DefaultModel != "" || lp.OpusModel != "valid-opus" {
		t.Fatalf("expected invalid model stripped and valid kept, got default=%q opus=%q", lp.DefaultModel, lp.OpusModel)
	}
	if lp.ExtraEnv["API_TIMEOUT_MS"] != "60000" || lp.ExtraEnv["LD_PRELOAD"] != "" || lp.ExtraEnv["MAX_THINKING_TOKENS"] != "" {
		t.Fatalf("unexpected sanitized ExtraEnv: %+v", lp.ExtraEnv)
	}

	// 2. Update preserves ExtraEnv when req.ExtraEnv == nil, rolls back HostBridge on sync failure,
	//    calls WaitForHealthz after ws-ide restart, and StopBridgeAndResetSync tears everything down.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:17777"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)
	var failSync atomic.Bool
	guest := &testGuest{
		sshCmdFn: func(ctx context.Context, _ ...string) *exec.Cmd {
			if failSync.Load() {
				return exec.CommandContext(ctx, "/bin/sh", "-c", "echo sync-boom >&2; exit 1")
			}
			return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; printf 'IDE_RESTARTED=1\\n'")
		},
	}
	ideHost := &testWaitableIDEHost{}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		IDE:     ideHost,
		TunnelStarter: func(context.Context, int, string) (TunnelHandle, error) {
			return newFakeTunnelHandle(), nil
		},
	})
	defer svc.Close()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:         "Local GW",
		BaseURL:      upstream.URL,
		DefaultModel: "model-v1",
		ExtraEnv:     map[string]string{"API_TIMEOUT_MS": "90000"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	if ideHost.waitCount.Load() != 1 {
		t.Fatalf("expected WaitForHealthz called once on Activate, got %d", ideHost.waitCount.Load())
	}

	// Update with ExtraEnv == nil must preserve API_TIMEOUT_MS=90000.
	upd, err := svc.Update(context.Background(), created.Provider.ID, ProviderUpsertRequest{
		Name:         "Local GW v2",
		BaseURL:      upstream.URL,
		DefaultModel: "model-v2",
	})
	if err != nil {
		t.Fatal(err)
	}
	if upd.Provider.ExtraEnv["API_TIMEOUT_MS"] != "90000" {
		t.Fatalf("expected ExtraEnv preserved when req.ExtraEnv==nil, got %+v", upd.Provider.ExtraEnv)
	}

	// When sync fails during hot-reload, HostBridge rolls back to previous working config.
	prevTok := svc.Bridge().ActiveToken()
	prevAuthMode := svc.Bridge().active.Load().authMode
	failSync.Store(true)
	if _, err := svc.Update(context.Background(), created.Provider.ID, ProviderUpsertRequest{
		Name:     "Local GW v3",
		BaseURL:  upstream.URL,
		AuthMode: AuthModeAPIKey,
	}); err == nil {
		t.Fatal("expected Update to fail when guest sync fails")
	}
	if svc.Bridge().ActiveToken() != prevTok || svc.Bridge().active.Load().authMode != prevAuthMode {
		t.Fatalf("expected HostBridge rolled back on sync failure, got tok=%q authMode=%q", svc.Bridge().ActiveToken(), svc.Bridge().active.Load().authMode)
	}
	failSync.Store(false)

	// StopBridgeAndResetSync tears down bridge listener + tunnel and clears sync tracking.
	svc.StopBridgeAndResetSync()
	if running, _ := svc.Bridge().Status(); running || svc.Bridge().HostAddr() != "" {
		t.Fatalf("expected bridge fully stopped after StopBridgeAndResetSync, running=%v addr=%q", running, svc.Bridge().HostAddr())
	}

	// 3. Activate rolls back HostBridge & restores guest env if saveStoreState fails.
	rbProfile := t.TempDir()
	rbRT := &testRuntime{profile: rbProfile, origin: "http://localhost:17777"}
	rbRT.vmRunning.Store(true)
	rbRT.ready.Store(true)
	rbIDE := &testWaitableIDEHost{}
	rbSvc := New(Deps{
		Runtime: rbRT,
		Guest:   &testGuest{},
		IDE:     rbIDE,
		TunnelStarter: func(context.Context, int, string) (TunnelHandle, error) {
			return newFakeTunnelHandle(), nil
		},
	})
	defer rbSvc.Close()

	rbCreated, err := rbSvc.Create(ProviderUpsertRequest{
		Name:    "Rollback Test",
		BaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Replace claude-providers.json with a directory so subsequent saveStoreState fails.
	storePath := filepath.Join(rbProfile, storeFileName)
	if err := os.Remove(storePath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(storePath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := rbSvc.Activate(context.Background(), rbCreated.Provider.ID); err == nil {
		t.Fatal("expected Activate to fail when saveStoreState fails")
	}
	if running, _ := rbSvc.Bridge().Status(); running || rbSvc.Bridge().HostAddr() != "" {
		t.Fatalf("expected HostBridge rolled back after Activate save failure, running=%v addr=%q", running, rbSvc.Bridge().HostAddr())
	}
	rbIDE.mu.Lock()
	restored := rbIDE.restoreCount
	rbIDE.mu.Unlock()
	if restored == 0 {
		t.Fatal("expected guest account env restored after Activate save failure")
	}
}

func TestGuestSyncProviderPythonPreTrustAndShlexQuoting(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	fakeHome := t.TempDir()
	wsDir := filepath.Join(fakeHome, "Workspace")
	projDir := filepath.Join(fakeHome, "Projects", "demo-app")
	_ = os.MkdirAll(wsDir, 0o755)
	_ = os.MkdirAll(projDir, 0o755)

	payload, _ := json.Marshal(map[string]any{
		"provider_id":   "magpie-test01",
		"config_subdir": ".local/share/workbench/claude-providers/magpie-test01/config",
		"bridge_token":  "bridge-token-1234567890abcdef",
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":   GuestBridgeBaseURL,
			"ANTHROPIC_AUTH_TOKEN": "bridge-token-1234567890abcdef",
			"ANTHROPIC_MODEL":      "claude-sonnet-4-5",
		},
		"managed_keys": managedGuestEnvKeyList(),
	})
	cmd := exec.Command("python3", "-I", "-c", guestSyncProviderPython)
	cmd.Env = append(os.Environ(), "HOME="+fakeHome)
	cmd.Stdin = bytes.NewReader(payload)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guestSyncProviderPython failed: %v\n%s", err, string(out))
	}
	envTmp := strings.TrimSpace(string(out))
	t.Cleanup(func() { _ = os.Remove(envTmp) })

	claudeJSONPath := filepath.Join(fakeHome, ".local/share/workbench/claude-providers/magpie-test01/config/.claude.json")
	rawJSON, err := os.ReadFile(claudeJSONPath)
	if err != nil {
		t.Fatalf("read .claude.json: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rawJSON, &parsed); err != nil {
		t.Fatal(err)
	}
	projects, _ := parsed["projects"].(map[string]any)
	for _, dir := range []string{wsDir, projDir} {
		entry, _ := projects[dir].(map[string]any)
		if entry == nil || entry["hasTrustDialogAccepted"] != true {
			t.Fatalf("expected %q pre-trusted in .claude.json, got %+v", dir, projects)
		}
	}

	// Single quote in env value must be rejected by guestSyncProviderPython.
	badPayload, _ := json.Marshal(map[string]any{
		"provider_id":   "magpie-test01",
		"config_subdir": ".local/share/workbench/claude-providers/magpie-test01/config",
		"bridge_token":  "tok",
		"env":           map[string]string{"ANTHROPIC_MODEL": "bad'quote"},
		"managed_keys":  managedGuestEnvKeyList(),
	})
	badCmd := exec.Command("python3", "-I", "-c", guestSyncProviderPython)
	badCmd.Env = append(os.Environ(), "HOME="+fakeHome)
	badCmd.Stdin = bytes.NewReader(badPayload)
	if out, err := badCmd.CombinedOutput(); err == nil {
		t.Fatalf("expected single quote rejected by guestSyncProviderPython, got success: %s", string(out))
	}
}

type blockingTunnelHandle struct {
	dropCh chan struct{}
	once   sync.Once
}

func (h *blockingTunnelHandle) drop() {
	h.once.Do(func() { close(h.dropCh) })
}
func (h *blockingTunnelHandle) Wait() error {
	<-h.dropCh
	return errors.New("simulated sleep disconnect")
}
func (h *blockingTunnelHandle) Close() error {
	h.drop()
	return nil
}

func TestBridgeRespectsNetworkPausedAndOfflineProxyWarning(t *testing.T) {
	paused := true
	target, err := ParseAndValidateBaseURL("https://api.example.com")
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{NetworkModeProxy, NetworkModeAuto, NetworkModeDirect} {
		tr, _ := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: mode,
			NetworkPaused: func() bool {
				return paused
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			},
		})
		_, dialErr := tr.DialContext(context.Background(), "tcp", "api.example.com:443")
		if dialErr == nil || !strings.Contains(dialErr.Error(), "外网已暂停") {
			t.Fatalf("mode=%s expected NetworkPaused rejection, got %v", mode, dialErr)
		}
	}

	// Offline activation of a proxy-mode cloud provider returns ProxyOffline + Warning.
	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:8080"}
	svc := New(Deps{
		Runtime: rt,
		ProxyResolver: func(context.Context) (*url.URL, bool, error) {
			return nil, false, errors.New("尚未配置托管代理")
		},
	})
	defer svc.Close()
	created, err := svc.Create(ProviderUpsertRequest{
		Name:        "Cloud Proxy Only",
		BaseURL:     "https://api.example.com",
		NetworkMode: NetworkModeProxy,
	})
	if err != nil {
		t.Fatal(err)
	}
	act, err := svc.Activate(context.Background(), created.Provider.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !act.ProxyOffline || act.Warning == "" {
		t.Fatalf("expected offline proxy warning on Activate, got %+v", act)
	}
}

func TestTransientTunnelDropReusesTokenAndSubscriptionReconcilesStaleProvider(t *testing.T) {
	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:8080"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)

	guest := &testGuest{}
	ideHost := &testIDEHost{}
	var startCount atomic.Int32
	firstHandle := &blockingTunnelHandle{dropCh: make(chan struct{})}
	secondHandle := &blockingTunnelHandle{dropCh: make(chan struct{})}
	reconnected := make(chan struct{})

	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		IDE:     ideHost,
		TunnelStarter: func(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, error) {
			n := startCount.Add(1)
			if n == 1 {
				return firstHandle, nil
			}
			select {
			case <-reconnected:
			default:
				close(reconnected)
			}
			return secondHandle, nil
		},
	})
	defer svc.Close()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:    "Local Magpie",
		BaseURL: "http://127.0.0.1:3425",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	origToken := svc.Bridge().ActiveToken()
	guest.mu.Lock()
	syncCountBefore := len(guest.sshArgs)
	guest.mu.Unlock()

	// Simulate transient SSH tunnel drop (e.g. macOS sleep/wake).
	firstHandle.drop()
	// While supervisor is reconnecting, EnsureActiveBridge must NOT rotate token or re-sync/restart ws-ide.
	if err := svc.EnsureActiveBridge(context.Background()); err != nil {
		t.Fatalf("EnsureActiveBridge during supervised reconnect failed: %v", err)
	}
	if got := svc.Bridge().ActiveToken(); got != origToken {
		t.Fatalf("bridge token rotated on transient drop: got %q want %q", got, origToken)
	}
	guest.mu.Lock()
	syncCountAfter := len(guest.sshArgs)
	guest.mu.Unlock()
	if syncCountAfter != syncCountBefore {
		t.Fatalf("transient tunnel drop unexpectedly re-synced guest / restarted ws-ide: before=%d after=%d", syncCountBefore, syncCountAfter)
	}

	// Wait for supervisor's own reconnect.
	select {
	case <-reconnected:
	case <-time.After(3 * time.Second):
		t.Fatal("supervisor did not automatically reconnect tunnel")
	}

	// Test ModeSubscription stale guest provider reconciliation.
	rt.vmRunning.Store(false)
	if _, err := svc.Deactivate(context.Background()); err != nil {
		t.Fatal(err)
	}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)
	guest.mu.Lock()
	guest.controlFn = func(ctx context.Context, script, source string) ([]byte, error) {
		if strings.Contains(script, "STALE_PROVIDER=1") {
			return []byte("STALE_PROVIDER=1\n"), nil
		}
		return []byte(""), nil
	}
	guest.mu.Unlock()
	svc.reconcileSubscriptionGuestState(context.Background())
	ideHost.mu.Lock()
	restored := ideHost.restoreCount
	ideHost.mu.Unlock()
	if restored == 0 {
		t.Fatal("expected reconcileSubscriptionGuestState to restore official account env when stale IDE_PROVIDER_ID found")
	}
}

func TestBridgeRejectsUpgradeDisallowedMethodsSanitizesLogPathAndProxyDNSFailClosed(t *testing.T) {
	upstreamHit := atomic.Int32{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHit.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	bridge := newHostBridge(hostBridgeOptions{})
	defer bridge.Close()
	target, err := ParseAndValidateBaseURL(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	prov := StoredProvider{
		ID:          "sec-bridge",
		BaseURL:     target.NormalizedURL,
		TargetKind:  TargetKindLoopback,
		NetworkMode: NetworkModeDirect,
		AuthMode:    AuthModeToken,
		APIKey:      "sk-real-secret-999",
	}
	const tok = "ephemeral-bridge-token-123"
	if err := bridge.Configure(context.Background(), prov, target, tok, false); err != nil {
		t.Fatal(err)
	}

	// 1. WebSocket Upgrade must be rejected with 403 before reaching upstream.
	reqUpgrade := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/v1/messages", nil)
	reqUpgrade.Header.Set("Authorization", "Bearer "+tok)
	reqUpgrade.Header.Set("Connection", "keep-alive, Upgrade")
	reqUpgrade.Header.Set("Upgrade", "websocket")
	reqUpgrade.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	reqUpgrade.Header.Set("Sec-WebSocket-Version", "13")
	wUp := httptest.NewRecorder()
	bridge.ServeHTTP(wUp, reqUpgrade)
	if wUp.Code != http.StatusForbidden {
		t.Fatalf("expected 403 rejecting WebSocket upgrade, got %d body=%s", wUp.Code, wUp.Body.String())
	}

	// 2. Disallowed HTTP methods must be rejected with 405.
	for _, method := range []string{http.MethodPut, http.MethodPatch, http.MethodOptions, http.MethodTrace} {
		req := httptest.NewRequest(method, "http://127.0.0.1/v1/messages", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		bridge.ServeHTTP(w, req)
		if w.Code != http.StatusMethodNotAllowed {
			t.Fatalf("method %s got %d, want 405", method, w.Code)
		}
	}
	if upstreamHit.Load() != 0 {
		t.Fatalf("blocked requests unexpectedly reached upstream %d times", upstreamHit.Load())
	}

	// 3. Allowed POST still reaches upstream cleanly.
	reqOK := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/v1/messages", strings.NewReader(`{}`))
	reqOK.Header.Set("Authorization", "Bearer "+tok)
	wOK := httptest.NewRecorder()
	bridge.ServeHTTP(wOK, reqOK)
	if wOK.Code != http.StatusOK || upstreamHit.Load() != 1 {
		t.Fatalf("allowed POST failed: status=%d hits=%d", wOK.Code, upstreamHit.Load())
	}

	// 4. sanitizeBridgeLogPath scrubs dynamic tenant/key segments while keeping static templates.
	if got := sanitizeBridgeLogPath("/tenant-secret-key-xyz/v1/messages/msg_12345"); got != "/:segment/v1/messages/:segment" {
		t.Fatalf("sanitizeBridgeLogPath leaked dynamic segments: %q", got)
	}
	if got := sanitizeBridgeLogPath("/api/anthropic/v1/messages/count_tokens"); got != "/api/anthropic/v1/messages/count_tokens" {
		t.Fatalf("sanitizeBridgeLogPath altered static path: %q", got)
	}

	// 5. Proxy mode must NOT fail on host DNS failure (DNS is resolved remotely by Mihomo #CAGE DoH),
	//    while static private literal IPs and local domains are still blocked before touching the proxy.
	cloudTarget, err := ParseAndValidateBaseURL("https://internal-only.example.com")
	if err != nil {
		t.Fatal(err)
	}
	dummyProxyLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer dummyProxyLn.Close()
	go func() {
		for {
			conn, accErr := dummyProxyLn.Accept()
			if accErr != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	dummyProxyURL, _ := url.Parse("socks5://" + dummyProxyLn.Addr().String())
	for _, mode := range []string{NetworkModeProxy, NetworkModeAuto} {
		hostLookups := 0
		tr, routeGetter := buildUpstreamTransport(transportOptions{
			Target:      cloudTarget,
			NetworkMode: mode,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return dummyProxyURL, true, nil
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				hostLookups++
				return nil, errors.New("host dns unavailable / polluted")
			},
		})
		_, dialErr := tr.DialContext(context.Background(), "tcp", "internal-only.example.com:443")
		if hostLookups != 0 {
			t.Fatalf("mode=%s leaked host DNS lookup (%d calls) on proxied request", mode, hostLookups)
		}
		if routeGetter() != "proxy" {
			t.Fatalf("mode=%s expected proxy route, got %q (err=%v)", mode, routeGetter(), dialErr)
		}
		if dialErr != nil && strings.Contains(dialErr.Error(), "安全拦截") {
			t.Fatalf("mode=%s unexpectedly blocked proxied domain on host DNS error: %v", mode, dialErr)
		}
	}
	// Static literal private IP and local domain remain blocked even in proxy mode.
	for _, blocked := range []struct {
		rawURL string
		addr   string
	}{
		{"https://198.18.0.1", "198.18.0.1:443"},
		{"https://service.local", "service.local:443"},
	} {
		u, _ := url.Parse(blocked.rawURL)
		tr, routeGetter := buildUpstreamTransport(transportOptions{
			Target: ParsedTarget{
				URL:  u,
				Kind: TargetKindCloud,
				Port: 443,
			},
			NetworkMode: NetworkModeProxy,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return dummyProxyURL, true, nil
			},
		})
		_, dialErr := tr.DialContext(context.Background(), "tcp", blocked.addr)
		if dialErr == nil || !strings.Contains(dialErr.Error(), "安全拦截") {
			t.Fatalf("target=%s expected static SSRF block in proxy mode, got %v", blocked.rawURL, dialErr)
		}
		if routeGetter() != "" {
			t.Fatalf("target=%s must not dial proxy after static block, got route %q", blocked.rawURL, routeGetter())
		}
	}
	// Direct mode still fails closed on DNS lookup error.
	directTr, _ := buildUpstreamTransport(transportOptions{
		Target:      cloudTarget,
		NetworkMode: NetworkModeDirect,
		IPLookup: func(context.Context, string) ([]netip.Addr, error) {
			return nil, errors.New("no such host")
		},
	})
	if _, directErr := directTr.DialContext(context.Background(), "tcp", "internal-only.example.com:443"); directErr == nil || !strings.Contains(directErr.Error(), "无法解析接口域名") {
		t.Fatalf("direct mode expected DNS failure rejection, got %v", directErr)
	}
}

func TestForbiddenLoopbackPortsIncludeDesktopEntryAndLimaSSHAndProbeReturnsCleanChinese(t *testing.T) {
	profile := t.TempDir()
	// Seed desktop-entry/control.json and a Lima instance ssh.config + lima.yaml.
	desktopDir := filepath.Join(profile, "desktop-entry")
	if err := os.MkdirAll(desktopDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(desktopDir, "control.json"), core.ControlFile{
		Port:    18111,
		IDEPort: 18112,
	}); err != nil {
		t.Fatal(err)
	}
	limaInstDir := filepath.Join(profile, "state", "lima", "cage-default")
	if err := os.MkdirAll(limaInstDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(limaInstDir, "ssh.config"), []byte("Host lima\n  Port 52222\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(limaInstDir, "lima.yaml"), []byte("ssh:\n  localPort: 52223\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	svc := New(Deps{Runtime: &testRuntime{profile: profile, origin: "http://localhost:17777"}})
	defer svc.Close()

	for _, port := range []string{"18111", "18112", "52222", "52223"} {
		if _, err := svc.Create(ProviderUpsertRequest{
			Name:    "Blocked " + port,
			BaseURL: "http://127.0.0.1:" + port,
		}); err == nil {
			t.Fatalf("expected internal port %s rejected by forbiddenLoopbackPorts", port)
		}
	}

	// Probe against closed loopback port must emit clean Chinese message without raw "dial tcp" English.
	closedSrv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closedSrv.URL
	closedSrv.Close()

	res, err := svc.TestDraft(context.Background(), ProviderTestRequest{
		BaseURL: closedURL,
		APIKey:  "volc-custom-secret-key-987654",
	})
	if err != nil {
		t.Fatalf("TestDraft returned unexpected transport err: %v", err)
	}
	if res.OK {
		t.Fatalf("expected probe to fail on closed server: %+v", res)
	}
	for _, rawMarker := range []string{"dial tcp", "connection refused", "connect:", "volc-custom-secret-key-987654"} {
		if strings.Contains(res.Message, rawMarker) {
			t.Fatalf("probe error leaked raw English/secret %q: %s", rawMarker, res.Message)
		}
	}
	if !strings.Contains(res.Message, "连接失败：") {
		t.Fatalf("expected clean Chinese probe failure message, got %q", res.Message)
	}
}

func TestHotReloadFailureConvergesReconcileResetsAndGuestEnvPermissions0640(t *testing.T) {
	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:8080"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)

	var failNextSync atomic.Bool
	guest := &testGuest{}
	guest.sshCmdFn = func(ctx context.Context, args ...string) *exec.Cmd {
		if failNextSync.Load() {
			return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; exit 1")
		}
		return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; printf 'IDE_RESTARTED=1\\n'")
	}
	ideHost := &testIDEHost{}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		IDE:     ideHost,
		TunnelStarter: func(ctx context.Context, _ int, _ string) (TunnelHandle, error) {
			return &blockingTunnelHandle{dropCh: make(chan struct{})}, nil
		},
	})
	defer svc.Close()

	// Seed subscriptionReconciled=true as if VM booted in subscription mode first.
	svc.mu.Lock()
	svc.subscriptionReconciled = true
	svc.mu.Unlock()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:         "Custom Box",
		BaseURL:      "http://127.0.0.1:3425",
		APIKey:       "nonstandard-volc-key-12345678",
		DefaultModel: "model-v1",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Saved provider secret must be scrubbed by diagnostics.Redact immediately.
	if redacted := diagnostics.Redact("err nonstandard-volc-key-12345678"); strings.Contains(redacted, "nonstandard-volc-key-12345678") {
		t.Fatalf("saved provider key was not registered with diagnostics.Redact: %q", redacted)
	}

	// Activate while VM is running -> must reset subscriptionReconciled=false and install 0640 root env file.
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	subAfterAct := svc.subscriptionReconciled
	svc.mu.Unlock()
	if subAfterAct {
		t.Fatal("Activate in running VM did not reset subscriptionReconciled=false")
	}
	guest.mu.Lock()
	lastSSH := strings.Join(guest.sshArgs[len(guest.sshArgs)-1], " ")
	guest.mu.Unlock()
	for _, want := range []string{
		`sudo mktemp /etc/workbench/.ide-account.env.XXXXXX`,
		`sudo chown "root:$(id -g)" "$stage"`,
		`sudo chmod 0640 "$stage"`,
		`sudo mv -f -- "$stage" /etc/workbench/ide-account.env`,
	} {
		if !strings.Contains(lastSSH, want) {
			t.Fatalf("expected atomic 0640 root ide-account.env install (%q), got: %s", want, lastSSH)
		}
	}

	// Simulate hot-reload sync failure during Update: sync state must invalidate so EnsureActiveBridge retries and converges.
	failNextSync.Store(true)
	_, updateErr := svc.Update(context.Background(), created.Provider.ID, ProviderUpsertRequest{
		Name:         "Custom Box",
		BaseURL:      "http://127.0.0.1:3426",
		DefaultModel: "model-v2",
	})
	if updateErr == nil {
		t.Fatal("expected Update error when guest sync fails")
	}
	svc.mu.Lock()
	staleSyncedID := svc.guestSyncedID
	staleSyncedDigest := svc.guestSyncedDigest
	svc.mu.Unlock()
	if staleSyncedID != "" || staleSyncedDigest != "" {
		t.Fatalf("expected sync state cleared on hot-reload failure, got id=%q digest=%q", staleSyncedID, staleSyncedDigest)
	}

	// Now allow sync to succeed: EnsureActiveBridge must retry and converge to updated BaseURL (port 3426).
	failNextSync.Store(false)
	if err := svc.EnsureActiveBridge(context.Background()); err != nil {
		t.Fatalf("EnsureActiveBridge retry failed: %v", err)
	}
	cfg := svc.Bridge().active.Load()
	if cfg == nil || cfg.target.Port != 3426 {
		t.Fatalf("bridge did not converge to updated target port 3426: %+v", cfg)
	}

	// DeactivateForAccountSwitch must also reset subscriptionReconciled=false so monitor cleans stale guest provider config.
	svc.mu.Lock()
	svc.subscriptionReconciled = true
	svc.mu.Unlock()
	if err := svc.DeactivateForAccountSwitch(context.Background()); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	subAfterSwitch := svc.subscriptionReconciled
	svc.mu.Unlock()
	if subAfterSwitch {
		t.Fatal("DeactivateForAccountSwitch did not reset subscriptionReconciled=false")
	}

	// Closing service unregisters its secrets from diagnostics.
	_ = svc.Close()
	if afterClose := diagnostics.Redact("plain nonstandard-volc-key-12345678"); !strings.Contains(afterClose, "nonstandard-volc-key-12345678") {
		t.Fatalf("provider secret was not unregistered on Close: %q", afterClose)
	}
}

func TestLoadStoreStateQuarantinesCorruptProvidersFile(t *testing.T) {
	for _, tc := range []struct {
		name    string
		payload []byte
	}{
		{name: "truncated_json", payload: []byte(`{"version":1,"providers":[{"id":`)},
		{name: "zero_bytes", payload: []byte{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile := t.TempDir()
			storePath := filepath.Join(profile, storeFileName)
			if err := os.WriteFile(storePath, tc.payload, 0o600); err != nil {
				t.Fatal(err)
			}
			st := loadStoreState(profile)
			if st.ActiveMode != ModeSubscription || len(st.Providers) != 0 {
				t.Fatalf("expected empty subscription fallback, got %+v", st)
			}
			matches, err := filepath.Glob(storePath + ".corrupt.*")
			if err != nil || len(matches) != 1 {
				t.Fatalf("expected 1 .corrupt backup, got %v (err=%v)", matches, err)
			}
			preserved, err := os.ReadFile(matches[0])
			if err != nil || string(preserved) != string(tc.payload) {
				t.Fatalf("backup content mismatch: got=%q want=%q err=%v", string(preserved), string(tc.payload), err)
			}
			if _, err := os.Stat(storePath); !os.IsNotExist(err) {
				t.Fatalf("corrupt store file should have been moved away, stat err=%v", err)
			}
		})
	}
}

func TestDeleteProviderCleansGuestOrphanDirWhenVMRunningAndBlocksTraversal(t *testing.T) {
	profile := t.TempDir()
	guest := &testGuest{}
	rt := &testRuntime{profile: profile}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		TunnelStarter: func(_ context.Context, _ int, _ string) (TunnelHandle, error) {
			return &blockingTunnelHandle{dropCh: make(chan struct{})}, nil
		},
	})
	defer svc.Close()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:    "Magpie Local",
		BaseURL: "http://127.0.0.1:3425",
		APIKey:  "magpie-test-key-12345678",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatalf("Activate failed: %v", err)
	}
	guest.mu.Lock()
	guest.scripts = nil
	guest.mu.Unlock()

	// Delete while VM is running (active provider) must restore subscription state AND
	// invoke GuestControl to remove ~/.local/share/workbench/claude-providers/<id>.
	if _, err := svc.Delete(context.Background(), created.Provider.ID); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	guest.mu.Lock()
	scripts := append([]string(nil), guest.scripts...)
	guest.mu.Unlock()
	foundCleanup := false
	for _, sc := range scripts {
		if strings.Contains(sc, "$HOME/.local/share/workbench/claude-providers") &&
			strings.Contains(sc, created.Provider.ID) &&
			strings.Contains(sc, "rm -rf") {
			foundCleanup = true
			break
		}
	}
	if !foundCleanup {
		t.Fatalf("expected GuestControl cleanup for deleted provider %q, got scripts: %+v", created.Provider.ID, scripts)
	}

	// When VM is stopped, Delete must not call GuestControl.
	rt.vmRunning.Store(false)
	guest.mu.Lock()
	guest.scripts = nil
	guest.mu.Unlock()
	created2, err := svc.Create(ProviderUpsertRequest{
		Name:    "Stopped VM Provider",
		BaseURL: "http://127.0.0.1:3426",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Delete(context.Background(), created2.Provider.ID); err != nil {
		t.Fatal(err)
	}
	guest.mu.Lock()
	stoppedScripts := len(guest.scripts)
	guest.mu.Unlock()
	if stoppedScripts != 0 {
		t.Fatalf("expected 0 GuestControl calls when VM is stopped, got %d", stoppedScripts)
	}

	// Defense-in-depth: removeGuestProviderDir must reject traversal IDs without invoking GuestControl.
	rt.vmRunning.Store(true)
	for _, badID := range []string{"", ".", "..", "../etc", "foo/bar", "a\\b", "default"} {
		_ = svc.removeGuestProviderDir(context.Background(), badID)
	}
	guest.mu.Lock()
	traversalScripts := len(guest.scripts)
	guest.mu.Unlock()
	if traversalScripts != 0 {
		t.Fatalf("expected 0 GuestControl calls for invalid/traversal IDs, got %d", traversalScripts)
	}
}

func TestHostBridgeLoopbackPathAllowlistDeleteBlockConcurrencyAndBodyTimeout(t *testing.T) {
	var upstreamHits atomic.Int32
	slowGate := make(chan struct{})
	slowEntered := make(chan struct{}, 8)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path == "/v1/slow-slot" {
			slowEntered <- struct{}{}
			select {
			case <-slowGate:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path == "/v1/sse-long" {
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: part1\n\n")
			flusher.Flush()
			// Longer than the test's 120ms bodyIdleTimeout to prove SSE streaming is unaffected.
			time.Sleep(250 * time.Millisecond)
			_, _ = io.WriteString(w, "data: part2\n\n")
			flusher.Flush()
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	bridge := newHostBridge(hostBridgeOptions{})
	bridge.sem = make(chan struct{}, 2)
	bridge.bodyIdleTimeout = 120 * time.Millisecond
	bridge.bodyTotalTimeout = 400 * time.Millisecond
	defer bridge.Close()

	target, err := ParseAndValidateBaseURL(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	prov := StoredProvider{
		ID:          "loopback-hardened",
		BaseURL:     target.NormalizedURL,
		TargetKind:  TargetKindLoopback,
		NetworkMode: NetworkModeDirect,
		AuthMode:    AuthModeToken,
		APIKey:      "sk-loop-secret",
	}
	const tok = "loop-bridge-token-xyz"
	if err := bridge.Configure(context.Background(), prov, target, tok, false); err != nil {
		t.Fatal(err)
	}

	// 1. DELETE must be rejected on TargetKindLoopback (405), while allowed for TargetKindCloud.
	reqDel := httptest.NewRequest(http.MethodDelete, "http://127.0.0.1/v1/files/file_123", nil)
	reqDel.Header.Set("Authorization", "Bearer "+tok)
	wDel := httptest.NewRecorder()
	bridge.ServeHTTP(wDel, reqDel)
	if wDel.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 rejecting DELETE on loopback bridge, got %d body=%s", wDel.Code, wDel.Body.String())
	}
	if !isAllowedBridgeMethod(http.MethodDelete, TargetKindCloud) || isAllowedBridgeMethod(http.MethodDelete, TargetKindLoopback) {
		t.Fatal("DELETE method policy mismatch between cloud and loopback targets")
	}

	// 2. Disallowed loopback admin/debug/destructive paths must return 403 without hitting upstream.
	blockedPaths := []string{
		"/",
		"/admin",
		"/admin/users",
		"/debug/pprof",
		"/debug/vars",
		"/api/delete",
		"/api/pull",
		"/api/push",
		"/api/create",
		"/api/admin",
		"/v1",
		"/v1/admin/config",
		"/v1/debug/pprof",
		"/v1/metrics",
		"/metrics",
		"/key/info",
		"//v1/messages",
		"/v1//messages",
		"/v1/./messages",
	}
	for _, p := range blockedPaths {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+p, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		bridge.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("loopback path %q got status %d, want 403 (body=%s)", p, w.Code, w.Body.String())
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("blocked loopback requests reached upstream %d times", upstreamHits.Load())
	}

	// 3. Legitimate Magpie / Anthropic / OpenAI / Ollama / OpenRouter inference paths must succeed.
	allowedPaths := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/v1/messages"},
		{http.MethodPost, "/v1/messages/count_tokens"},
		{http.MethodGet, "/v1/models"},
		{http.MethodGet, "/v1/models/claude-sonnet-4-5"},
		{http.MethodPost, "/v1/chat/completions"},
		{http.MethodPost, "/v1/responses"},
		{http.MethodPost, "/v1/embeddings"},
		{http.MethodPost, "/api/chat"},
		{http.MethodPost, "/api/generate"},
		{http.MethodGet, "/api/tags"},
		{http.MethodPost, "/api/show"},
		{http.MethodPost, "/api/embeddings"},
		{http.MethodPost, "/api/embed"},
		{http.MethodGet, "/api/ps"},
		{http.MethodPost, "/messages"},
		{http.MethodPost, "/chat/completions"},
		{http.MethodGet, "/models"},
		{http.MethodPost, "/responses"},
	}
	for _, tc := range allowedPaths {
		req := httptest.NewRequest(tc.method, "http://127.0.0.1"+tc.path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		bridge.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("allowed loopback path %s %s got %d, want 200 (body=%s)", tc.method, tc.path, w.Code, w.Body.String())
		}
	}

	// 4. Inbound concurrency semaphore rejects excess concurrent requests with 429 immediately.
	bridgeURL := "http://" + bridge.HostAddr()
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, bridgeURL+"/v1/slow-slot", nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				_ = resp.Body.Close()
			}
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case <-slowEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for semaphore-filling requests to reach upstream")
		}
	}
	reqOverflow, _ := http.NewRequest(http.MethodGet, bridgeURL+"/v1/models", nil)
	reqOverflow.Header.Set("Authorization", "Bearer "+tok)
	respOverflow, err := http.DefaultClient.Do(reqOverflow)
	if err != nil {
		t.Fatal(err)
	}
	_ = respOverflow.Body.Close()
	if respOverflow.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when concurrency semaphore is saturated, got %d", respOverflow.StatusCode)
	}
	close(slowGate)
	wg.Wait()

	// 5. Slow stalled chunked request body times out with 408 Request Timeout over real TCP.
	rawConn, err := net.DialTimeout("tcp", bridge.HostAddr(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer rawConn.Close()
	_, err = io.WriteString(rawConn, "POST /v1/messages HTTP/1.1\r\nHost: "+bridge.HostAddr()+"\r\nAuthorization: Bearer "+tok+"\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
	if err != nil {
		t.Fatal(err)
	}
	_ = rawConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	rawResp, readErr := io.ReadAll(rawConn)
	if readErr != nil {
		t.Fatalf("failed reading 408 timeout response: %v (partial=%q)", readErr, string(rawResp))
	}
	if !strings.Contains(string(rawResp), "408 Request Timeout") {
		t.Fatalf("expected 408 Request Timeout on stalled chunked body, got:\n%s", string(rawResp))
	}

	// 6. Normal request (both fixed Content-Length and chunked) followed by long SSE stream (> bodyIdleTimeout) completes cleanly.
	reqSSE, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/sse-long", strings.NewReader(`{"stream":true}`))
	reqSSE.Header.Set("Authorization", "Bearer "+tok)
	respSSE, err := http.DefaultClient.Do(reqSSE)
	if err != nil {
		t.Fatal(err)
	}
	sseBody, err := io.ReadAll(respSSE.Body)
	_ = respSSE.Body.Close()
	if err != nil || respSSE.StatusCode != http.StatusOK || !strings.Contains(string(sseBody), "data: part2") {
		t.Fatalf("long SSE stream (fixed length) failed after body read: status=%d err=%v body=%q", respSSE.StatusCode, err, string(sseBody))
	}

	chunkPR, chunkPW := io.Pipe()
	go func() {
		_, _ = io.WriteString(chunkPW, `{"stream":true}`)
		_ = chunkPW.Close()
	}()
	reqChunkSSE, _ := http.NewRequest(http.MethodPost, bridgeURL+"/v1/sse-long", chunkPR)
	reqChunkSSE.Header.Set("Authorization", "Bearer "+tok)
	respChunkSSE, err := http.DefaultClient.Do(reqChunkSSE)
	if err != nil {
		t.Fatal(err)
	}
	chunkSSEBody, err := io.ReadAll(respChunkSSE.Body)
	_ = respChunkSSE.Body.Close()
	if err != nil || respChunkSSE.StatusCode != http.StatusOK || !strings.Contains(string(chunkSSEBody), "data: part2") {
		t.Fatalf("long SSE stream (chunked) failed after body read: status=%d err=%v body=%q", respChunkSSE.StatusCode, err, string(chunkSSEBody))
	}
}

func TestLoadStoreStateChecksPrivatePermissionsAndProtectsQuarantineBackup(t *testing.T) {
	// 1. World-readable (0644) claude-providers.json must be refused without loading or quarantining.
	profile := t.TempDir()
	storePath := filepath.Join(profile, storeFileName)
	validPayload := []byte(`{"version":1,"active_mode":"subscription","providers":[{"id":"p-1","name":"Test","base_url":"https://api.deepseek.com/anthropic"}]}`)
	if err := os.WriteFile(storePath, validPayload, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(storePath, 0o644); err != nil {
		t.Fatal(err)
	}
	st := loadStoreState(profile)
	if len(st.Providers) != 0 {
		t.Fatalf("expected world-readable store refused, loaded %d providers", len(st.Providers))
	}
	if _, err := os.Lstat(storePath); err != nil {
		t.Fatalf("refused store file should not be removed: %v", err)
	}

	// 2. Symlink claude-providers.json must be refused.
	symProfile := t.TempDir()
	realTarget := filepath.Join(symProfile, "real.json")
	if err := os.WriteFile(realTarget, validPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realTarget, filepath.Join(symProfile, storeFileName)); err != nil {
		t.Fatal(err)
	}
	if symSt := loadStoreState(symProfile); len(symSt.Providers) != 0 {
		t.Fatalf("expected symlink store refused, loaded %d providers", len(symSt.Providers))
	}

	// 3. Corrupt 0600 store quarantine backup must remain 0600 (private) and reject concurrent replacement TOCTOU.
	qProfile := t.TempDir()
	qPath := filepath.Join(qProfile, storeFileName)
	if err := os.WriteFile(qPath, []byte(`{bad-json`), 0o600); err != nil {
		t.Fatal(err)
	}
	origInfo, err := os.Lstat(qPath)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate concurrent replacement before quarantine: quarantineCorruptStoreFile must refuse to rename the new file.
	if err := os.Remove(qPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(qPath, validPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, qErr := quarantineCorruptStoreFile(qPath, origInfo); qErr == nil {
		t.Fatal("expected quarantineCorruptStoreFile to refuse moving a concurrently replaced file")
	}
	if _, err := os.Lstat(qPath); err != nil {
		t.Fatalf("concurrently replaced valid store file was unexpectedly moved: %v", err)
	}

	// Normal corrupt 0600 file quarantine produces a 0600 backup.
	qProfile2 := t.TempDir()
	qPath2 := filepath.Join(qProfile2, storeFileName)
	if err := os.WriteFile(qPath2, []byte(`{corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = loadStoreState(qProfile2)
	matches, err := filepath.Glob(qPath2 + ".corrupt.*")
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected 1 quarantine backup, got %v (err=%v)", matches, err)
	}
	bInfo, err := os.Lstat(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	if perm := bInfo.Mode().Perm(); perm&0o077 != 0 {
		t.Fatalf("quarantine backup has unsafe permissions %o, want 0600", perm)
	}
}

func TestUpstreamTransportEnablesHTTP2ForHTTPSAndBridgeUsesBufferPool(t *testing.T) {
	httpsTarget, err := ParseAndValidateBaseURL("https://api.anthropic.com")
	if err != nil {
		t.Fatal(err)
	}
	httpsTr, _ := buildUpstreamTransport(transportOptions{
		Target:      httpsTarget,
		NetworkMode: NetworkModeDirect,
	})
	defer httpsTr.CloseIdleConnections()
	if !httpsTr.ForceAttemptHTTP2 {
		t.Fatal("expected ForceAttemptHTTP2=true for HTTPS cloud upstream transport")
	}

	httpTarget, err := ParseAndValidateBaseURL("http://127.0.0.1:11434")
	if err != nil {
		t.Fatal(err)
	}
	httpTr, _ := buildUpstreamTransport(transportOptions{
		Target:      httpTarget,
		NetworkMode: NetworkModeDirect,
	})
	defer httpTr.CloseIdleConnections()
	if httpTr.ForceAttemptHTTP2 {
		t.Fatal("expected ForceAttemptHTTP2=false for plaintext loopback HTTP transport")
	}

	// Spin up a real HTTP/2 TLS upstream server and minimal SOCKS5 forwarder to prove end-to-end h2 negotiation + BufferPool streaming.
	var sawProtoMajor atomic.Int32
	largeSSE := strings.Repeat("data: {\"type\":\"content_block_delta\"}\n\n", 1500) // > 32 KiB BufferPool
	h2Upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawProtoMajor.Store(int32(r.ProtoMajor))
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, largeSSE)
	}))
	h2Upstream.EnableHTTP2 = true
	h2Upstream.StartTLS()
	defer h2Upstream.Close()

	socksLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socksLn.Close()
	go func() {
		for {
			c, accErr := socksLn.Accept()
			if accErr != nil {
				return
			}
			go func(clientConn net.Conn) {
				defer clientConn.Close()
				hdr := make([]byte, 3)
				if _, err := io.ReadFull(clientConn, hdr); err != nil {
					return
				}
				_, _ = clientConn.Write([]byte{0x05, 0x00})
				req := make([]byte, 4)
				if _, err := io.ReadFull(clientConn, req); err != nil {
					return
				}
				switch req[3] {
				case 0x01:
					_, _ = io.CopyN(io.Discard, clientConn, 6)
				case 0x03:
					var l [1]byte
					_, _ = io.ReadFull(clientConn, l[:])
					_, _ = io.CopyN(io.Discard, clientConn, int64(l[0])+2)
				case 0x04:
					_, _ = io.CopyN(io.Discard, clientConn, 18)
				}
				upConn, err := net.Dial("tcp", h2Upstream.Listener.Addr().String())
				if err != nil {
					return
				}
				defer upConn.Close()
				_, _ = clientConn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(upConn, clientConn)
					close(done)
				}()
				_, _ = io.Copy(clientConn, upConn)
				<-done
			}(c)
		}
	}()

	proxyURL, _ := url.Parse("socks5://" + socksLn.Addr().String())
	baseTLS := h2Upstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	baseTLS.InsecureSkipVerify = true

	hb := newHostBridge(hostBridgeOptions{
		ProxyResolver: func(context.Context) (*url.URL, bool, error) {
			return proxyURL, true, nil
		},
		TLSConfig: baseTLS,
	})
	cfg := hb.buildConfig(StoredProvider{
		ID:          "prov-h2",
		NetworkMode: NetworkModeProxy,
		AuthMode:    AuthModeAPIKey,
		APIKey:      "sk-ant-real",
	}, httpsTarget, "bridge-tok-123", "", nil, 0)
	defer cfg.transport.CloseIdleConnections()

	if cfg.proxy.BufferPool == nil {
		t.Fatal("expected shared 32 KiB BufferPool attached to HostBridge ReverseProxy")
	}
	hb.active.Store(cfg)

	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
	req.Header.Set("x-api-key", "bridge-tok-123")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	hb.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("HostBridge HTTPS HTTP/2 request failed: code=%d body=%s", w.Code, w.Body.String())
	}
	if got := sawProtoMajor.Load(); got != 2 {
		t.Fatalf("expected HTTP/2 (ProtoMajor=2) negotiated with HTTPS upstream, got ProtoMajor=%d", got)
	}
	if w.Body.String() != largeSSE {
		t.Fatalf("SSE body mismatch: len=%d want=%d", w.Body.Len(), len(largeSSE))
	}
}

func TestP0AutoModeFailClosedWhenProxyConfiguredRedirectGuardAndProbeUA(t *testing.T) {
	// 1. NetworkModeAuto fails closed when managed proxy IS configured yet unavailable.
	t.Run("auto fails closed when proxy configured but down", func(t *testing.T) {
		target, err := ParseAndValidateBaseURL("https://api.anthropic.com")
		if err != nil {
			t.Fatal(err)
		}
		tr, _ := buildUpstreamTransport(transportOptions{
			Target:      target,
			NetworkMode: NetworkModeAuto,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return nil, false, managedProxyErr{configured: true, msg: "托管代理核心未运行"}
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				t.Fatal("auto mode must NOT perform host DNS lookup / direct dial when configured proxy is down")
				return nil, nil
			},
		})
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
		_, err = client.Get("https://api.anthropic.com/v1/models")
		if err == nil || !strings.Contains(err.Error(), "已配置托管代理") {
			t.Fatalf("expected fail-closed auto-mode error when proxy configured, got %v", err)
		}
	})

	// 2. HostBridge blocks cross-origin 3xx redirects, rewrites same-origin Location to relative, and strips Set-Cookie.
	t.Run("bridge blocks cross-origin redirects and strips cookies", func(t *testing.T) {
		var sawUA atomic.Value
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sawUA.Store(r.Header.Get("User-Agent"))
			w.Header().Set("Set-Cookie", "track=1; Path=/")
			switch r.URL.Path {
			case "/v1/cross-redirect":
				w.Header().Set("Location", "http://127.0.0.1:18500/internal")
				w.WriteHeader(http.StatusFound)
			case "/v1/same-redirect":
				w.Header().Set("Location", "http://"+r.Host+"/v1/messages")
				w.WriteHeader(http.StatusTemporaryRedirect)
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"demo-model"}]}`))
			default:
				w.WriteHeader(http.StatusOK)
			}
		}))
		defer upstream.Close()

		target, err := ParseAndValidateBaseURL(upstream.URL)
		if err != nil {
			t.Fatal(err)
		}
		hb := newHostBridge(hostBridgeOptions{})
		defer hb.Close()
		prov := StoredProvider{
			ID:          "redir-test",
			BaseURL:     upstream.URL,
			AuthMode:    AuthModeToken,
			NetworkMode: NetworkModeDirect,
			TargetKind:  TargetKindLoopback,
		}
		if err := hb.Configure(context.Background(), prov, target, "tok-redir", false); err != nil {
			t.Fatal(err)
		}
		client := &http.Client{
			Timeout: 3 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}

		// Cross-origin 302 must be intercepted with 502.
		req1, _ := http.NewRequest(http.MethodPost, "http://"+hb.HostAddr()+"/v1/cross-redirect", nil)
		req1.Header.Set("Authorization", "Bearer tok-redir")
		// /v1/cross-redirect is not on loopback allowlist, so verify using cloud target in buildConfig directly.
		_ = req1

		cloudTarget := ParsedTarget{
			NormalizedURL: "https://api.example.com",
			URL:           &url.URL{Scheme: "https", Host: "api.example.com"},
			Kind:          TargetKindCloud,
			Port:          443,
		}
		_ = cloudTarget

		// Test same-origin redirect + Set-Cookie stripping on allowed /v1/models path.
		// Swap upstream behavior on /v1/messages for cross-origin vs same-origin checks.
		var mode atomic.Int32
		up2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Set-Cookie", "sid=leak")
			switch mode.Load() {
			case 1:
				w.Header().Set("Location", "https://evil.example.net/steal")
				w.WriteHeader(http.StatusFound)
			case 2:
				w.Header().Set("Location", "http://"+r.Host+"/v1/messages?next=1")
				w.WriteHeader(http.StatusTemporaryRedirect)
			default:
				w.WriteHeader(http.StatusOK)
			}
		}))
		defer up2.Close()
		target2, err := ParseAndValidateBaseURL(up2.URL)
		if err != nil {
			t.Fatal(err)
		}
		if err := hb.Configure(context.Background(), prov, target2, "tok-redir", false); err != nil {
			t.Fatal(err)
		}

		mode.Store(1)
		rCross, _ := http.NewRequest(http.MethodPost, "http://"+hb.HostAddr()+"/v1/messages", strings.NewReader(`{}`))
		rCross.Header.Set("Authorization", "Bearer tok-redir")
		respCross, err := client.Do(rCross)
		if err != nil {
			t.Fatal(err)
		}
		_ = respCross.Body.Close()
		if respCross.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on cross-origin upstream redirect, got %d", respCross.StatusCode)
		}

		mode.Store(2)
		rSame, _ := http.NewRequest(http.MethodPost, "http://"+hb.HostAddr()+"/v1/messages", strings.NewReader(`{}`))
		rSame.Header.Set("Authorization", "Bearer tok-redir")
		respSame, err := client.Do(rSame)
		if err != nil {
			t.Fatal(err)
		}
		_ = respSame.Body.Close()
		if respSame.StatusCode != http.StatusTemporaryRedirect {
			t.Fatalf("expected 307 on same-origin redirect, got %d", respSame.StatusCode)
		}
		if gotLoc := respSame.Header.Get("Location"); gotLoc != "/v1/messages?next=1" {
			t.Fatalf("expected relative rewritten Location, got %q", gotLoc)
		}
		if respSame.Header.Get("Set-Cookie") != "" {
			t.Fatalf("expected Set-Cookie stripped, got %q", respSame.Header.Get("Set-Cookie"))
		}

		// 3. Probe sends non-Go User-Agent.
		probeRes, probeErr := runProviderProbe(context.Background(), probeInput{
			BaseURL:     upstream.URL,
			AuthMode:    AuthModeToken,
			NetworkMode: NetworkModeDirect,
		})
		if probeErr != nil || !probeRes.OK {
			t.Fatalf("probe failed: err=%v res=%+v", probeErr, probeRes)
		}
		ua, _ := sawUA.Load().(string)
		if ua == "" || strings.Contains(ua, "Go-http-client") {
			t.Fatalf("expected non-Go User-Agent on probe, got %q", ua)
		}
	})
}

func TestP1TierFallbackTelemetryHostOnlyHotSwapAndSwitchModel(t *testing.T) {
	// 1. BuildGuestEnv tier inheritance for third-party vs official Anthropic + telemetry suppression.
	thirdParty := StoredProvider{
		ID:                         "ds-1",
		BaseURL:                    "https://api.deepseek.com/anthropic",
		AuthMode:                   AuthModeToken,
		DefaultModel:               "deepseek-chat",
		DisableNonessentialTraffic: true,
	}
	tpEnv := thirdParty.BuildGuestEnv("bridge-tok")
	for _, k := range []string{
		"ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
		"ANTHROPIC_SMALL_FAST_MODEL",
	} {
		if tpEnv[k] != "deepseek-chat" {
			t.Fatalf("expected non-Anthropic blank tier %s to inherit DefaultModel, got %q", k, tpEnv[k])
		}
	}
	for _, k := range []string{
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
		"DISABLE_TELEMETRY",
		"DISABLE_ERROR_REPORTING",
		"DISABLE_AUTOUPDATER",
		"DISABLE_BUG_COMMAND",
	} {
		if tpEnv[k] != "1" {
			t.Fatalf("expected telemetry suppression %s=1, got %q", k, tpEnv[k])
		}
	}

	official := StoredProvider{
		ID:           "ant-1",
		BaseURL:      "https://api.anthropic.com",
		AuthMode:     AuthModeAPIKey,
		DefaultModel: "claude-sonnet-4-6",
	}
	offEnv := official.BuildGuestEnv("bridge-tok")
	if offEnv["ANTHROPIC_MODEL"] != "claude-sonnet-4-6" {
		t.Fatalf("expected official ANTHROPIC_MODEL set, got %q", offEnv["ANTHROPIC_MODEL"])
	}
	if offEnv["ANTHROPIC_DEFAULT_HAIKU_MODEL"] != "" || offEnv["ANTHROPIC_DEFAULT_OPUS_MODEL"] != "" {
		t.Fatalf("official api.anthropic.com should preserve native unset tiers, got %+v", offEnv)
	}

	// 2. Preset defaults: anthropic-api -> proxy; deepseek -> direct + disable experimental betas.
	antPreset, ok := presetByID("anthropic-api")
	if !ok || antPreset.DefaultNetworkMode != NetworkModeProxy {
		t.Fatalf("expected anthropic-api preset DefaultNetworkMode=proxy, got %+v", antPreset)
	}
	dsPreset, ok := presetByID("deepseek")
	if !ok || dsPreset.DefaultNetworkMode != NetworkModeDirect || dsPreset.DefaultExtraEnv["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS"] != "1" {
		t.Fatalf("expected deepseek preset direct + disable experimental betas, got %+v", dsPreset)
	}

	// 3. Host-only Update hot-swaps in 0ms without ws-ide restart, and SwitchModel rewrites /v1/messages JSON cleanly.
	var lastAuth atomic.Value
	var lastModel atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth.Store(r.Header.Get("Authorization"))
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"glm-4.7"},{"id":"glm-4.6"},{"id":"glm-4.5-air"}]}`))
			return
		}
		if r.URL.Path == "/v1/messages" {
			raw, _ := io.ReadAll(r.Body)
			var payload map[string]any
			_ = json.Unmarshal(raw, &payload)
			if m, _ := payload["model"].(string); m != "" {
				lastModel.Store(m)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"msg_1","type":"message"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	var syncCalls atomic.Int32
	var restartCalls atomic.Int32
	guest := &testGuest{
		sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
			syncCalls.Add(1)
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "systemctl restart ws-ide") {
				restartCalls.Add(1)
				return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; printf 'IDE_RESTARTED=1\\n'")
			}
			return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null")
		},
	}
	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:17777"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)
	ideHost := &testWaitableIDEHost{}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		IDE:     ideHost,
		TunnelStarter: func(context.Context, int, string) (TunnelHandle, error) {
			return newFakeTunnelHandle(), nil
		},
	})
	defer svc.Close()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:         "Zhipu Local",
		BaseURL:      upstream.URL,
		APIKey:       "sk-key-v1",
		DefaultModel: "glm-4.7",
		SonnetModel:  "glm-4.7",
		HaikuModel:   "glm-4.5-air",
	})
	if err != nil {
		t.Fatal(err)
	}
	// TestSaved should persist CachedModels.
	testRes, err := svc.TestSaved(context.Background(), created.Provider.ID, nil)
	if err != nil || !testRes.OK || len(testRes.Models) != 3 {
		t.Fatalf("TestSaved failed: err=%v res=%+v", err, testRes)
	}
	listed := svc.List()
	if len(listed.Providers) != 1 || len(listed.Providers[0].CachedModels) != 3 {
		t.Fatalf("expected CachedModels persisted after TestSaved, got %+v", listed.Providers)
	}

	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	if syncCalls.Load() != 1 || restartCalls.Load() != 1 {
		t.Fatalf("expected 1 sync & 1 restart on Activate, got sync=%d restart=%d", syncCalls.Load(), restartCalls.Load())
	}

	// Host-only update (APIKey + Name only): must hot-swap without guest sync or ws-ide restart!
	upd, err := svc.Update(context.Background(), created.Provider.ID, ProviderUpsertRequest{
		Name:         "Zhipu Local Renamed",
		BaseURL:      upstream.URL,
		APIKey:       "sk-key-v2",
		DefaultModel: "glm-4.7",
		SonnetModel:  "glm-4.7",
		HaikuModel:   "glm-4.5-air",
	})
	if err != nil {
		t.Fatal(err)
	}
	if upd.BridgeRestarted {
		t.Fatal("host-only update must NOT set BridgeRestarted=true")
	}
	if syncCalls.Load() != 1 || restartCalls.Load() != 1 {
		t.Fatalf("host-only update must NOT trigger guest sync/restart, got sync=%d restart=%d", syncCalls.Load(), restartCalls.Load())
	}
	// Verify new API key is live immediately on HostBridge.
	tok := svc.Bridge().ActiveToken()
	reqKey, _ := http.NewRequest(http.MethodPost, "http://"+svc.Bridge().HostAddr()+"/v1/messages", strings.NewReader(`{"model":"glm-4.7"}`))
	reqKey.Header.Set("Authorization", "Bearer "+tok)
	reqKey.Header.Set("Content-Type", "application/json")
	respKey, err := http.DefaultClient.Do(reqKey)
	if err != nil {
		t.Fatal(err)
	}
	_ = respKey.Body.Close()
	if gotAuth, _ := lastAuth.Load().(string); gotAuth != "Bearer sk-key-v2" {
		t.Fatalf("expected hot-swapped API key sk-key-v2, got %q", gotAuth)
	}

	// SwitchModel: updates default model + rewrites main model in HostBridge WITHOUT restarting ws-ide!
	swRes, err := svc.SwitchModel(context.Background(), created.Provider.ID, SwitchProviderModelRequest{Model: "glm-4.6"})
	if err != nil {
		t.Fatal(err)
	}
	if !swRes.OK || !swRes.HotSwapped || swRes.Model != "glm-4.6" || swRes.Provider.SonnetModel != "glm-4.6" {
		t.Fatalf("unexpected SwitchModel response: %+v", swRes)
	}
	if restartCalls.Load() != 1 {
		t.Fatalf("SwitchModel must NOT restart ws-ide, got restartCalls=%d", restartCalls.Load())
	}
	// Main request still sending old "glm-4.7" (from running ws-ide) must be rewritten to "glm-4.6"!
	reqMain, _ := http.NewRequest(http.MethodPost, "http://"+svc.Bridge().HostAddr()+"/v1/messages", strings.NewReader(`{"model":"glm-4.7","messages":[{"role":"user","content":"hi"}]}`))
	reqMain.Header.Set("Authorization", "Bearer "+tok)
	reqMain.Header.Set("Content-Type", "application/json")
	respMain, err := http.DefaultClient.Do(reqMain)
	if err != nil {
		t.Fatal(err)
	}
	_ = respMain.Body.Close()
	if gotModel, _ := lastModel.Load().(string); gotModel != "glm-4.6" {
		t.Fatalf("expected main model rewritten to glm-4.6, got %q", gotModel)
	}
	// Distinct Haiku helper model ("glm-4.5-air") must be preserved!
	reqHaiku, _ := http.NewRequest(http.MethodPost, "http://"+svc.Bridge().HostAddr()+"/v1/messages", strings.NewReader(`{"model":"glm-4.5-air","messages":[]}`))
	reqHaiku.Header.Set("Authorization", "Bearer "+tok)
	reqHaiku.Header.Set("Content-Type", "application/json")
	respHaiku, err := http.DefaultClient.Do(reqHaiku)
	if err != nil {
		t.Fatal(err)
	}
	_ = respHaiku.Body.Close()
	if gotModel, _ := lastModel.Load().(string); gotModel != "glm-4.5-air" {
		t.Fatalf("expected distinct Haiku model glm-4.5-air preserved, got %q", gotModel)
	}
}

func TestP2SuspendResumeTokenReuseAndSessionSwitchCallback(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	var syncCalls atomic.Int32
	var currentTok atomic.Value
	var activeProvID atomic.Value
	guest := &testGuest{
		sshCmdFn: func(ctx context.Context, _ ...string) *exec.Cmd {
			syncCalls.Add(1)
			return exec.CommandContext(ctx, "/bin/sh", "-c", "cat >/dev/null; printf 'IDE_RESTARTED=1\\n'")
		},
		controlFn: func(_ context.Context, cmd, _ string) ([]byte, error) {
			if strings.Contains(cmd, "PROVIDER_MATCH") {
				tok, _ := currentTok.Load().(string)
				pid, _ := activeProvID.Load().(string)
				sum := sha256.Sum256([]byte(tok))
				return []byte(fmt.Sprintf("PROVIDER_MATCH %s %s\n", pid, hex.EncodeToString(sum[:]))), nil
			}
			return nil, nil
		},
	}

	var switchedEvents []string
	rt := &testRuntime{profile: t.TempDir(), origin: "http://localhost:17777"}
	rt.vmRunning.Store(true)
	rt.ready.Store(true)
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		IDE:     &testWaitableIDEHost{},
		TunnelStarter: func(context.Context, int, string) (TunnelHandle, error) {
			return newFakeTunnelHandle(), nil
		},
		OnProviderSessionSwitch: func(mode, provID string) {
			switchedEvents = append(switchedEvents, mode+":"+provID)
		},
	})
	defer svc.Close()

	created, err := svc.Create(ProviderUpsertRequest{
		Name:    "Resume GW",
		BaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Activate(context.Background(), created.Provider.ID); err != nil {
		t.Fatal(err)
	}
	tokBeforeSuspend := svc.Bridge().ActiveToken()
	currentTok.Store(tokBeforeSuspend)
	activeProvID.Store(created.Provider.ID)
	if syncCalls.Load() != 1 {
		t.Fatalf("expected 1 sync on Activate, got %d", syncCalls.Load())
	}

	// Simulate VM fast suspend + resume: StopBridgeAndResetSync followed by EnsureActiveBridge.
	svc.StopBridgeAndResetSync()
	if err := svc.EnsureActiveBridge(context.Background()); err != nil {
		t.Fatalf("EnsureActiveBridge after suspend/resume failed: %v", err)
	}
	if got := svc.Bridge().ActiveToken(); got != tokBeforeSuspend {
		t.Fatalf("expected bridgeToken reused across fast suspend/resume (%q), got %q", tokBeforeSuspend, got)
	}
	if syncCalls.Load() != 1 {
		t.Fatalf("expected ZERO extra guest sync/ws-ide restart on resume token reuse, got syncCalls=%d", syncCalls.Load())
	}

	// Deactivate triggers OnProviderSessionSwitch("subscription", "").
	if _, err := svc.Deactivate(context.Background()); err != nil {
		t.Fatal(err)
	}
	wantEvents := []string{"provider:" + created.Provider.ID, "subscription:"}
	if strings.Join(switchedEvents, ",") != strings.Join(wantEvents, ",") {
		t.Fatalf("unexpected OnProviderSessionSwitch events: got %v want %v", switchedEvents, wantEvents)
	}
}

func TestHostBridgeProxyAndAutoFailClosedWhenEgressGateClosed(t *testing.T) {
	// Start an upstream HTTPS API server reachable only through a mock SOCKS5 proxy.
	var upstreamHits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()
	upAddr := upstream.Listener.Addr().String()

	socksLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socksLn.Close()
	go func() {
		for {
			c, accErr := socksLn.Accept()
			if accErr != nil {
				return
			}
			go func(clientConn net.Conn) {
				defer clientConn.Close()
				hdr := make([]byte, 3)
				if _, rErr := io.ReadFull(clientConn, hdr[:2]); rErr != nil || hdr[0] != 0x05 {
					return
				}
				methods := make([]byte, hdr[1])
				if _, rErr := io.ReadFull(clientConn, methods); rErr != nil {
					return
				}
				_, _ = clientConn.Write([]byte{0x05, 0x00})
				req := make([]byte, 4)
				if _, rErr := io.ReadFull(clientConn, req); rErr != nil || req[1] != 0x01 {
					return
				}
				switch req[3] {
				case 0x01:
					b := make([]byte, 4)
					_, _ = io.ReadFull(clientConn, b)
				case 0x03:
					l := make([]byte, 1)
					_, _ = io.ReadFull(clientConn, l)
					b := make([]byte, l[0])
					_, _ = io.ReadFull(clientConn, b)
				default:
					return
				}
				portBuf := make([]byte, 2)
				_, _ = io.ReadFull(clientConn, portBuf)
				upConn, dErr := net.DialTimeout("tcp", upAddr, 3*time.Second)
				if dErr != nil {
					return
				}
				defer upConn.Close()
				_, _ = clientConn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(upConn, clientConn)
					close(done)
				}()
				_, _ = io.Copy(clientConn, upConn)
				<-done
			}(c)
		}
	}()

	proxyURL, _ := url.Parse("socks5://" + socksLn.Addr().String())
	cloudTarget, err := ParseAndValidateBaseURL("https://api.anthropic.com")
	if err != nil {
		t.Fatal(err)
	}
	baseTLS := upstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	baseTLS.InsecureSkipVerify = true

	for _, mode := range []string{NetworkModeProxy, NetworkModeAuto} {
		t.Run("mode="+mode, func(t *testing.T) {
			var gateOpen atomic.Bool
			gateOpen.Store(true)
			var hostDNSLookups atomic.Int32

			gateCheck := func(context.Context) error {
				if gateOpen.Load() {
					return nil
				}
				return errors.New("出口安全检查失败，外网已关闭")
			}

			hb := newHostBridge(hostBridgeOptions{
				ProxyResolver: func(context.Context) (*url.URL, bool, error) {
					return proxyURL, true, nil
				},
				EgressGateCheck: gateCheck,
				IPLookup: func(context.Context, string) ([]netip.Addr, error) {
					hostDNSLookups.Add(1)
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				},
				TLSConfig: baseTLS,
			})
			cfg := hb.buildConfig(StoredProvider{
				ID:          "prov-gate-" + mode,
				NetworkMode: mode,
				AuthMode:    AuthModeAPIKey,
				APIKey:      "sk-ant-real",
			}, cloudTarget, "bridge-tok-gate", "", nil, 0)
			defer cfg.transport.CloseIdleConnections()
			hb.active.Store(cfg)

			// 1. While EgressGate is open, request succeeds and warms the keep-alive connection pool.
			beforeHits := upstreamHits.Load()
			req1 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
			req1.Header.Set("x-api-key", "bridge-tok-gate")
			w1 := httptest.NewRecorder()
			hb.ServeHTTP(w1, req1)
			if w1.Code != http.StatusOK || upstreamHits.Load() != beforeHits+1 {
				t.Fatalf("expected 200 while EgressGate open, got code=%d body=%s", w1.Code, w1.Body.String())
			}

			// 2. Flip EgressGate closed (safety check failure / lease expiry):
			//    Even with warm pooled connections, ServeHTTP AND transport DialContext MUST fail closed
			//    and NEVER fall back to host direct IP or DNS!
			gateOpen.Store(false)
			req2 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
			req2.Header.Set("x-api-key", "bridge-tok-gate")
			w2 := httptest.NewRecorder()
			hb.ServeHTTP(w2, req2)
			if w2.Code != http.StatusServiceUnavailable {
				t.Fatalf("mode=%s expected 503 when EgressGate closed, got %d body=%s", mode, w2.Code, w2.Body.String())
			}
			if upstreamHits.Load() != beforeHits+1 {
				t.Fatalf("mode=%s leaked request to upstream after EgressGate closed", mode)
			}
			if hostDNSLookups.Load() != 0 {
				t.Fatalf("mode=%s leaked host direct DNS lookup (%d calls) after EgressGate closed", mode, hostDNSLookups.Load())
			}

			// 3. Direct transport DialContext also fails closed (no proxy dial, no direct fallback).
			tr, _ := buildUpstreamTransport(transportOptions{
				Target:      cloudTarget,
				NetworkMode: mode,
				ProxyResolver: func(context.Context) (*url.URL, bool, error) {
					return proxyURL, true, nil
				},
				EgressGateCheck: gateCheck,
				IPLookup: func(context.Context, string) ([]netip.Addr, error) {
					hostDNSLookups.Add(1)
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				},
			})
			if _, dialErr := tr.DialContext(context.Background(), "tcp", "api.anthropic.com:443"); dialErr == nil || !strings.Contains(dialErr.Error(), "外网安全门控未放行") {
				t.Fatalf("mode=%s expected DialContext EgressGate rejection, got %v", mode, dialErr)
			}
			if hostDNSLookups.Load() != 0 {
				t.Fatalf("mode=%s DialContext fell back to host DNS lookup (%d calls)", mode, hostDNSLookups.Load())
			}
		})
	}

	// 4. proxyResolveCache MUST NOT serve a stale 2-second positive cache entry once EgressGate closes!
	cache := &proxyResolveCache{
		checkedAt: time.Now(),
		proxyURL:  proxyURL,
		ok:        true,
	}
	u, ok, err := cache.Resolve(context.Background(), "", "", nil, func(context.Context) error {
		return errors.New("外网安全门控授权已到期")
	})
	if ok || u != nil || err == nil {
		t.Fatalf("proxyResolveCache bypassed closed EgressGate via positive cache: u=%v ok=%v err=%v", u, ok, err)
	}
	var cfgErr interface{ ProxyConfigured() bool }
	if !errors.As(err, &cfgErr) || !cfgErr.ProxyConfigured() {
		t.Fatalf("expected managedProxyErr{configured:true} so auto mode fails closed, got %v", err)
	}

	// 5. EgressDialer returning cage.ErrGateClosed fails closed without falling back.
	trHA, _ := buildUpstreamTransport(transportOptions{
		Target:      cloudTarget,
		NetworkMode: NetworkModeAuto,
		ProxyResolver: func(context.Context) (*url.URL, bool, error) {
			return proxyURL, true, nil
		},
		EgressDialer: func(context.Context, string, string) (net.Conn, error) {
			return nil, cage.ErrGateClosed
		},
	})
	if _, err := trHA.DialContext(context.Background(), "tcp", "api.anthropic.com:443"); err == nil || !strings.Contains(err.Error(), "外网安全门控未放行") {
		t.Fatalf("expected ha.sock ErrGateClosed failure, got %v", err)
	}
}

type dynamicInstDirGuest struct {
	*testGuest
	instDir string
}

func (g *dynamicInstDirGuest) InstanceDir() string { return g.instDir }

func TestHostBridgeAutoProxyConfiguredKeepAliveFailClosedAndDynamicHASock(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()
	upAddr := upstream.Listener.Addr().String()

	socksLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socksLn.Close()
	go func() {
		for {
			c, accErr := socksLn.Accept()
			if accErr != nil {
				return
			}
			go func(clientConn net.Conn) {
				defer clientConn.Close()
				hdr := make([]byte, 3)
				if _, rErr := io.ReadFull(clientConn, hdr[:2]); rErr != nil || hdr[0] != 0x05 {
					return
				}
				methods := make([]byte, hdr[1])
				if _, rErr := io.ReadFull(clientConn, methods); rErr != nil {
					return
				}
				_, _ = clientConn.Write([]byte{0x05, 0x00})
				req := make([]byte, 4)
				if _, rErr := io.ReadFull(clientConn, req); rErr != nil || req[1] != 0x01 {
					return
				}
				switch req[3] {
				case 0x01:
					b := make([]byte, 4)
					_, _ = io.ReadFull(clientConn, b)
				case 0x03:
					l := make([]byte, 1)
					_, _ = io.ReadFull(clientConn, l)
					b := make([]byte, l[0])
					_, _ = io.ReadFull(clientConn, b)
				default:
					return
				}
				portBuf := make([]byte, 2)
				_, _ = io.ReadFull(clientConn, portBuf)
				upConn, dErr := net.DialTimeout("tcp", upAddr, 3*time.Second)
				if dErr != nil {
					return
				}
				defer upConn.Close()
				_, _ = clientConn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(upConn, clientConn)
					close(done)
				}()
				_, _ = io.Copy(clientConn, upConn)
				<-done
			}(c)
		}
	}()

	proxyURL, _ := url.Parse("socks5://" + socksLn.Addr().String())
	cloudTarget, err := ParseAndValidateBaseURL("https://api.anthropic.com")
	if err != nil {
		t.Fatal(err)
	}
	baseTLS := upstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	baseTLS.InsecureSkipVerify = true

	// Part 1: Auto mode ServeHTTP closes warm keep-alive connections and fails closed with 503
	// when ProxyResolver reports ProxyConfigured() == true (e.g. proxy core stopped/reloading),
	// even if GateClosed() is false and egressGateCheck is nil.
	t.Run("auto_servehttp_proxy_configured_fail_closed_and_wording", func(t *testing.T) {
		var proxyUp atomic.Bool
		proxyUp.Store(true)
		var directLookups atomic.Int32

		hb := newHostBridge(hostBridgeOptions{
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				if proxyUp.Load() {
					return proxyURL, true, nil
				}
				return nil, false, managedProxyErr{configured: true, gateClosed: false, msg: "托管代理核心未运行"}
			},
			IPLookup: func(context.Context, string) ([]netip.Addr, error) {
				directLookups.Add(1)
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			},
			TLSConfig: baseTLS,
		})
		cfg := hb.buildConfig(StoredProvider{
			ID:          "prov-auto-keepalive",
			NetworkMode: NetworkModeAuto,
			AuthMode:    AuthModeAPIKey,
			APIKey:      "sk-ant-real",
		}, cloudTarget, "tok-auto-ka", "", nil, 0)
		defer cfg.transport.CloseIdleConnections()
		hb.active.Store(cfg)

		// Warm keep-alive pool while proxy is running.
		before := upstreamHits.Load()
		req1 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
		req1.Header.Set("x-api-key", "tok-auto-ka")
		w1 := httptest.NewRecorder()
		hb.ServeHTTP(w1, req1)
		if w1.Code != http.StatusOK || upstreamHits.Load() != before+1 {
			t.Fatalf("expected 200 while proxy up, got code=%d body=%s", w1.Code, w1.Body.String())
		}

		// Proxy stops (configured=true, gateClosed=false): ServeHTTP MUST NOT reuse pooled keep-alive conn.
		proxyUp.Store(false)
		req2 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
		req2.Header.Set("x-api-key", "tok-auto-ka")
		w2 := httptest.NewRecorder()
		hb.ServeHTTP(w2, req2)
		if w2.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when configured proxy is down, got %d body=%s", w2.Code, w2.Body.String())
		}
		if upstreamHits.Load() != before+1 {
			t.Fatalf("pooled keep-alive connection bypassed stopped proxy!")
		}
		if directLookups.Load() != 0 {
			t.Fatalf("unexpected direct DNS fallback when proxy configured")
		}
		body := w2.Body.String()
		if !strings.Contains(body, "直连该接口") || strings.Contains(body, "强制直连") {
			t.Fatalf("expected updated wording 「直连该接口」 without 「强制直连」, got body=%s", body)
		}
	})

	// Part 2: Dynamic ha.sock probing detects ha.sock appearing AFTER buildConfig (late VM boot / restart)
	// and switches traffic onto ha.sock (enforcing cage.ErrGateClosed without fallback).
	t.Run("dynamic_ha_sock_probing_after_buildConfig", func(t *testing.T) {
		instDir := t.TempDir()
		guest := &dynamicInstDirGuest{testGuest: &testGuest{}, instDir: instDir}

		var haDialCalls atomic.Int32
		var haGateClosed atomic.Bool
		origDialHA := dialEgressViaHASock
		dialEgressViaHASock = func(ctx context.Context, sockPath, accountID, targetAddr string) (net.Conn, error) {
			haDialCalls.Add(1)
			if haGateClosed.Load() {
				return nil, cage.ErrGateClosed
			}
			return net.DialTimeout("tcp", upAddr, 3*time.Second)
		}
		defer func() { dialEgressViaHASock = origDialHA }()

		hb := newHostBridge(hostBridgeOptions{
			Guest:           guest,
			UseHASockEgress: true,
			ProxyResolver: func(context.Context) (*url.URL, bool, error) {
				return proxyURL, true, nil
			},
			TLSConfig: baseTLS,
		})
		// buildConfig runs BEFORE ha.sock exists on disk!
		cfg := hb.buildConfig(StoredProvider{
			ID:          "prov-dyn-ha",
			NetworkMode: NetworkModeAuto,
			AuthMode:    AuthModeAPIKey,
			APIKey:      "sk-ant-real",
		}, cloudTarget, "tok-dyn-ha", "", nil, 0)
		defer cfg.transport.CloseIdleConnections()
		hb.active.Store(cfg)

		// 1st request while ha.sock is absent falls through to SOCKS5 proxy and succeeds.
		req1 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
		req1.Header.Set("x-api-key", "tok-dyn-ha")
		w1 := httptest.NewRecorder()
		hb.ServeHTTP(w1, req1)
		if w1.Code != http.StatusOK || haDialCalls.Load() != 0 {
			t.Fatalf("before ha.sock: code=%d haDialCalls=%d body=%s", w1.Code, haDialCalls.Load(), w1.Body.String())
		}

		// VM finishes booting and creates ha.sock.
		haSockPath := filepath.Join(instDir, vzengine.HostAgentSock)
		if err := os.WriteFile(haSockPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}

		// 2nd request must drop pre-boot idle conn and dial through ha.sock dynamically.
		req2 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
		req2.Header.Set("x-api-key", "tok-dyn-ha")
		w2 := httptest.NewRecorder()
		hb.ServeHTTP(w2, req2)
		if w2.Code != http.StatusOK || haDialCalls.Load() != 1 {
			t.Fatalf("after ha.sock appeared: expected 200 via ha.sock (calls=1), got code=%d calls=%d body=%s", w2.Code, haDialCalls.Load(), w2.Body.String())
		}

		// 3rd request: when ha.sock returns cage.ErrGateClosed, fail closed (no direct SOCKS5 fallback).
		cfg.transport.CloseIdleConnections()
		haGateClosed.Store(true)
		req3 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18970/v1/messages", strings.NewReader(`{"model":"claude"}`))
		req3.Header.Set("x-api-key", "tok-dyn-ha")
		w3 := httptest.NewRecorder()
		hb.ServeHTTP(w3, req3)
		if w3.Code == http.StatusOK || haDialCalls.Load() != 2 {
			t.Fatalf("when ha.sock gate closed: expected failure via ha.sock (calls=2), got code=%d calls=%d body=%s", w3.Code, haDialCalls.Load(), w3.Body.String())
		}
	})
}
