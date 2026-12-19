package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

type recordingEvents struct {
	mu     sync.Mutex
	events []publishedEvent
}

type publishedEvent struct {
	eventType string
	payload   any
}

func (r *recordingEvents) Publish(eventType string, payload any) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, publishedEvent{eventType: eventType, payload: payload})
	return uint64(len(r.events))
}

func (r *recordingEvents) snapshot() []publishedEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]publishedEvent, len(r.events))
	copy(out, r.events)
	return out
}

type stubSecureLoginGuest struct {
	core.GuestExecutor
	mu              sync.Mutex
	quickCommands   []string
	longCommands    []string
	installed       bool
	displayReady    bool
	running         bool
	engine          string
	statusErr       error
	openErr         error
	installStarted  chan struct{}
	installContinue chan struct{}
}

func (g *stubSecureLoginGuest) EnvironmentDir() string { return "" }
func (g *stubSecureLoginGuest) InstanceDir() string    { return "" }

func (g *stubSecureLoginGuest) GuestQuick(_ context.Context, cmd string) ([]byte, error) {
	g.mu.Lock()
	g.quickCommands = append(g.quickCommands, cmd)
	statusErr := g.statusErr
	openErr := g.openErr
	installed := g.installed
	displayReady := g.displayReady
	running := g.running
	engine := g.engine
	g.mu.Unlock()

	switch {
	case strings.Contains(cmd, "ws-secure-browser status"):
		if statusErr != nil {
			return nil, statusErr
		}
		b, _ := json.Marshal(guestSecureBrowserStatus{
			Installed:        installed,
			DisplayInstalled: displayReady,
			Engine:           engine,
			Running:          running,
			DisplayActive:    running,
		})
		return b, nil
	case strings.Contains(cmd, "ws-secure-browser open"):
		if openErr != nil {
			return []byte(`{"ok":false,"error":"launch failed"}`), openErr
		}
		g.mu.Lock()
		g.running = true
		if g.engine == "" {
			g.engine = "firefox-esr"
		}
		eng := g.engine
		g.mu.Unlock()
		b, _ := json.Marshal(guestSecureBrowserStatus{
			OK:               true,
			Installed:        true,
			DisplayInstalled: true,
			Engine:           eng,
			Running:          true,
			DisplayActive:    true,
		})
		return b, nil
	case strings.Contains(cmd, "ws-secure-browser resize"):
		return []byte(`{"ok":true,"width":1280,"height":800}`), nil
	case strings.Contains(cmd, "ws-secure-browser close"):
		g.mu.Lock()
		g.running = false
		g.mu.Unlock()
		return []byte(`{"ok":true,"running":false,"display_stopped":true}`), nil
	case strings.Contains(cmd, "ws-secure-browser cleanup-account"):
		return []byte(`{"ok":true,"removed":true}`), nil
	default:
		return []byte(`{"ok":true}`), nil
	}
}

func (g *stubSecureLoginGuest) Guest(_ context.Context, cmd string) ([]byte, error) {
	g.mu.Lock()
	g.longCommands = append(g.longCommands, cmd)
	started := g.installStarted
	cont := g.installContinue
	g.mu.Unlock()

	if strings.Contains(cmd, "ws-secure-browser ensure-installed") {
		if started != nil {
			select {
			case <-started:
			default:
				close(started)
			}
		}
		if cont != nil {
			<-cont
		}
		g.mu.Lock()
		g.installed = true
		g.displayReady = true
		if g.engine == "" {
			g.engine = "firefox-esr"
		}
		eng := g.engine
		g.mu.Unlock()
		b, _ := json.Marshal(guestSecureBrowserStatus{
			OK:               true,
			Installed:        true,
			DisplayInstalled: true,
			Engine:           eng,
		})
		return b, nil
	}
	return []byte(`{"ok":true}`), nil
}

func newSecureLoginRouter(t *testing.T, svc *Service) (*gin.Engine, *openapi.Registry) {
	t.Helper()
	engine := gin.New()
	reg := openapi.NewRegistry("Secure Login Test", "test")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return engine, reg
}

func TestSecureLoginHTTPRoutesLifecycleOriginRedactionAndIdleReclaim(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	events := &recordingEvents{}
	guest := &stubSecureLoginGuest{installed: false, displayReady: false}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		Events:  events,
	})
	defer svc.Close()
	svc.secureLoginCtrl().idleTimeout = 80 * time.Millisecond

	router, reg := newSecureLoginRouter(t, svc)

	// Verify OpenAPI spec includes all 4 frozen /api/browser/secure-login* endpoints.
	spec := reg.Spec()
	for _, path := range []string{
		"/api/browser/secure-login",
		"/api/browser/secure-login/open",
		"/api/browser/secure-login/close",
		"/api/browser/secure-login/resize",
	} {
		if _, ok := spec.Paths[path]; !ok {
			t.Fatalf("OpenAPI spec missing frozen secure login path %q", path)
		}
	}

	// 1. POST /api/browser/secure-login/open triggers on-demand install -> start -> ready,
	// strips OAuth query/code/state to origin, and passes URL via stdin (never sudo argv).
	acctID := "0123456789abcdef01234567"
	secretOAuthURL := "https://claude.ai/oauth/authorize?client_id=abc&state=SECRET_STATE&code=SECRET_CODE&redirect_uri=http%3A%2F%2Flocalhost%3A45123%2Fcallback"
	openReqBody, _ := json.Marshal(SecureLoginOpenRequest{
		URL:       secretOAuthURL,
		AccountID: acctID,
		Source:    SecureLoginSourceGoogleFallback,
	})
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/browser/secure-login/open", bytes.NewReader(openReqBody))
	req.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /open status = %d body=%s", w.Code, w.Body.String())
	}
	var st SecureLoginStatusResponse
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal open response: %v", err)
	}
	if !st.Active || st.Phase != SecureLoginPhaseReady || st.Engine != "firefox-esr" || st.AccountID != acctID {
		t.Fatalf("unexpected open state: %+v", st)
	}
	if st.URL != "https://claude.ai" {
		t.Fatalf("expected sanitized origin URL https://claude.ai, got %q", st.URL)
	}

	// Verify stdin pipe was used and no secret query was broadcasted over Control WS.
	guest.mu.Lock()
	if len(guest.longCommands) != 1 || !strings.Contains(guest.longCommands[0], "ensure-installed") {
		t.Fatalf("expected ensure-installed invocation, got %v", guest.longCommands)
	}
	foundStdinOpen := false
	for _, cmd := range guest.quickCommands {
		if strings.Contains(cmd, "ws-secure-browser open") {
			if !strings.Contains(cmd, "--url-stdin") {
				t.Fatalf("expected --url-stdin in open command, got %s", cmd)
			}
			foundStdinOpen = true
		}
	}
	guest.mu.Unlock()
	if !foundStdinOpen {
		t.Fatal("missing ws-secure-browser open command")
	}

	evList := events.snapshot()
	phases := make([]string, 0, len(evList))
	for _, ev := range evList {
		if ev.eventType != SecureLoginEventType {
			continue
		}
		payloadBytes, _ := json.Marshal(ev.payload)
		if strings.Contains(string(payloadBytes), "SECRET_STATE") || strings.Contains(string(payloadBytes), "SECRET_CODE") {
			t.Fatalf("Control WS secure_login_state leaked OAuth secret: %s", string(payloadBytes))
		}
		if sPayload, ok := ev.payload.(SecureLoginStatusResponse); ok {
			phases = append(phases, sPayload.Phase)
		}
	}
	wantPhases := []string{SecureLoginPhaseInstalling, SecureLoginPhaseStarting, SecureLoginPhaseReady}
	if strings.Join(phases, ",") != strings.Join(wantPhases, ",") {
		t.Fatalf("broadcast phases = %v, want %v", phases, wantPhases)
	}

	// 2. POST /api/browser/secure-login/resize calls xrandr resize and resets idle timer.
	wResize := httptest.NewRecorder()
	reqResize := httptest.NewRequest(http.MethodPost, "/api/browser/secure-login/resize", strings.NewReader(`{"width":1280,"height":800,"scale":2}`))
	reqResize.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(wResize, reqResize)
	if wResize.Code != http.StatusOK {
		t.Fatalf("POST /resize status = %d body=%s", wResize.Code, wResize.Body.String())
	}

	// 3. Wait for idle reclaim timer to stop Firefox + display and publish idle state.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cur := svc.SecureLoginStatus(context.Background())
		if !cur.Active && cur.Phase == SecureLoginPhaseIdle {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if cur := svc.SecureLoginStatus(context.Background()); cur.Active || cur.Phase != SecureLoginPhaseIdle {
		t.Fatalf("expected idle reclaim to reset pod to idle, got %+v", cur)
	}

	// 4. GET /api/browser/secure-login and explicit POST /close work cleanly.
	wGet := httptest.NewRecorder()
	router.ServeHTTP(wGet, httptest.NewRequest(http.MethodGet, "/api/browser/secure-login", nil))
	if wGet.Code != http.StatusOK {
		t.Fatalf("GET /secure-login status = %d", wGet.Code)
	}
	wClose := httptest.NewRecorder()
	reqClose := httptest.NewRequest(http.MethodPost, "/api/browser/secure-login/close", strings.NewReader(`{"stop_display":true}`))
	reqClose.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(wClose, reqClose)
	if wClose.Code != http.StatusOK {
		t.Fatalf("POST /close status = %d", wClose.Code)
	}
}

func TestGuestOpenBridgeRoutesClaudeOAuthToVMSecureLoginAndBroadcastsFinish(t *testing.T) {
	hostToken := strings.Repeat("d", 64)
	guestToken := strings.Repeat("e", 64)
	acctID := "fedcba0123456789fedcba01"

	var electronLoginOpens int
	electronSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/runtime-policy", "/login-finish", "/account-cleanup":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/login-open":
			electronLoginOpens++
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"fallback-tab"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer electronSrv.Close()

	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.SetToken(guestToken)
	events := &recordingEvents{}
	guest := &stubSecureLoginGuest{installed: true, displayReady: true, engine: "firefox-esr"}

	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		Events:  events,
	})
	defer svc.Close()
	if err := svc.SetHostBrowser(electronSrv.URL, hostToken, "electron"); err != nil {
		t.Fatalf("SetHostBrowser: %v", err)
	}

	svc.mu.Lock()
	bridgeAddr := svc.guestOpenBridge.Addr()
	svc.mu.Unlock()

	// 1. /login-open routes into VM Secure Login Pod (0 calls to Electron /login-open).
	oauthURL := "https://claude.ai/oauth/authorize?code_challenge=xyz&redirect_uri=" + url.QueryEscape("http://localhost:43219/callback")
	body, _ := json.Marshal(map[string]string{
		"url":        oauthURL,
		"login":      acctID,
		"account_id": acctID,
	})
	req, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-open", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+guestToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /login-open: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/login-open status = %d, want 200", resp.StatusCode)
	}
	if electronLoginOpens != 0 {
		t.Fatalf("expected VM secure login pod to handle OAuth without calling Electron, got %d Electron calls", electronLoginOpens)
	}
	st := svc.SecureLoginStatus(context.Background())
	if !st.Active || st.Phase != SecureLoginPhaseReady || st.Source != SecureLoginSourceOAuth || st.AccountID != acctID || st.URL != "https://claude.ai" {
		t.Fatalf("unexpected secure login state after /login-open: %+v", st)
	}

	// 2. /login-finish marks oauth_completed=true and broadcasts secure_login_state.
	finBody, _ := json.Marshal(map[string]string{"login": acctID})
	reqFin, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-finish", bytes.NewReader(finBody))
	reqFin.Header.Set("Authorization", "Bearer "+guestToken)
	reqFin.Header.Set("Content-Type", "application/json")
	respFin, err := http.DefaultClient.Do(reqFin)
	if err != nil {
		t.Fatalf("POST /login-finish: %v", err)
	}
	_ = respFin.Body.Close()
	if respFin.StatusCode != http.StatusOK {
		t.Fatalf("/login-finish status = %d, want 200", respFin.StatusCode)
	}
	stAfter := svc.SecureLoginStatus(context.Background())
	if !stAfter.OAuthCompleted {
		t.Fatalf("expected oauth_completed=true after /login-finish, got %+v", stAfter)
	}

	// 3. When VM secure browser is unavailable, /login-open safely falls back to host Electron.
	guest.mu.Lock()
	guest.statusErr = errors.New("ws-secure-browser missing")
	guest.mu.Unlock()
	reqFallback, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-open", bytes.NewReader(body))
	reqFallback.Header.Set("Authorization", "Bearer "+guestToken)
	reqFallback.Header.Set("Content-Type", "application/json")
	respFallback, err := http.DefaultClient.Do(reqFallback)
	if err != nil {
		t.Fatalf("POST /login-open fallback: %v", err)
	}
	_ = respFallback.Body.Close()
	if respFallback.StatusCode != http.StatusOK || electronLoginOpens != 1 {
		t.Fatalf("expected safe Electron fallback, status=%d electronLoginOpens=%d", respFallback.StatusCode, electronLoginOpens)
	}
}

func TestBuildRuntimePolicyIncludesPerAccountPoliciesAndCleanupRemovesVMProfile(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	profile := rt.Profile()

	// Write base config.json with US defaults.
	baseCfg := cage.DefaultConfig()
	baseCfg.Timezone = "America/Los_Angeles"
	baseCfg.BrowserLanguage = "en-US"
	if err := core.WritePrivate(rt.ConfigPath(), baseCfg); err != nil {
		t.Fatalf("write config: %v", err)
	}

	// Create accounts bound to JP (by node ID), DE (by node ID), and SG (by legacy node Name).
	acctJP := "111111111111111111111111"
	acctDE := "222222222222222222222222"
	acctSG := "333333333333333333333333"
	acctJSON := map[string]any{
		"accounts": []map[string]any{
			{"id": acctJP, "enabled": true, "bound_exit_node": "node-jp"},
			{"id": acctDE, "enabled": true, "bound_exit_node": "node-de"},
			{"id": acctSG, "enabled": true, "bound_exit_node": "Singapore-01"},
		},
	}
	if err := core.WritePrivate(filepath.Join(profile, "claude-accounts.json"), acctJSON); err != nil {
		t.Fatalf("write claude-accounts.json: %v", err)
	}
	store := managedproxy.Store{
		Version: 1,
		Port:    17896,
		Auth:    managedproxy.Token(),
		Sources: []managedproxy.Source{
			{
				ID: "src-1",
				Nodes: []managedproxy.Node{
					{ID: "node-sg", Name: "Singapore-01"},
				},
			},
		},
		ExitPolicies: map[string]cage.ExitPolicy{
			"node-jp": {CountryCode: "JP", Timezone: "Asia/Tokyo"},
			"node-de": {CountryCode: "DE", Timezone: "Europe/Berlin"},
			"node-sg": {CountryCode: "SG", Timezone: "Asia/Singapore"},
		},
	}
	if err := os.MkdirAll(managedproxy.Dir(profile), 0o700); err != nil {
		t.Fatalf("mkdir proxy dir: %v", err)
	}
	if err := core.WritePrivate(filepath.Join(managedproxy.Dir(profile), "sources.json"), store); err != nil {
		t.Fatalf("save managedproxy store: %v", err)
	}

	guest := &stubSecureLoginGuest{installed: true, displayReady: true, engine: "firefox-esr"}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
	})
	defer svc.Close()

	pol := svc.BuildRuntimePolicy()
	if got := pol.AccountPolicies["default"]; got.Timezone != "America/Los_Angeles" || got.Language != "en-US" {
		t.Fatalf("unexpected default account policy: %+v", got)
	}
	if got := pol.AccountPolicies[acctJP]; got.Timezone != "Asia/Tokyo" || got.Language != "ja-JP" || got.AcceptLanguages != "ja-JP,ja,en-US,en" {
		t.Fatalf("unexpected JP account policy: %+v", got)
	}
	if got := pol.AccountPolicies[acctDE]; got.Timezone != "Europe/Berlin" || got.Language != "de-DE" || got.AcceptLanguages != "de-DE,de,en-US,en" {
		t.Fatalf("unexpected DE account policy: %+v", got)
	}
	if got := pol.AccountPolicies[acctSG]; got.Timezone != "Asia/Singapore" || got.Language != "en-SG" || got.AcceptLanguages != "en-SG,en" {
		t.Fatalf("unexpected SG (name-bound) account policy: %+v", got)
	}

	// CleanupHostAccount must clean up VM secure-profiles/<acctJP> even outside host-browser mode.
	if err := svc.CleanupHostAccount(context.Background(), acctJP); err != nil {
		t.Fatalf("CleanupHostAccount: %v", err)
	}
	guest.mu.Lock()
	foundCleanup := false
	for _, cmd := range guest.quickCommands {
		if strings.Contains(cmd, "ws-secure-browser cleanup-account") && strings.Contains(cmd, acctJP) {
			foundCleanup = true
		}
	}
	guest.mu.Unlock()
	if !foundCleanup {
		t.Fatalf("expected CleanupHostAccount to run ws-secure-browser cleanup-account for %s, commands=%v", acctJP, guest.quickCommands)
	}
}

func TestSecureLoginAsyncInstallCancelledByCloseDoesNotResurrect(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	events := &recordingEvents{}
	guest := &stubSecureLoginGuest{
		installed:       false,
		displayReady:    false,
		installStarted:  make(chan struct{}),
		installContinue: make(chan struct{}),
	}
	svc := New(Deps{
		Runtime: rt,
		Guest:   guest,
		Events:  events,
	})
	defer svc.Close()

	acctID := "abcdefabcdefabcdefabcdef"
	oauthURL := "https://claude.ai/oauth/authorize?redirect_uri=" + url.QueryEscape("http://localhost:45678/callback")
	st, handled, err := svc.OpenSecureLoginForOAuth(context.Background(), acctID, oauthURL, acctID)
	if err != nil || !handled || st.Phase != SecureLoginPhaseInstalling {
		t.Fatalf("expected async installing start, got st=%+v handled=%v err=%v", st, handled, err)
	}

	// Wait until the background goroutine is actively running ensure-installed.
	select {
	case <-guest.installStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for background ensure-installed to start")
	}

	// User closes the secure login pod while installation is still in flight.
	closeDone := make(chan SecureLoginStatusResponse, 1)
	go func() {
		res, _ := svc.CloseSecureLogin(context.Background(), true)
		closeDone <- res
	}()

	// Let the background install finish after CloseSecureLogin bumped generation.
	time.Sleep(25 * time.Millisecond)
	close(guest.installContinue)

	select {
	case closedSt := <-closeDone:
		if closedSt.Active || closedSt.Phase != SecureLoginPhaseIdle {
			t.Fatalf("expected CloseSecureLogin to settle idle, got %+v", closedSt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for CloseSecureLogin")
	}

	// Verify Firefox was NEVER launched and state stayed idle.
	guest.mu.Lock()
	for _, cmd := range guest.quickCommands {
		if strings.Contains(cmd, "ws-secure-browser open") {
			guest.mu.Unlock()
			t.Fatalf("cancelled async install unexpectedly launched Firefox: %s", cmd)
		}
	}
	guest.mu.Unlock()

	finalSt := svc.SecureLoginStatus(context.Background())
	if finalSt.Active || finalSt.Phase != SecureLoginPhaseIdle {
		t.Fatalf("expected final state to remain idle after cancelled install, got %+v", finalSt)
	}
}
