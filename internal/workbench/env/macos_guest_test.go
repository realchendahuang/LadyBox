package env

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMacOSConnectionIgnoresSSHConfigOverrides(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "devuser"}
	})
	if err := os.MkdirAll(h.svc.InstanceDir(), 0700); err != nil {
		t.Fatal(err)
	}
	cfg := "Host lima-mac\n  User root\n  HostName 192.0.2.1\n  Port 54432\n  ProxyCommand false\n  StrictHostKeyChecking no\n  ForwardAgent yes\n"
	if err := os.WriteFile(filepath.Join(h.svc.InstanceDir(), "ssh.config"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := h.svc.SSHCommand(context.Background(), "-tt", h.svc.SSHTarget(), "--", "uname -s")
	for _, value := range []string{os.DevNull, "54432", "devuser", "Hostname=127.0.0.1", "HostKeyAlias=cage-macos", "StrictHostKeyChecking=yes", "ForwardAgent=no", "ClearAllForwardings=yes", "cage-macos"} {
		if !slices.Contains(cmd.Args, value) {
			t.Errorf("bound SSH missing %q in %v", value, cmd.Args)
		}
	}
	for _, value := range []string{"192.0.2.1", "root", "ForwardAgent=yes", "StrictHostKeyChecking=no", "lima-mac"} {
		if slices.Contains(cmd.Args, value) {
			t.Errorf("untrusted override %q used in %v", value, cmd.Args)
		}
	}
	if !slices.Contains(cmd.Args, "UserKnownHostsFile="+strconv.Quote(filepath.Join(h.svc.profile, "macos-known-hosts"))) {
		t.Fatal("missing profile-scoped host key")
	}
	for _, bad := range []string{"", "Port 0", "Port 65536", "Port 22\nPort 23", "Port 22 -o Anything"} {
		if _, err := guestos.MacOSSSHPort([]byte(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestMacOSWorkbenchLocalViewIsolation(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "guestdev"}
	})
	guarded := gin.New()
	guarded.Use(
		core.HostCheck(h.svc.origin),
		core.SecurityHeaders(h.svc.origin),
		core.OriginCheck(h.svc.origin),
		core.SessionAuth(h.auth.CookieName(), h.auth.SessionToken()),
		core.PlatformGuard(core.PlatformGuardConfig{
			HasMacOSGuest:    true,
			MacSetupPending:  h.svc.MacSetupPending,
			HasTrustedView:   h.auth.HasTrustedView,
			HasRemoteWinView: h.auth.HasRemoteWindowsView,
		}),
	)
	h.reg.Mount(guarded)

	check := func(path string, trusted bool, want int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, h.svc.origin+path, nil)
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
		if trusted {
			r.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.auth.LauncherToken())})
		}
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("%s trusted=%v: got %d; want %d (%s)", path, trusted, w.Code, want, w.Body.String())
		}
		if path == "/api/status" && trusted && !strings.Contains(w.Body.String(), `"guest_system":"macos"`) {
			t.Fatal("trusted view did not select the macOS workbench")
		}
	}
	check("/api/status", false, http.StatusForbidden)
	check("/api/status", true, http.StatusOK)

	w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true)
	var status struct {
		MacOSGuestUser string `json:"macos_guest_user"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil || status.MacOSGuestUser != "guestdev" {
		t.Fatalf("actual guest login was not returned: %s", w.Body.String())
	}
	if !core.MacOSWorkbenchRoute("/api/input/files/browser/chunks") || core.MacOSWorkbenchRoute("/api/input/files/desktop/chunks") {
		t.Fatal("native browser upload route boundary mismatch")
	}
}

func TestInitialMacSetupQuarantinesRegularWorkbench(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{User: "cageuser", Instance: "mac", SetupID: "new"}
	})
	guarded := gin.New()
	guarded.Use(
		core.HostCheck(h.svc.origin),
		core.SessionAuth(h.auth.CookieName(), h.auth.SessionToken()),
		core.PlatformGuard(core.PlatformGuardConfig{
			HasMacOSGuest:    true,
			MacSetupPending:  h.svc.MacSetupPending,
			HasTrustedView:   h.auth.HasTrustedView,
			HasRemoteWinView: h.auth.HasRemoteWindowsView,
		}),
	)
	for _, stub := range []string{"/api/browser/tabs", "/api/terminals", "/api/projects/open", "/api/safety/check", "/api/macos/claude/window"} {
		guarded.GET(stub, func(c *gin.Context) { c.Status(http.StatusOK) })
	}
	h.reg.Mount(guarded)

	for _, path := range []string{"/api/browser/tabs", "/api/terminals", "/api/macos/login", "/api/projects/open", "/api/safety/check", "/api/macos/claude/window"} {
		r := httptest.NewRequest(http.MethodGet, h.svc.origin+path, nil)
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.auth.LauncherToken())})
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		if w.Code != http.StatusConflict {
			t.Errorf("setup exposed %s: %d", path, w.Code)
		}
	}

	h.svc.macosGuest.SetupID = ""
	for _, action := range []string{"open", "finish", "frame", "fill-password"} {
		w := h.req(http.MethodPost, "/api/macos/first-setup", h.svc.origin, `{"action":"`+action+`"}`, true, true)
		if w.Code != http.StatusGone {
			t.Errorf("completed setup allowed %s: %d %s", action, w.Code, w.Body.String())
		}
	}
}

func TestMacOSSetupAdministratorIdentity(t *testing.T) {
	for _, user := range []string{"devuser", "wsprovision"} {
		t.Run(user, func(t *testing.T) {
			h := newTestHarness(t, func(d *Deps) {
				d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
			})
			if err := os.MkdirAll(h.svc.InstanceDir(), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(h.svc.InstanceDir(), "ssh.config"), []byte("User "+user+"\nPort 12345\n"), 0600); err != nil {
				t.Fatal(err)
			}
			cmd := h.svc.macOSSetupAdminCommand(t.Context())
			if cmd.Err != nil {
				t.Fatal(cmd.Err)
			}
			if !slices.Contains(cmd.Args, user) || cmd.Args[len(cmd.Args)-1] != "exec /usr/bin/sudo -S -p '' /usr/local/libexec/ws-finish-initial-setup < /Users/"+user+"/password" {
				t.Fatalf("incorrect setup identity: %v", cmd.Args)
			}
		})
	}
}

func TestMacOSComponentDriftFromReceipt(t *testing.T) {
	required := cage.GuestManifest{Protocol: 1, Revision: "7edc041c", AppVersion: "0.1.7"}
	for name, test := range map[string]struct {
		receipt string
		drifted bool
	}{
		"current":            {`{"protocol":1,"revision":"7edc041c","app_version":"0.1.7","system":"macos"}`, false},
		"older app version":  {`{"protocol":1,"revision":"7edc041c","app_version":"0.1.7-rc.1","system":"macos"}`, false},
		"older revision":     {`{"protocol":1,"revision":"dd93682c","app_version":"0.1.7-rc.1","system":"macos"}`, true},
		"other protocol":     {`{"protocol":2,"revision":"7edc041c","system":"macos"}`, true},
		"other system":       {`{"protocol":1,"revision":"7edc041c","system":"windows11"}`, true},
		"missing receipt":    {`null`, true},
		"unreadable receipt": {`not json`, true},
	} {
		if got := macOSComponentsDrifted([]byte(test.receipt), required); got != test.drifted {
			t.Errorf("%s: drifted=%v, want %v", name, got, test.drifted)
		}
	}
}
