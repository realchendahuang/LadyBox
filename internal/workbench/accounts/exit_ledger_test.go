package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestExitLedgerEvaluatesAntiBanSignalsAccurately(t *testing.T) {
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	acctA := ClaudeAccount{ID: "aaaaaaaaaaaaaaaaaaaaaaaa", Label: "Work", Status: "ready", Enabled: true}
	acctB := ClaudeAccount{ID: "bbbbbbbbbbbbbbbbbbbbbbbb", Label: "Personal", Status: "ready", Enabled: true}
	acctBanned := ClaudeAccount{ID: "cccccccccccccccccccccccc", Label: "OldBanned", Status: "ready", Banned: true}

	t.Run("shared clean residential IP triggers zero alerts", func(t *testing.T) {
		ledger := ExitLedgerData{
			ByAccount: map[string][]ExitLedgerObservation{
				acctA.ID: {{IP: "203.0.113.10", CountryCode: "JP", ASN: "AS2516 KDDI", IsHosting: false, LastSeen: now.Add(-10 * time.Minute)}},
				acctB.ID: {{IP: "203.0.113.10", CountryCode: "JP", ASN: "AS2516 KDDI", IsHosting: false, LastSeen: now.Add(-5 * time.Minute)}},
			},
		}
		alerts, _ := evaluateExitLedgerAlerts(ledger, []ClaudeAccount{acctA, acctB}, "203.0.113.10", "JP", "AS2516 KDDI", false, now)
		if len(alerts) != 0 {
			t.Fatalf("expected clean shared residential IP to trigger zero alerts, got %+v", alerts)
		}
	})

	t.Run("banned IP contagion, cross-country teleport, hosting multi-account, and rapid hosting churn all alert", func(t *testing.T) {
		ledger := ExitLedgerData{
			ByAccount: map[string][]ExitLedgerObservation{
				acctBanned.ID: {{IP: "198.51.100.99", CountryCode: "US", ASN: "AS14061 DigitalOcean", IsHosting: true, LastSeen: now.Add(-3 * time.Hour)}},
				acctA.ID: {
					{IP: "198.51.100.1", CountryCode: "JP", ASN: "AS14061 DigitalOcean", IsHosting: true, LastSeen: now.Add(-20 * time.Minute)},
					{IP: "198.51.100.2", CountryCode: "US", ASN: "AS20473 Vultr", IsHosting: true, LastSeen: now.Add(-40 * time.Minute)},
					{IP: "198.51.100.3", CountryCode: "US", ASN: "AS24940 Hetzner", IsHosting: true, LastSeen: now.Add(-5 * time.Hour)},
				},
				acctB.ID: {
					{IP: "198.51.100.1", CountryCode: "JP", ASN: "AS14061 DigitalOcean", IsHosting: true, LastSeen: now.Add(-1 * time.Hour)},
				},
			},
		}
		alerts, bannedIPs := evaluateExitLedgerAlerts(ledger, []ClaudeAccount{acctA, acctB, acctBanned}, "198.51.100.99", "US", "AS14061 DigitalOcean", true, now)
		if len(bannedIPs) != 1 || bannedIPs[0] != "198.51.100.99" {
			t.Fatalf("unexpected bannedIPs: %+v", bannedIPs)
		}
		codes := map[string]bool{}
		for _, a := range alerts {
			codes[a.Code] = true
		}
		for _, want := range []string{"banned_ip_contagion", "cross_country_teleport", "hosting_multi_account", "rapid_hosting_switch"} {
			if !codes[want] {
				t.Fatalf("missing expected alert %q in %+v", want, alerts)
			}
		}
	})

	t.Run("removed non-default accounts do not generate per-account alerts while banned IPs remain tracked", func(t *testing.T) {
		removedID := "dddddddddddddddddddddddd"
		ledger := ExitLedgerData{
			ByAccount: map[string][]ExitLedgerObservation{
				removedID: {
					{IP: "198.51.100.10", CountryCode: "JP", ASN: "AS14061 DigitalOcean", IsHosting: true, LastSeen: now.Add(-15 * time.Minute)},
					{IP: "198.51.100.11", CountryCode: "US", ASN: "AS20473 Vultr", IsHosting: true, LastSeen: now.Add(-30 * time.Minute)},
					{IP: "198.51.100.12", CountryCode: "SG", ASN: "AS24940 Hetzner", IsHosting: true, LastSeen: now.Add(-1 * time.Hour)},
				},
			},
			BannedIPs: map[string]int64{
				"198.51.100.99": now.Add(-2 * time.Hour).Unix(),
			},
		}
		alerts, bannedIPs := evaluateExitLedgerAlerts(ledger, []ClaudeAccount{acctA}, "198.51.100.99", "US", "AS14061 DigitalOcean", true, now)
		if len(bannedIPs) != 1 || bannedIPs[0] != "198.51.100.99" {
			t.Fatalf("expected banned IP retained, got %+v", bannedIPs)
		}
		if len(alerts) != 1 || alerts[0].Code != "banned_ip_contagion" {
			t.Fatalf("expected only banned_ip_contagion alert (no removed-account alerts), got %+v", alerts)
		}
	})
}

type recordingAccountsGuest struct {
	controlFn func(ctx context.Context, script, domain string) ([]byte, error)
}

func (g *recordingAccountsGuest) Guest(context.Context, string) ([]byte, error)      { return nil, nil }
func (g *recordingAccountsGuest) GuestQuick(context.Context, string) ([]byte, error) { return nil, nil }
func (g *recordingAccountsGuest) GuestControl(ctx context.Context, script, domain string) ([]byte, error) {
	if g.controlFn != nil {
		return g.controlFn(ctx, script, domain)
	}
	return nil, nil
}
func (g *recordingAccountsGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *recordingAccountsGuest) SSHCommand(context.Context, ...string) *exec.Cmd { return nil }
func (g *recordingAccountsGuest) SSHCommandWithForwarding(context.Context, ...string) *exec.Cmd {
	return nil
}
func (g *recordingAccountsGuest) SSHTarget() string                      { return "" }
func (g *recordingAccountsGuest) LinuxTemplate(string) (string, error)   { return "", nil }
func (g *recordingAccountsGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (g *recordingAccountsGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *recordingAccountsGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (g *recordingAccountsGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (g *recordingAccountsGuest) EnvironmentDir() string             { return "" }
func (g *recordingAccountsGuest) InstanceDir() string                { return "" }
func (g *recordingAccountsGuest) Workspace() string                  { return "" }

func TestAtomicSwitchWritesBrowserAccountBeforeExitSwitchAndRollsBackOnFailure(t *testing.T) {
	setupProxy := func(t *testing.T, profile string) {
		t.Helper()
		p, err := managedproxy.Load(profile)
		if err != nil {
			t.Fatal(err)
		}
		yamlNodes := "proxies:\n  - {name: us-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: jp-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
		if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
			t.Fatal(err)
		}
		p.Selected = p.Sources[0].Nodes[0].ID
		if err := p.Save(profile); err != nil {
			t.Fatal(err)
		}
	}

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"

	t.Run("closes gate, switches and restarts browser under closed gate before ExitSwitcher so /audit succeeds", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		h.svc.state.activeBrowserAccount = "default"

		var steps []string
		h.safety.revokeFn = func(_ string, pause bool) error {
			if pause {
				t.Fatal("atomic switch revoke must not persist manual pause")
			}
			steps = append(steps, "close-gate")
			return nil
		}
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				if strings.Contains(script, "systemctl stop ws-browser") &&
					strings.Contains(script, "/etc/workbench/browser-account") &&
					strings.Contains(script, "systemctl start ws-browser") {
					if !strings.Contains(script, profileID) {
						t.Fatalf("expected target profileID %q in switch script, got: %s", profileID, script)
					}
					steps = append(steps, "switch-browser-under-closed-gate:"+profileID)
				} else {
					steps = append(steps, "other:"+script)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcher = func(_ context.Context, node string) error {
			steps = append(steps, "switch-exit-and-audit:"+node)
			return nil
		}
		h.svc.deps.IDEAccountSwitcher = func(_ context.Context, id string) error {
			steps = append(steps, "switch-ide:"+id)
			return nil
		}

		if err := h.svc.atomicSwitchAccount(context.Background(), acctID); err != nil {
			t.Fatalf("atomicSwitchAccount failed: %v", err)
		}
		want := []string{
			"close-gate",
			"switch-browser-under-closed-gate:" + profileID,
			"switch-exit-and-audit:jp-2",
			"switch-ide:" + profileID,
		}
		if strings.Join(steps, " -> ") != strings.Join(want, " -> ") {
			t.Fatalf("unexpected atomic switch sequence:\ngot:  %v\nwant: %v", steps, want)
		}
	})

	t.Run("rolls back browser account and restarts previous profile when ExitSwitcher fails", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		const prevProfile = "aaaaaaaaaaaaaaaaaaaaaaaa"
		h.svc.state.activeBrowserAccount = prevProfile

		var steps []string
		h.safety.revokeFn = func(_ string, _ bool) error {
			steps = append(steps, "close-gate")
			return nil
		}
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				if strings.Contains(script, profileID) {
					steps = append(steps, "switch-browser:"+profileID)
				} else if strings.Contains(script, prevProfile) {
					steps = append(steps, "rollback-browser:"+prevProfile)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcher = func(_ context.Context, node string) error {
			steps = append(steps, "switch-exit-fail:"+node)
			return errors.New("proxy timeout")
		}

		err := h.svc.atomicSwitchAccount(context.Background(), acctID)
		if err == nil {
			t.Fatal("expected atomicSwitchAccount error when ExitSwitcher fails")
		}
		if strings.Contains(err.Error(), "proxy timeout") {
			t.Fatalf("raw English error leaked to user-facing message: %q", err.Error())
		}
		want := []string{
			"close-gate",
			"switch-browser:" + profileID,
			"switch-exit-fail:jp-2",
			"rollback-browser:" + prevProfile,
		}
		if strings.Join(steps, " -> ") != strings.Join(want, " -> ") {
			t.Fatalf("unexpected rollback sequence:\ngot:  %v\nwant: %v", steps, want)
		}
	})

	t.Run("missing bound exit node fails preflight without revoking healthy network or restarting browser", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "Deleted Node Acct",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "gone@example.com",
				BoundExitNode: "deleted-node-99",
			}},
		}); err != nil {
			t.Fatal(err)
		}

		revoked := false
		browserTouched := false
		switcherCalled := false
		h.safety.revokeFn = func(_ string, _ bool) error {
			revoked = true
			return nil
		}
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, _ string, _ string) ([]byte, error) {
				browserTouched = true
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcher = func(_ context.Context, _ string) error {
			switcherCalled = true
			return nil
		}

		err := h.svc.atomicSwitchAccount(context.Background(), acctID)
		if err == nil || !strings.Contains(err.Error(), "deleted-node-99") {
			t.Fatalf("expected missing bound exit node error, got %v", err)
		}
		if revoked || browserTouched || switcherCalled {
			t.Fatalf("missing bound node must not interrupt network or browser: revoked=%v browser=%v switcher=%v", revoked, browserTouched, switcherCalled)
		}
	})
}

func TestAccountsListNonNullEmptyArrayOfflineUsageGuardAndHTTPStatusCodes(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	// 1. Empty account list must serialize as [] instead of null.
	w := h.request("GET", "/api/claude-accounts", h.runtime.Origin(), "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/claude-accounts failed: %d %s", w.Code, w.Body.String())
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if strings.TrimSpace(string(raw["accounts"])) != "[]" {
		t.Fatalf("expected non-null empty accounts array [], got %s", string(raw["accounts"]))
	}

	// 2. Offline unconfigured proxy mode must block usage probes instead of launching doomed SSH probes.
	cfgPath := filepath.Join(h.runtime.Profile(), "config.json")
	if err := core.WritePrivate(cfgPath, cage.DefaultConfig()); err != nil {
		t.Fatal(err)
	}
	h.runtime.configPath = cfgPath
	if err := h.svc.usageAvailability(); err == nil || !strings.Contains(err.Error(), "离线") {
		t.Fatalf("expected offline usageAvailability error without proxy, got: %v", err)
	}

	// 3. Invalid parameters return 400 Bad Request, while state conflicts return 409 Conflict.
	for _, body := range []string{
		`{"action":"nonexistent_action"}`,
		`{"action":"scheduling","scheduling":{"mode":"invalid_mode"}}`,
		`{"action":"archive","id":"bad-id"}`,
	} {
		resp := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), body, true)
		if resp.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 Bad Request for %s, got %d: %s", body, resp.Code, resp.Body.String())
		}
	}
	// Valid ID format that does not exist in registry is a state conflict (409).
	conflictResp := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"archive","id":"aaaaaaaaaaaaaaaaaaaaaaaa"}`, true)
	if conflictResp.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for missing account archive, got %d: %s", conflictResp.Code, conflictResp.Body.String())
	}
}

func TestAtomicSwitchBeforeCheckIDESyncRollbackAndStateUpdates(t *testing.T) {
	setupProxy := func(t *testing.T, profile string) (nodeA, nodeB managedproxy.Node) {
		t.Helper()
		p, err := managedproxy.Load(profile)
		if err != nil {
			t.Fatal(err)
		}
		yamlNodes := "proxies:\n  - {name: us-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: jp-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
		if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
			t.Fatal(err)
		}
		nodeA, nodeB = p.Sources[0].Nodes[0], p.Sources[0].Nodes[1]
		p.Selected = nodeA.ID
		if err := p.Save(profile); err != nil {
			t.Fatal(err)
		}
		return nodeA, nodeB
	}

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"
	const prevProfile = "aaaaaaaaaaaaaaaaaaaaaaaa"

	t.Run("runs IDE switcher inside beforeCheck under closed gate, updates lastPick/recent, and broadcasts event", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		_, nodeB := setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		h.svc.state.activeBrowserAccount = prevProfile
		h.svc.state.lastPick = prevProfile
		h.svc.state.recent = map[string]claudeProjectPick{"/ws": {id: prevProfile, at: time.Now()}}

		var steps []string
		preparedDuringSwitch := false
		h.safety.revokeFn = func(_ string, _ bool) error {
			steps = append(steps, "close-gate")
			return nil
		}
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				if strings.Contains(script, profileID) {
					steps = append(steps, "switch-browser:"+profileID)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(ctx context.Context, node string, beforeCheck func(context.Context) error) error {
			preparedDuringSwitch = h.svc.BrowserPreparedForExitSwitch()
			steps = append(steps, "apply-proxy:"+node)
			loaded, err := managedproxy.Load(h.runtime.Profile())
			if err != nil {
				return err
			}
			loaded.Selected = nodeB.ID
			if err := loaded.Save(h.runtime.Profile()); err != nil {
				return err
			}
			if beforeCheck != nil {
				if err := beforeCheck(ctx); err != nil {
					return err
				}
			}
			steps = append(steps, "reopen-gate-check")
			return nil
		}
		h.svc.deps.IDEAccountSwitcher = func(_ context.Context, id string) error {
			steps = append(steps, "switch-ide-under-closed-gate:"+id)
			return nil
		}

		if err := h.svc.atomicSwitchAccount(context.Background(), acctID); err != nil {
			t.Fatalf("atomicSwitchAccount failed: %v", err)
		}
		if !preparedDuringSwitch {
			t.Fatal("expected BrowserPreparedForExitSwitch() to be true during exit switch")
		}
		if h.svc.BrowserPreparedForExitSwitch() {
			t.Fatal("expected BrowserPreparedForExitSwitch() cleared after exit switch")
		}
		want := []string{
			"close-gate",
			"switch-browser:" + profileID,
			"apply-proxy:jp-2",
			"switch-ide-under-closed-gate:" + profileID,
			"reopen-gate-check",
		}
		if strings.Join(steps, " -> ") != strings.Join(want, " -> ") {
			t.Fatalf("unexpected sequence:\ngot:  %v\nwant: %v", steps, want)
		}
		h.svc.state.mu.Lock()
		gotLastPick := h.svc.state.lastPick
		gotRecentLen := len(h.svc.state.recent)
		h.svc.state.mu.Unlock()
		if gotLastPick != acctID || gotRecentLen != 0 {
			t.Fatalf("expected lastPick=%s and cleared recent, got lastPick=%q recentLen=%d", acctID, gotLastPick, gotRecentLen)
		}
		h.events.mu.Lock()
		broadcastCount := 0
		for _, ev := range h.events.events {
			if ev.typ == string(controlws.EventClaudeAccounts) {
				broadcastCount++
			}
		}
		h.events.mu.Unlock()
		if broadcastCount == 0 {
			t.Fatal("expected atomicSwitchAccount to broadcast claude.accounts event")
		}
	})

	t.Run("IDE failure inside beforeCheck aborts gate reopen, rolls back browser/exit, and restores network safety", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		nodeA, nodeB := setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		h.svc.state.activeBrowserAccount = prevProfile

		var steps []string
		gateReopenedForNewNode := false
		h.safety.revokeFn = func(_ string, _ bool) error {
			steps = append(steps, "close-gate")
			return nil
		}
		h.safety.checkFn = func() error {
			steps = append(steps, "safety-check-restored")
			return nil
		}
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				if strings.Contains(script, profileID) {
					steps = append(steps, "switch-browser:"+profileID)
				} else if strings.Contains(script, prevProfile) {
					steps = append(steps, "rollback-browser:"+prevProfile)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(ctx context.Context, node string, beforeCheck func(context.Context) error) error {
			steps = append(steps, "exit-switch:"+node)
			loaded, err := managedproxy.Load(h.runtime.Profile())
			if err != nil {
				return err
			}
			if node == "jp-2" {
				loaded.Selected = nodeB.ID
			} else if node == nodeA.ID {
				loaded.Selected = nodeA.ID
			}
			if err := loaded.Save(h.runtime.Profile()); err != nil {
				return err
			}
			if beforeCheck != nil {
				if err := beforeCheck(ctx); err != nil {
					// Simulate real proxy rollback of selected node on beforeCheck failure.
					loaded.Selected = nodeA.ID
					_ = loaded.Save(h.runtime.Profile())
					return err
				}
			}
			if node == "jp-2" {
				gateReopenedForNewNode = true
			}
			return nil
		}
		h.svc.deps.IDEAccountSwitcher = func(_ context.Context, id string) error {
			if id == profileID {
				steps = append(steps, "ide-switch-fail:"+id)
				return errors.New("ws-ide restart failed")
			}
			steps = append(steps, "ide-rollback:"+id)
			return nil
		}

		err := h.svc.atomicSwitchAccount(context.Background(), acctID)
		if err == nil {
			t.Fatal("expected atomicSwitchAccount to fail when IDE switch fails")
		}
		if gateReopenedForNewNode {
			t.Fatal("egress gate must never reopen on new node when IDE switch fails")
		}
		h.safety.mu.Lock()
		checks := h.safety.checkCalls
		h.safety.mu.Unlock()
		if checks == 0 {
			t.Fatalf("expected Safety.RunSafetyCheck() to restore healthy network on rollback, steps=%v", steps)
		}
		loaded, _ := managedproxy.Load(h.runtime.Profile())
		if loaded.Selected != nodeA.ID {
			t.Fatalf("expected previous exit node %s restored, got %s", nodeA.ID, loaded.Selected)
		}
	})

	t.Run("ExitSwitcher failure after gate close triggers Safety.RunSafetyCheck to restore previous network", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		h.svc.state.activeBrowserAccount = prevProfile
		h.svc.deps.Guest = &recordingAccountsGuest{}
		h.svc.deps.ExitSwitcher = func(_ context.Context, _ string) error {
			return errors.New("target node blocked")
		}

		if err := h.svc.atomicSwitchAccount(context.Background(), acctID); err == nil {
			t.Fatal("expected error")
		}
		h.safety.mu.Lock()
		checks := h.safety.checkCalls
		h.safety.mu.Unlock()
		if checks != 1 {
			t.Fatalf("expected Safety.RunSafetyCheck() called once on rollback, got %d", checks)
		}
	})
}

func TestRemoveAccountCleansLedgerAndGuestDirectoriesWithRandomUsername(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	// Persist a random guest profile so GuestProfile.Linux rewrites /home/webuser -> /home/<random>.
	gp, err := guestprofile.CreateForPlatform(h.runtime.Profile(), guestprofile.Options{
		Username:        "alice99",
		BrowserUsername: "clairew35",
	}, "linux")
	if err != nil {
		t.Fatal(err)
	}

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{{
			ID:        acctID,
			ProfileID: profileID,
			Label:     "Archived Account",
			Source:    "managed",
			Enabled:   false,
			Archived:  true,
			Status:    "ready",
			Email:     "arch@example.com",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	h.svc.state.activeBrowserAccount = profileID
	h.svc.state.lastPick = acctID
	h.svc.state.recent = map[string]claudeProjectPick{"/ws": {id: acctID, at: time.Now()}}

	// Seed exit-ip-ledger.json with both account history and an existing banned IP.
	ledger := ExitLedgerData{
		ByAccount: map[string][]ExitLedgerObservation{
			acctID: {{IP: "203.0.113.50", CountryCode: "US", LastSeen: time.Now(), Hits: 3}},
		},
		BannedIPs: map[string]int64{
			"198.51.100.77": time.Now().Unix(),
		},
	}
	if err := core.WritePrivate(filepath.Join(h.runtime.Profile(), exitLedgerFile), ledger); err != nil {
		t.Fatal(err)
	}

	var executedScripts []string
	h.svc.deps.Guest = &recordingAccountsGuest{
		controlFn: func(_ context.Context, script, domain string) ([]byte, error) {
			if domain != "accounts" {
				t.Errorf("unexpected domain %q", domain)
			}
			executedScripts = append(executedScripts, script)
			return nil, nil
		},
	}

	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"remove","id":"`+acctID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", w.Code, w.Body.String())
	}

	// 1. Account removed from claude-accounts.json.
	afterList, err := h.svc.loadClaudeAccounts()
	if err != nil || afterList.find(acctID) != nil {
		t.Fatalf("expected account removed from claude-accounts.json, got %+v err=%v", afterList.Accounts, err)
	}

	// 2. Exit IP ledger cleaned for removed account while keeping BannedIPs intact.
	h.svc.state.mu.Lock()
	afterLedger := h.svc.loadExitLedgerLocked()
	activeBrowser := h.svc.state.activeBrowserAccount
	lastPick := h.svc.state.lastPick
	h.svc.state.mu.Unlock()
	if _, exists := afterLedger.ByAccount[acctID]; exists {
		t.Fatalf("expected removed account purged from exit-ip-ledger.json, got %+v", afterLedger.ByAccount)
	}
	if _, bannedKept := afterLedger.BannedIPs["198.51.100.77"]; !bannedKept {
		t.Fatalf("expected BannedIPs preserved after remove, got %+v", afterLedger.BannedIPs)
	}
	if activeBrowser != "default" || lastPick != "" {
		t.Fatalf("expected activeBrowser=default and lastPick cleared, got activeBrowser=%q lastPick=%q", activeBrowser, lastPick)
	}

	// 3. GuestControl cleanup script rendered with random BrowserUsername and target profileID.
	if len(executedScripts) != 1 {
		t.Fatalf("expected 1 GuestControl cleanup script, got %d", len(executedScripts))
	}
	script := executedScripts[0]
	if strings.Contains(script, "/home/webuser/") {
		t.Fatalf("cleanup script leaked hardcoded /home/webuser/: %s", script)
	}
	if !strings.Contains(script, gp.BrowserHomePath()+"/profiles/$id") ||
		!strings.Contains(script, "$HOME/.local/share/workbench/claude-accounts/$id") ||
		!strings.Contains(script, profileID) {
		t.Fatalf("cleanup script missing expected paths/profileID: %s", script)
	}

	// 4. Strict guestID allowlist rejects traversal/injection/default.
	for _, badID := range []string{"", "default", "../root", "111111111111111111111111;rm -rf /", "ZZZZZZZZZZZZZZZZZZZZZZZZ"} {
		if _, err := h.svc.buildRemoveAccountCleanupScript(badID); err == nil {
			t.Fatalf("expected buildRemoveAccountCleanupScript(%q) to reject invalid ID", badID)
		}
	}
}

func TestBrowserPreparedForExitSwitchResetsOnPanic(t *testing.T) {
	setupProxy := func(t *testing.T, profile string) {
		t.Helper()
		p, err := managedproxy.Load(profile)
		if err != nil {
			t.Fatal(err)
		}
		yamlNodes := "proxies:\n  - {name: us-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: jp-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
		if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
			t.Fatal(err)
		}
		p.Selected = p.Sources[0].Nodes[0].ID
		if err := p.Save(profile); err != nil {
			t.Fatal(err)
		}
	}

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"

	t.Run("atomicSwitchAccount resets flag via defer on panic", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
			Accounts: []ClaudeAccount{{
				ID:            acctID,
				ProfileID:     profileID,
				Label:         "JP Account",
				Source:        "managed",
				Enabled:       true,
				Status:        "ready",
				Email:         "jp@example.com",
				BoundExitNode: "jp-2",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		h.svc.deps.Guest = &recordingAccountsGuest{}
		sawTrueInside := false
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(context.Context, string, func(context.Context) error) error {
			sawTrueInside = h.svc.BrowserPreparedForExitSwitch()
			panic("simulated switcher panic")
		}

		panicked := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					panicked = true
				}
			}()
			_ = h.svc.atomicSwitchAccount(context.Background(), acctID)
		}()
		if !panicked || !sawTrueInside {
			t.Fatalf("expected panic with flag=true inside switcher: panicked=%v sawTrueInside=%v", panicked, sawTrueInside)
		}
		if h.svc.BrowserPreparedForExitSwitch() {
			t.Fatal("browserPreparedForExitSwitch remained stuck at true after panic")
		}
	})

	t.Run("allocateClaudeAccount auto-failover resets flag via defer on panic", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupProxy(t, h.runtime.Profile())
		now := time.Now()
		acctA := ClaudeAccount{
			ID:            "aaaaaaaaaaaaaaaaaaaaaaaa",
			Label:         "US Exhausted",
			Source:        "managed",
			Enabled:       true,
			Status:        "ready",
			Email:         "a@example.com",
			BoundExitNode: "us-1",
			Quota: &core.ClaudeQuota{
				FiveHour:   &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(time.Hour).Unix(), ObservedAt: now.Unix()},
				ObservedAt: now.Unix(),
			},
		}
		acctB := ClaudeAccount{
			ID:            "bbbbbbbbbbbbbbbbbbbbbbbb",
			Label:         "JP Fresh",
			Source:        "managed",
			Enabled:       true,
			Status:        "ready",
			Email:         "b@example.com",
			BoundExitNode: "jp-2",
		}
		list := claudeAccountList{Accounts: []ClaudeAccount{acctA, acctB}, Scheduling: ClaudeScheduling{Mode: "balanced"}}
		if err := h.svc.saveClaudeAccounts(list); err != nil {
			t.Fatal(err)
		}
		h.svc.deps.Guest = &recordingAccountsGuest{}
		sawTrueInside := false
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(context.Context, string, func(context.Context) error) error {
			sawTrueInside = h.svc.BrowserPreparedForExitSwitch()
			panic("simulated auto-failover panic")
		}

		panicked := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					panicked = true
				}
			}()
			_, _ = h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
				return nil, nil
			})
		}()
		if !panicked || !sawTrueInside {
			t.Fatalf("expected panic with flag=true inside auto-failover switcher: panicked=%v sawTrueInside=%v", panicked, sawTrueInside)
		}
		if h.svc.BrowserPreparedForExitSwitch() {
			t.Fatal("browserPreparedForExitSwitch remained stuck at true after auto-failover panic")
		}
	})
}

func TestOnlineRemoveSwitchesActiveIDEAccountToDefault(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{{
			ID:        acctID,
			ProfileID: profileID,
			Label:     "Archived IDE Account",
			Source:    "managed",
			Enabled:   false,
			Archived:  true,
			Status:    "ready",
			Email:     "ide@example.com",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(h.runtime.Profile(), "ide-state.json"), map[string]string{
		"mode":              "pure",
		"active_account_id": profileID,
	}); err != nil {
		t.Fatal(err)
	}

	var events []string
	var cleanupScript string
	h.svc.deps.IDEAccountSwitcher = func(_ context.Context, target string) error {
		events = append(events, "ide-switch:"+target)
		return nil
	}
	h.svc.deps.Guest = &recordingAccountsGuest{
		controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
			events = append(events, "guest-cleanup")
			cleanupScript = script
			return nil, nil
		},
	}

	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"remove","id":"`+acctID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("online remove failed: %d %s", w.Code, w.Body.String())
	}
	if strings.Join(events, " -> ") != "ide-switch:default -> guest-cleanup" {
		t.Fatalf("expected IDE switch back to default BEFORE guest dir cleanup, got: %v", events)
	}
	if !strings.Contains(cleanupScript, "/etc/workbench/ide-account.env") || !strings.Contains(cleanupScript, "IDE_ACCOUNT_ID=$id") {
		t.Fatalf("expected cleanup script to also guard /etc/workbench/ide-account.env, got: %s", cleanupScript)
	}
}

func TestOfflineRemoveQueuesPendingGuestRemovalAndFlushesOnVMReady(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(false)

	const acctID = "111111111111111111111111"
	const profileID = "222222222222222222222222"
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{{
			ID:        acctID,
			ProfileID: profileID,
			Label:     "Offline Archived",
			Source:    "managed",
			Enabled:   false,
			Archived:  true,
			Status:    "ready",
			Email:     "offline@example.com",
		}},
	}); err != nil {
		t.Fatal(err)
	}

	var failGuest bool
	var cleanedScripts []string
	h.svc.deps.Guest = &recordingAccountsGuest{
		controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
			if failGuest {
				return nil, errors.New("ssh temporarily down")
			}
			cleanedScripts = append(cleanedScripts, script)
			return nil, nil
		},
	}

	// 1. Offline remove deletes account record and persists pending_guest_removals without calling GuestControl.
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"remove","id":"`+acctID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("offline remove failed: %d %s", w.Code, w.Body.String())
	}
	if len(cleanedScripts) != 0 {
		t.Fatalf("expected no GuestControl while VM is offline, got %d", len(cleanedScripts))
	}
	listAfterOffline, err := h.svc.loadClaudeAccounts()
	if err != nil {
		t.Fatal(err)
	}
	if len(listAfterOffline.Accounts) != 0 {
		t.Fatalf("expected account removed, got %+v", listAfterOffline.Accounts)
	}
	if len(listAfterOffline.PendingGuestRemovals) != 1 || listAfterOffline.PendingGuestRemovals[0] != profileID {
		t.Fatalf("expected pending_guest_removals=[%s], got %+v", profileID, listAfterOffline.PendingGuestRemovals)
	}

	// 2. When VM becomes ready, a transient cleanup error retains the pending queue for retry.
	h.runtime.SetReady(true)
	failGuest = true
	w = h.request("GET", "/api/claude-accounts", h.runtime.Origin(), "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("panel refresh failed: %d %s", w.Code, w.Body.String())
	}
	stillQueued, _ := h.svc.loadClaudeAccounts()
	if len(stillQueued.PendingGuestRemovals) != 1 || stillQueued.PendingGuestRemovals[0] != profileID {
		t.Fatalf("transient cleanup failure dropped pending_guest_removals: %+v", stillQueued.PendingGuestRemovals)
	}

	// 3. Subsequent panel refresh succeeds, cleans both guest dirs idempotently, and clears the queue.
	failGuest = false
	w = h.request("GET", "/api/claude-accounts", h.runtime.Origin(), "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("second panel refresh failed: %d %s", w.Code, w.Body.String())
	}
	if len(cleanedScripts) != 1 {
		t.Fatalf("expected 1 idempotent cleanup script on VM ready, got %d", len(cleanedScripts))
	}
	if !strings.Contains(cleanedScripts[0], profileID) ||
		!strings.Contains(cleanedScripts[0], "claude-accounts/$id") ||
		!strings.Contains(cleanedScripts[0], "profiles/$id") {
		t.Fatalf("cleanup script missing expected dirs/id: %s", cleanedScripts[0])
	}
	drained, _ := h.svc.loadClaudeAccounts()
	if len(drained.PendingGuestRemovals) != 0 {
		t.Fatalf("expected pending_guest_removals drained after success, got %+v", drained.PendingGuestRemovals)
	}
}

func TestRemoveAccountCleansUnreferencedBannedIPsAndEnforcesCapAndTTL(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(false)

	const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa"
	const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb"
	now := time.Now()
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: acctA, Label: "Banned A", Source: "managed", Banned: true, Status: "ready", Email: "a@example.com"},
			{ID: acctB, Label: "Banned B", Source: "managed", Banned: true, Status: "ready", Email: "b@example.com"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Seed ledger: IP1 belongs only to acctA, IP2 is shared by acctA & acctB, plus >512 extra IPs and 1 expired IP.
	banned := map[string]int64{
		"198.51.100.1": now.Unix(),
		"198.51.100.2": now.Unix(),
		"198.51.100.3": now.Add(-(bannedIPRetentionTTL + 24*time.Hour)).Unix(), // expired
	}
	for i := 0; i < maxBannedIPs+40; i++ {
		ip := "203.0." + strconv.Itoa(i/250) + "." + strconv.Itoa((i%250)+1)
		banned[ip] = now.Add(-time.Duration(maxBannedIPs+40-i) * time.Minute).Unix()
	}
	oldestIP := "203.0.0.1"
	newestIP := "203.0." + strconv.Itoa((maxBannedIPs+39)/250) + "." + strconv.Itoa(((maxBannedIPs+39)%250)+1)

	ledger := ExitLedgerData{
		ByAccount: map[string][]ExitLedgerObservation{
			acctA: {
				{IP: "198.51.100.1", CountryCode: "US", LastSeen: now, Hits: 1},
				{IP: "198.51.100.2", CountryCode: "US", LastSeen: now, Hits: 1},
			},
			acctB: {
				{IP: "198.51.100.2", CountryCode: "US", LastSeen: now, Hits: 1},
			},
		},
		BannedIPs: banned,
	}
	if err := core.WritePrivate(filepath.Join(h.runtime.Profile(), exitLedgerFile), ledger); err != nil {
		t.Fatal(err)
	}

	// Removing banned acctA must preserve its exclusive IP1 as a 180-day tombstone in BannedIPs,
	// keep shared IP2 (owned by still-banned acctB), expire TTL-aged IP3, and evict oldest entries down to maxBannedIPs (512).
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"remove","id":"`+acctA+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("remove acctA failed: %d %s", w.Code, w.Body.String())
	}

	h.svc.state.mu.Lock()
	after := h.svc.loadExitLedgerLocked()
	h.svc.state.mu.Unlock()

	if _, exists := after.BannedIPs["198.51.100.1"]; !exists {
		t.Fatal("exclusive banned IP of removed banned account must remain retained as a tombstone in BannedIPs")
	}
	if _, exists := after.BannedIPs["198.51.100.2"]; !exists {
		t.Fatal("shared banned IP still referenced by remaining banned acctB was wrongly removed")
	}
	if _, exists := after.BannedIPs["198.51.100.3"]; exists {
		t.Fatal("TTL-expired banned IP was not evicted")
	}
	if len(after.BannedIPs) > maxBannedIPs {
		t.Fatalf("BannedIPs exceeded cap: got %d, max %d", len(after.BannedIPs), maxBannedIPs)
	}
	if _, exists := after.BannedIPs[oldestIP]; exists {
		t.Fatalf("expected oldest entry %s to be evicted under capacity cap", oldestIP)
	}
	if _, exists := after.BannedIPs[newestIP]; !exists {
		t.Fatalf("expected newest entry %s to remain retained under capacity cap", newestIP)
	}
	// Verify os import used / file still readable.
	if _, err := os.Stat(filepath.Join(h.runtime.Profile(), exitLedgerFile)); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentExitDoesNotContaminateAccountLedgerOrBypassVNCBrowserSwitch(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	profile := h.runtime.Profile()
	store, err := managedproxy.Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := "proxies:\n  - {name: us-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: jp-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
	if err := store.Import("sub", "", []byte(yamlNodes), "sub", 0, ""); err != nil {
		t.Fatal(err)
	}
	usNode := store.Sources[0].Nodes[0]
	jpNode := store.Sources[0].Nodes[1]
	store.Selected = usNode.ID
	if store.ExitPolicies == nil {
		store.ExitPolicies = map[string]cage.ExitPolicy{}
	}
	store.ExitPolicies[jpNode.ID] = cage.ExitPolicy{
		Mode:        "strict",
		IP:          "203.0.113.88",
		CountryCode: "JP",
		Timezone:    "Asia/Tokyo",
		ASN:         "AS2516 KDDI",
	}
	if err := store.Save(profile); err != nil {
		t.Fatal(err)
	}

	const acctUS = "111111111111111111111111"
	const acctJP = "222222222222222222222222"
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: acctUS, Label: "US Work", Source: "managed", Enabled: true, Status: "ready", Email: "us@example.com", BoundExitNode: usNode.ID},
			{ID: acctJP, Label: "JP Personal", Source: "managed", Enabled: true, Status: "ready", Email: "jp@example.com", BoundExitNode: jpNode.ID},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Global Safety exit IP reflects Selected node (us-1: 198.51.100.1 US Hosting),
	// while acctJP has an active concurrent dedicated exit to jpNode.
	h.safety.exitIP = "198.51.100.1"
	h.safety.location = &core.Location{
		IP:          "198.51.100.1",
		CountryCode: "US",
		Timezone:    "America/Los_Angeles",
		ASN:         "AS14061 DigitalOcean",
	}
	h.svc.concurrentExitsMu.Lock()
	h.svc.concurrentExits = map[string]string{
		acctUS: usNode.ID,
		acctJP: jpNode.ID,
	}
	h.svc.concurrentExitsMu.Unlock()

	h.svc.NoteClaudeSelection(acctUS, "/workspace/us")
	h.svc.NoteClaudeSelection(acctJP, "/workspace/jp")

	h.svc.state.mu.Lock()
	list, _ := h.svc.loadClaudeAccounts()
	view := h.svc.buildExitLedgerViewLocked(list, time.Now())
	h.svc.state.mu.Unlock()

	if obsJP := view.ByAccount[acctJP]; len(obsJP) != 1 || obsJP[0].IP != "203.0.113.88" || obsJP[0].CountryCode != "JP" {
		t.Fatalf("expected acctJP ledger to record its dedicated JP exit (203.0.113.88), got %+v", obsJP)
	}
	if len(view.Alerts) != 0 {
		t.Fatalf("expected zero false hosting_multi_account / cross_country_teleport alerts, got %+v", view.Alerts)
	}

	// In VNC Linux browser mode (hostBrowser() == nil), atomicSwitchAccount to acctJP
	// MUST still switch the global exit node even when concurrentExits is active,
	// because ws-browser.service runs in the root VM namespace.
	exitSwitchedTo := ""
	h.svc.deps.Guest = &recordingAccountsGuest{}
	h.svc.deps.ExitSwitcher = func(_ context.Context, node string) error {
		exitSwitchedTo = node
		return nil
	}
	if err := h.svc.atomicSwitchAccount(context.Background(), acctJP); err != nil {
		t.Fatalf("atomicSwitchAccount(acctJP) failed: %v", err)
	}
	if exitSwitchedTo != jpNode.ID {
		t.Fatalf("expected VNC atomicSwitchAccount to switch global exit to %q, got %q", jpNode.ID, exitSwitchedTo)
	}
}
