package accounts

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
)

type mockConcurrentGuest struct {
	instDir string
	guestFn func(context.Context, string) ([]byte, error)
}

func (m *mockConcurrentGuest) Guest(ctx context.Context, cmd string) ([]byte, error) {
	if m.guestFn != nil {
		return m.guestFn(ctx, cmd)
	}
	return nil, nil
}
func (m *mockConcurrentGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	return m.Guest(ctx, cmd)
}
func (m *mockConcurrentGuest) GuestControl(ctx context.Context, script, _ string) ([]byte, error) {
	return m.Guest(ctx, script)
}
func (m *mockConcurrentGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (m *mockConcurrentGuest) SSHCommand(context.Context, ...string) *exec.Cmd { return nil }
func (m *mockConcurrentGuest) SSHCommandWithForwarding(context.Context, ...string) *exec.Cmd {
	return nil
}
func (m *mockConcurrentGuest) SSHTarget() string                      { return "" }
func (m *mockConcurrentGuest) LinuxTemplate(string) (string, error)   { return "", nil }
func (m *mockConcurrentGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (m *mockConcurrentGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (m *mockConcurrentGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (m *mockConcurrentGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (m *mockConcurrentGuest) EnvironmentDir() string             { return "" }
func (m *mockConcurrentGuest) InstanceDir() string                { return m.instDir }
func (m *mockConcurrentGuest) Workspace() string                  { return "" }

type locationOverrideSafety struct {
	*fakeSafety
	loc *core.Location
}

func (s *locationOverrideSafety) LocationSnapshot() *core.Location {
	return s.loc
}

func extractGuestNetnsJSON(t *testing.T, script string) map[string]guestAccountNetnsEntry {
	t.Helper()
	const prefix = "printf '%s\\n' "
	const suffix = " | sudo tee /etc/workbench/account-netns.json"
	start := strings.Index(script, prefix)
	end := strings.Index(script, suffix)
	if start < 0 || end <= start+len(prefix) {
		t.Fatalf("could not extract account-netns.json payload from script: %s", script)
	}
	quoted := script[start+len(prefix) : end]
	// Unquote single-quoted POSIX shell string produced by shellescape.Quote.
	raw := quoted
	if len(raw) >= 2 && raw[0] == '\'' && raw[len(raw)-1] == '\'' {
		raw = strings.ReplaceAll(raw[1:len(raw)-1], "'\"'\"'", "'")
	}
	var parsed map[string]guestAccountNetnsEntry
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		t.Fatalf("unmarshal extracted account-netns.json %q: %v", raw, err)
	}
	return parsed
}

func TestSyncConcurrentAccountExitsAllowsMultiAccountParallelExits(t *testing.T) {
	h := newTestHarness(t)
	profile := h.runtime.Profile()

	store := managedproxy.Store{
		Version:  1,
		Selected: "node-us",
		Port:     17890,
		Auth:     managedproxy.Token(),
		Sources: []managedproxy.Source{{
			ID:   "src-1",
			Name: "test-sub",
			Nodes: []managedproxy.Node{
				{ID: "node-us", Name: "US-Res", Type: "socks5", Config: map[string]any{"name": "US-Res", "type": "socks5", "server": "1.1.1.1", "port": 1080}},
				{ID: "node-jp", Name: "JP-Res", Type: "socks5", Config: map[string]any{"name": "JP-Res", "type": "socks5", "server": "2.2.2.2", "port": 1080}},
			},
		}},
	}
	if err := store.Save(profile); err != nil {
		t.Fatalf("save managedproxy store: %v", err)
	}

	instDir, err := os.MkdirTemp("/tmp", "lb-ce-*")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(instDir) })
	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatalf("listen mock ha.sock: %v", err)
	}
	defer ln.Close()
	var received []cage.AccountRouteSpec
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/egress/routes", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Routes []cage.AccountRouteSpec `json:"routes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		received = body.Routes
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"routes":[]}`))
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	defer srv.Close()

	var guestNetnsScript string
	h.svc.deps.Guest = &mockConcurrentGuest{
		instDir: instDir,
		guestFn: func(_ context.Context, cmd string) ([]byte, error) {
			if strings.Contains(cmd, "account-netns.json") {
				guestNetnsScript = cmd
			}
			return nil, nil
		},
	}

	acctUS := ClaudeAccount{
		ID:            "aaaaaaaaaaaaaaaaaaaaaaaa",
		Source:        "managed",
		ProfileID:     "aaaaaaaaaaaaaaaaaaaaaaaa",
		Email:         "us@example.com",
		Label:         "US Account",
		Enabled:       true,
		BoundExitNode: "node-us",
	}
	acctJP := ClaudeAccount{
		ID:            "bbbbbbbbbbbbbbbbbbbbbbbb",
		Source:        "managed",
		ProfileID:     "bbbbbbbbbbbbbbbbbbbbbbbb",
		Email:         "jp@example.com",
		Label:         "JP Account",
		Enabled:       true,
		BoundExitNode: "node-jp",
	}
	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts: []ClaudeAccount{acctUS, acctJP},
	}); err != nil {
		t.Fatalf("save accounts: %v", err)
	}

	// Before concurrent exit sync, acctJP (bound to non-selected node-jp) must fail closed.
	if err := h.svc.claudeExitBindingError(&acctJP); err == nil {
		t.Fatalf("expected fail-closed error for acctJP before concurrent exit sync")
	}

	routes, err := h.svc.SyncConcurrentAccountExits(context.Background())
	if err != nil {
		t.Fatalf("SyncConcurrentAccountExits: %v", err)
	}
	if len(routes) != 2 || len(received) != 2 {
		t.Fatalf("expected 2 concurrent routes pushed to ha.sock, got routes=%d received=%d", len(routes), len(received))
	}
	if routes[0].GuestIP == routes[1].GuestIP {
		t.Fatalf("concurrent accounts must receive distinct guest netns IPs: %+v", routes)
	}
	if !strings.Contains(guestNetnsScript, "192.168.105.100") || !strings.Contains(guestNetnsScript, "192.168.105.101") {
		t.Fatalf("expected guest account-netns.json sync with distinct IPs, got: %s", guestNetnsScript)
	}

	netns := extractGuestNetnsJSON(t, guestNetnsScript)
	if netns[acctUS.ID].Timezone != "America/Los_Angeles" || netns[acctUS.ID].Locale != "en_US.UTF-8" {
		t.Fatalf("unexpected US timezone/locale: %+v", netns[acctUS.ID])
	}
	if netns[acctJP.ID].Timezone != "Asia/Tokyo" || netns[acctJP.ID].Locale != "ja_JP.UTF-8" {
		t.Fatalf("unexpected JP timezone/locale: %+v", netns[acctJP.ID])
	}

	if err := h.svc.claudeExitBindingError(&acctUS); err != nil {
		t.Fatalf("acctUS failed binding check after sync: %v", err)
	}
	if err := h.svc.claudeExitBindingError(&acctJP); err != nil {
		t.Fatalf("acctJP should be allowed concurrently after sync, got: %v", err)
	}
	_ = os.Remove(haSock)
}

func TestSyncConcurrentAccountExitsTimezoneAndLocaleResolutionAndNoOverrideForUnbound(t *testing.T) {
	h := newTestHarness(t)
	profile := h.runtime.Profile()

	store := managedproxy.Store{
		Version:  1,
		Selected: "node-selected",
		Port:     17890,
		Auth:     managedproxy.Token(),
		ExitPolicies: map[string]exitpolicy.Policy{
			// Exact timezone in ExitPolicy must beat node name hint ("US-LosAngeles").
			"node-policy-tz": {Mode: "dynamic", Scope: "country", CountryCode: "US", Timezone: "America/New_York"},
			// Country-only ExitPolicy resolves canonical country timezone + proxy.LanguageSuggestion locale.
			"node-policy-jp": {Mode: "dynamic", Scope: "country", CountryCode: "JP"},
			// Country + Region policy refines US timezone.
			"node-policy-tx": {Mode: "dynamic", Scope: "region", CountryCode: "US", Region: "Texas", City: "Dallas"},
		},
		Sources: []managedproxy.Source{{
			ID:   "src-1",
			Name: "multi-region",
			Nodes: []managedproxy.Node{
				{ID: "node-selected", Name: "generic-selected", Type: "socks5", Config: map[string]any{"name": "generic-selected", "type": "socks5", "server": "1.1.1.1", "port": 1080}},
				{ID: "node-policy-tz", Name: "US-LosAngeles-FakeLabel", Type: "socks5", Config: map[string]any{"name": "US-LosAngeles-FakeLabel", "type": "socks5", "server": "1.1.1.2", "port": 1080}},
				{ID: "node-policy-jp", Name: "Custom-Node-2", Type: "socks5", Config: map[string]any{"name": "Custom-Node-2", "type": "socks5", "server": "1.1.1.3", "port": 1080}},
				{ID: "node-policy-tx", Name: "Custom-Node-3", Type: "socks5", Config: map[string]any{"name": "Custom-Node-3", "type": "socks5", "server": "1.1.1.4", "port": 1080}},
				{ID: "node-flag-de", Name: "🇩🇪 法兰克福 01", Type: "socks5", Config: map[string]any{"name": "🇩🇪 法兰克福 01", "type": "socks5", "server": "1.1.1.5", "port": 1080}},
				{ID: "node-ledger-gb", Name: "residential-primary", Type: "socks5", Config: map[string]any{"name": "residential-primary", "type": "socks5", "server": "1.1.1.6", "port": 1080}},
				{ID: "node-unknown", Name: "ID-01-NO-TLS-my-node", Type: "socks5", Config: map[string]any{"name": "ID-01-NO-TLS-my-node", "type": "socks5", "server": "1.1.1.7", "port": 1080}},
			},
		}},
	}
	if err := store.Save(profile); err != nil {
		t.Fatalf("save managedproxy store: %v", err)
	}

	h.svc.deps.Safety = &locationOverrideSafety{
		fakeSafety: h.safety,
		loc: &core.Location{
			IP:              "198.51.100.10",
			CountryCode:     "SG",
			Timezone:        "Asia/Singapore",
			SuggestedLocale: "en_SG.UTF-8",
		},
	}

	var guestNetnsScript string
	h.svc.deps.Guest = &mockConcurrentGuest{
		guestFn: func(_ context.Context, cmd string) ([]byte, error) {
			if strings.Contains(cmd, "account-netns.json") {
				guestNetnsScript = cmd
			}
			return nil, nil
		},
	}

	acctSelected := ClaudeAccount{ID: "111111111111111111111111", Source: "managed", ProfileID: "111111111111111111111111", Enabled: true, BoundExitNode: "node-selected"}
	acctPolicyTZ := ClaudeAccount{ID: "222222222222222222222222", Source: "managed", ProfileID: "222222222222222222222222", Enabled: true, BoundExitNode: "node-policy-tz"}
	acctPolicyJP := ClaudeAccount{ID: "333333333333333333333333", Source: "managed", ProfileID: "333333333333333333333333", Enabled: true, BoundExitNode: "node-policy-jp"}
	acctPolicyTX := ClaudeAccount{ID: "444444444444444444444444", Source: "managed", ProfileID: "444444444444444444444444", Enabled: true, BoundExitNode: "node-policy-tx"}
	acctFlagDE := ClaudeAccount{ID: "555555555555555555555555", Source: "managed", ProfileID: "555555555555555555555555", Enabled: true, BoundExitNode: "node-flag-de"}
	acctLedgerGB := ClaudeAccount{ID: "666666666666666666666666", Source: "managed", ProfileID: "666666666666666666666666", Enabled: true, BoundExitNode: "node-ledger-gb"}
	acctUnknown := ClaudeAccount{ID: "777777777777777777777777", Source: "managed", ProfileID: "777777777777777777777777", Enabled: true, BoundExitNode: "node-unknown"}
	acctUnbound := ClaudeAccount{ID: "888888888888888888888888", Source: "managed", ProfileID: "888888888888888888888888", Enabled: true, BoundExitNode: ""}

	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts: []ClaudeAccount{acctSelected, acctPolicyTZ, acctPolicyJP, acctPolicyTX, acctFlagDE, acctLedgerGB, acctUnknown, acctUnbound},
	}); err != nil {
		t.Fatalf("save accounts: %v", err)
	}

	// Seed exit ledger observation for acctLedgerGB.
	h.svc.state.mu.Lock()
	h.svc.recordAccountExitIPLocked(acctLedgerGB.ID, "198.51.100.44", "GB", "AS2856 BT", false, time.Now())
	h.svc.state.mu.Unlock()

	if _, err := h.svc.SyncConcurrentAccountExits(context.Background()); err != nil {
		t.Fatalf("SyncConcurrentAccountExits: %v", err)
	}
	netns := extractGuestNetnsJSON(t, guestNetnsScript)

	want := map[string]struct{ tz, loc string }{
		acctSelected.ID: {"Asia/Singapore", "en_SG.UTF-8"},
		acctPolicyTZ.ID: {"America/New_York", "en_US.UTF-8"},
		acctPolicyJP.ID: {"Asia/Tokyo", "ja_JP.UTF-8"},
		acctPolicyTX.ID: {"America/Chicago", "en_US.UTF-8"},
		acctFlagDE.ID:   {"Europe/Berlin", "de_DE.UTF-8"},
		acctLedgerGB.ID: {"Europe/London", "en_GB.UTF-8"},
		acctUnknown.ID:  {"", ""},
	}
	for id, exp := range want {
		got, ok := netns[id]
		if !ok {
			t.Fatalf("missing account %s in account-netns.json", id)
		}
		if got.Timezone != exp.tz || got.Locale != exp.loc {
			t.Fatalf("account %s: got (tz=%q, loc=%q), want (tz=%q, loc=%q)", id, got.Timezone, got.Locale, exp.tz, exp.loc)
		}
	}

	// Unbound account must NOT appear in account-netns.json (no override).
	if _, exists := netns[acctUnbound.ID]; exists {
		t.Fatalf("unbound account %s must not be written into account-netns.json: %+v", acctUnbound.ID, netns[acctUnbound.ID])
	}
}

func TestCountryDefaultTimezoneTableValidAndAlignedWithProxyLocale(t *testing.T) {
	for cc, tz := range countryDefaultTimezone {
		if !validGuestIANATimezone(tz) {
			t.Fatalf("countryDefaultTimezone[%q] = %q is not a valid IANA timezone", cc, tz)
		}
		if loc, _ := proxy.LanguageSuggestion(cc); loc != "" && !validGuestLocale(loc) {
			t.Fatalf("proxy.LanguageSuggestion(%q) = %q failed validGuestLocale", cc, loc)
		}
	}
	for tz, cc := range timezoneToCountry {
		if !validGuestIANATimezone(tz) {
			t.Fatalf("timezoneToCountry key %q (country %q) is not a valid IANA timezone", tz, cc)
		}
	}
	for _, bad := range []string{"", "Local", "../etc/passwd", "America/../../etc/passwd", "posix/Asia/Tokyo", "right/UTC", "/Asia/Tokyo", "Asia/Tokyo/", "Asia/Tok yo", "Mars/Olympus"} {
		if validGuestIANATimezone(bad) {
			t.Fatalf("expected invalid timezone %q to be rejected", bad)
		}
	}
}
