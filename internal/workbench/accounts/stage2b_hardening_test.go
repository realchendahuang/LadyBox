package accounts

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestRemoveBannedAccountPreserves180DayTombstoneAndBlocksPreflight(t *testing.T) {
	h := newTestHarness(t)
	bannedID := "111111111111111111111111"
	healthyID := "222222222222222222222222"
	const taintedIP = "198.51.100.77"

	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: bannedID, Label: "BannedOne", Source: "managed", Enabled: true, Status: "ready", Email: "ban@example.com"},
			{ID: healthyID, Label: "HealthyOne", Source: "managed", Enabled: true, Status: "ready", Email: "ok@example.com"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	h.safety.exitIP = taintedIP
	h.safety.location = &core.Location{IP: taintedIP, CountryCode: "US", ASN: "AS7922 Comcast"}

	// Record tainted IP for bannedID, mark banned, then permanently remove bannedID.
	now := time.Now()
	h.svc.state.mu.Lock()
	h.svc.recordAccountExitIPLocked(bannedID, taintedIP, "US", "AS7922 Comcast", false, now)
	h.svc.state.mu.Unlock()

	if err := h.svc.mutateAccountLifecycle(context.Background(), "mark_banned", bannedID); err != nil {
		t.Fatalf("mark_banned failed: %v", err)
	}
	if err := h.svc.mutateAccountLifecycle(context.Background(), "remove", bannedID); err != nil {
		t.Fatalf("remove banned account failed: %v", err)
	}

	// Tombstone MUST survive account deletion!
	if !h.svc.IsBannedExitIP(taintedIP) {
		t.Fatalf("expected banned IP tombstone %s to survive banned account deletion", taintedIP)
	}

	// Fail-closed preflight must block ResolveActiveGuestAccount, atomicSwitchAccount, and SelectClaudeAccount on taintedIP!
	if _, err := h.svc.ResolveActiveGuestAccount(healthyID); err == nil || !strings.Contains(err.Error(), taintedIP) {
		t.Fatalf("ResolveActiveGuestAccount did not hard-block tainted banned IP: %v", err)
	}
	if err := h.svc.atomicSwitchAccount(context.Background(), healthyID); err == nil || !strings.Contains(err.Error(), taintedIP) {
		t.Fatalf("atomicSwitchAccount did not hard-block tainted banned IP: %v", err)
	}
	if _, err := h.svc.SelectClaudeAccount("auto", false, ""); err == nil || !strings.Contains(err.Error(), taintedIP) {
		t.Fatalf("SelectClaudeAccount did not hard-block tainted banned IP: %v", err)
	}
}

func TestPreflightEnforcesTwoHourCrossCountryTravelGuard(t *testing.T) {
	h := newTestHarness(t)
	acctID := "333333333333333333333333"
	if err := h.svc.SaveClaudeAccounts(ClaudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: acctID, Label: "TravelAcct", Source: "managed", Enabled: true, Status: "ready", Email: "travel@example.com"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Account was used in US 20 minutes ago.
	h.svc.state.mu.Lock()
	h.svc.recordAccountExitIPLocked(acctID, "203.0.113.10", "US", "AS7922 Comcast", false, time.Now().Add(-20*time.Minute))
	h.svc.state.mu.Unlock()

	// Current exit is now JP -> must trigger 2h cross-country travel guard!
	h.safety.exitIP = "203.0.113.20"
	h.safety.location = &core.Location{IP: "203.0.113.20", CountryCode: "JP", ASN: "AS2516 KDDI"}

	if _, err := h.svc.ResolveActiveGuestAccount(acctID); err == nil || !strings.Contains(err.Error(), "跨国瞬移") {
		t.Fatalf("ResolveActiveGuestAccount did not enforce 2h cross-country guard: %v", err)
	}
	if err := h.svc.atomicSwitchAccount(context.Background(), acctID); err == nil || !strings.Contains(err.Error(), "跨国瞬移") {
		t.Fatalf("atomicSwitchAccount did not enforce 2h cross-country guard: %v", err)
	}

	// RecordAccountLiveExit also reports crossCountryHit=true cleanly.
	bannedHit, crossHit, detail := h.svc.RecordAccountLiveExit(acctID, "203.0.113.20", "JP", "AS2516 KDDI", false)
	if bannedHit || !crossHit || !strings.Contains(detail, "US") || !strings.Contains(detail, "JP") {
		t.Fatalf("RecordAccountLiveExit = (banned=%v cross=%v detail=%q), want cross=true US->JP", bannedHit, crossHit, detail)
	}
}

func TestEvaluateExitLedgerAlertsRespectsCurrentHostingFlag(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	acctA := ClaudeAccount{ID: "aaaaaaaaaaaaaaaaaaaaaaaa", Label: "A", Status: "ready", Enabled: true}
	acctB := ClaudeAccount{ID: "bbbbbbbbbbbbbbbbbbbbbbbb", Label: "B", Status: "ready", Enabled: true}
	// Historical observations lack IsHosting and recognizable ASN, but live currentHosting=true.
	ledger := ExitLedgerData{
		ByAccount: map[string][]ExitLedgerObservation{
			acctA.ID: {{IP: "198.51.100.55", CountryCode: "US", ASN: "AS64512 UnlistedDC", IsHosting: false, LastSeen: now.Add(-1 * time.Hour)}},
			acctB.ID: {{IP: "198.51.100.55", CountryCode: "US", ASN: "AS64512 UnlistedDC", IsHosting: false, LastSeen: now.Add(-10 * time.Minute)}},
		},
	}
	alerts, _ := evaluateExitLedgerAlerts(ledger, []ClaudeAccount{acctA, acctB}, "198.51.100.55", "US", "AS64512 UnlistedDC", true, now)
	found := false
	for _, a := range alerts {
		if a.Code == "hosting_multi_account" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected hosting_multi_account alert when currentHosting=true, got %+v", alerts)
	}
}
