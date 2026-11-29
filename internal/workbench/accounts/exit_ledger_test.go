package accounts

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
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
func (g *recordingAccountsGuest) SSHTarget() string                        { return "" }
func (g *recordingAccountsGuest) LinuxTemplate(string) (string, error)     { return "", nil }
func (g *recordingAccountsGuest) LinuxPathHasPrefix(string, string) bool   { return false }
func (g *recordingAccountsGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *recordingAccountsGuest) InspectVMLayout() (bool, bool)        { return true, true }
func (g *recordingAccountsGuest) Credentials() core.GuestCredentials   { return core.GuestCredentials{} }
func (g *recordingAccountsGuest) EnvironmentDir() string               { return "" }
func (g *recordingAccountsGuest) InstanceDir() string                  { return "" }
func (g *recordingAccountsGuest) Workspace() string                    { return "" }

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

	t.Run("writes target browser account before ExitSwitcher and starts browser once after", func(t *testing.T) {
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
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				switch {
				case strings.Contains(script, "systemctl stop ws-browser"):
					steps = append(steps, "stop-browser")
				case strings.Contains(script, "/etc/workbench/browser-account") && !strings.Contains(script, "systemctl restart ws-browser"):
					if !strings.Contains(script, profileID) {
						t.Fatalf("expected target profileID %q in pre-switch write, got: %s", profileID, script)
					}
					steps = append(steps, "write-browser-account:"+profileID)
				case strings.Contains(script, "/etc/workbench/browser-account") && strings.Contains(script, "systemctl restart ws-browser"):
					if !strings.Contains(script, profileID) {
						t.Fatalf("expected target profileID %q in post-switch restart, got: %s", profileID, script)
					}
					steps = append(steps, "restart-browser:"+profileID)
				default:
					steps = append(steps, "other:"+script)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcher = func(_ context.Context, node string) error {
			steps = append(steps, "switch-exit:"+node)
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
			"stop-browser",
			"write-browser-account:" + profileID,
			"switch-exit:jp-2",
			"restart-browser:" + profileID,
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
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				switch {
				case strings.Contains(script, "systemctl stop ws-browser"):
					steps = append(steps, "stop-browser")
				case strings.Contains(script, "/etc/workbench/browser-account") && !strings.Contains(script, "systemctl restart ws-browser"):
					steps = append(steps, "write-browser-account:"+profileID)
				case strings.Contains(script, "/etc/workbench/browser-account") && strings.Contains(script, "systemctl restart ws-browser"):
					if !strings.Contains(script, prevProfile) {
						t.Fatalf("expected rollback to %q, got: %s", prevProfile, script)
					}
					steps = append(steps, "rollback-browser:"+prevProfile)
				}
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcher = func(_ context.Context, node string) error {
			steps = append(steps, "switch-exit-fail:"+node)
			return errors.New("proxy timeout")
		}

		if err := h.svc.atomicSwitchAccount(context.Background(), acctID); err == nil {
			t.Fatal("expected atomicSwitchAccount error when ExitSwitcher fails")
		}
		want := []string{
			"stop-browser",
			"write-browser-account:" + profileID,
			"switch-exit-fail:jp-2",
			"rollback-browser:" + prevProfile,
		}
		if strings.Join(steps, " -> ") != strings.Join(want, " -> ") {
			t.Fatalf("unexpected rollback sequence:\ngot:  %v\nwant: %v", steps, want)
		}
	})
}
