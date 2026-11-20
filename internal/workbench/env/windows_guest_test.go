package env

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestWindowsGuestCannotFallBackToLinux(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{}
	})
	if _, err := h.svc.GuestControl(context.Background(), "exit 0", ""); err == nil {
		t.Fatal("Windows ran Linux control")
	}
	if cmd := h.svc.SSHCommand(context.Background(), "-T"); cmd.Err == nil {
		t.Fatal("Windows created Linux SSH command")
	}
	response := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"debian-13"}`, true, true)
	if response.Code != http.StatusConflict || h.svc.Snapshot().ID != "" {
		t.Fatalf("wrong system start: %d %s", response.Code, response.Body.String())
	}
	if core.WindowsWorkbenchRoute("/api/mobile/state") {
		t.Fatal("/api/mobile/state admitted on Windows")
	}
}

func TestWindowsGuestCapabilitiesReportMissingFeatures(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{}
	})
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.windowsState.Available = true
	h.svc.windowsState.ComponentsChecked = time.Now()
	h.svc.windowsState.Capabilities = []string{"clipboard", "terminal"}
	h.svc.windowsState.Components = map[string]WindowsComponentState{
		"clipboard": {Installed: true, Ready: true},
		"terminal":  {Installed: true, Ready: true},
	}
	h.svc.mu.Unlock()

	w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true)
	var status struct {
		System       string                  `json:"guest_system"`
		Capabilities WindowsCapabilitiesView `json:"guest_capabilities"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &status) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	if status.System != guestos.Windows11 || !status.Capabilities.Available["terminal"] || status.Capabilities.Network != "offline" {
		t.Fatalf("wrong status: %#v", status)
	}
	missing := map[string]bool{}
	for _, name := range status.Capabilities.Unavailable {
		missing[name] = true
	}
	for _, name := range []string{"projects", "browser", "network", "claude-cli", "claude-desktop"} {
		if !missing[name] {
			t.Fatalf("%s was reported supported", name)
		}
	}
}

func TestWindowsBrowserRegistrationRequiresInstalledRuntime(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{}
	})
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.windowsState.Available = true
	h.svc.windowsState.ComponentsChecked = time.Now()
	h.svc.windowsState.Capabilities = []string{"browser", "project-mount"}
	caps := h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	if caps.Available["browser"] || caps.Available["editor"] {
		h.svc.mu.Unlock()
		t.Fatal("registration alone advertised an installed browser/editor")
	}
	h.svc.windowsState.Browser = windowsBrowserState{Installed: true, NetworkConfigured: true, EditorInstalled: true}
	h.svc.windowsState.Components = map[string]WindowsComponentState{
		"browser":       {Installed: true, Ready: true},
		"editor":        {Installed: true, Ready: true},
		"project-mount": {Installed: true, Ready: true},
	}
	caps = h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	h.svc.mu.Unlock()
	if !caps.Available["browser"] || !caps.Available["editor"] {
		t.Fatal("installed runtime should be startable before its first window opens")
	}
	if caps.BrowserRunning != nil && *caps.BrowserRunning {
		t.Fatal("an unopened browser was reported running")
	}
}

func TestWindowsGateUsesBoundInstanceDirectory(t *testing.T) {
	dir := t.TempDir()
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{InstanceDirectory: dir}
	})
	if h.svc.InstanceDir() != dir {
		t.Fatalf("Windows instance dir = %q, want %q", h.svc.InstanceDir(), dir)
	}
}

func TestWindowsColdStartWaitsForAgentButNotWrongIdentityOrLockedUser(t *testing.T) {
	for _, result := range []error{nil, errWindowsLoginRequired, errors.New("wrong VM")} {
		attempts := 0
		err := waitWindowsBoot(context.Background(), time.Millisecond, func(context.Context) error {
			attempts++
			if attempts == 1 {
				return errWindowsAgentPending
			}
			return result
		})
		if err != result || attempts != 2 {
			t.Fatalf("result=%v attempts=%d err=%v", result, attempts, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := waitWindowsBoot(ctx, time.Hour, func(context.Context) error { return errWindowsAgentPending }); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled: %v", err)
	}
}

func TestRemoteWindowsViewRespectsAccountAndProjectBoundaries(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{Mode: "remote"}
	})
	guarded := gin.New()
	guarded.Use(
		core.HostCheck(h.svc.origin),
		core.SessionAuth(h.auth.CookieName(), h.auth.SessionToken()),
		core.PlatformGuard(core.PlatformGuardConfig{
			HasWindowsGuest:  true,
			WindowsRemote:    true,
			HasTrustedView:   h.auth.HasTrustedView,
			HasRemoteWinView: h.auth.HasRemoteWindowsView,
		}),
	)
	h.reg.Mount(guarded)

	get := func(path, proof string) int {
		r := httptest.NewRequest(http.MethodGet, h.svc.origin+path, nil)
		r.Header.Set("Origin", h.svc.origin)
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
		r.AddCookie(&http.Cookie{Name: "cage_remote_view_" + r.URL.Port(), Value: proof})
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		return w.Code
	}
	proof := core.RemoteViewProof(h.auth.LauncherToken())
	if code := get("/api/status", core.TrustedViewProof(h.auth.LauncherToken())); code != http.StatusForbidden {
		t.Fatalf("incorrect remote proof: %d", code)
	}
	if code := get("/api/status", proof); code != http.StatusOK {
		t.Fatalf("authenticated Windows remote session: %d", code)
	}
	if !core.WindowsWorkbenchRoute("/api/status") {
		t.Fatal("Windows status route excluded")
	}
}

func TestStoppingRemoteWindowsClosesSessionsAndGate(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{Mode: "remote", InstanceDirectory: t.TempDir()}
	})
	h.svc.SetReady(true)
	if err := h.svc.StopEnvironment(); err != nil {
		t.Fatal(err)
	}
	if h.svc.IsReady() {
		t.Fatal("stopped remote Windows environment stayed ready")
	}
	if h.terminals.closed == 0 || h.browser.closedWin == 0 {
		t.Fatalf("stop did not close terminals=%d browser=%d", h.terminals.closed, h.browser.closedWin)
	}
}
