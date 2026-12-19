package safety

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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

type fakeQuarantineBrowser struct {
	fakeBrowser
	mu      sync.Mutex
	revoked map[string]string
	cleared []string
}

func (f *fakeQuarantineBrowser) RevokeAccountProxyEgress(accountID, reason string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.revoked == nil {
		f.revoked = make(map[string]string)
	}
	f.revoked[accountID] = reason
}

func (f *fakeQuarantineBrowser) ClearAccountProxyEgressRevoke(accountID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.revoked, accountID)
	f.cleared = append(f.cleared, accountID)
}

type fakeDedicatedLedgerAccounts struct {
	fakeArmorAccounts
	mu        sync.Mutex
	bannedIPs map[string]bool
	crossHit  map[string]bool
	recorded  []string
}

func (f *fakeDedicatedLedgerAccounts) IsBannedExitIP(ip string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.bannedIPs[ip]
}

func (f *fakeDedicatedLedgerAccounts) RecordAccountLiveExit(accountID, ip, country, asn string, isHosting bool) (bool, bool, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recorded = append(f.recorded, accountID+":"+ip+":"+country)
	if f.bannedIPs[ip] {
		return true, false, "出口 IP 命中已封禁账号黑名单"
	}
	if f.crossHit[accountID] {
		return false, true, "账号 2 小时内跨国跳变"
	}
	return false, false, ""
}

func TestHardRevokeSuppresses60sRecoveryLoopUntilCleared(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := cage.GateStatus{RunID: "run-1", Epoch: 2, Configuration: "cfg-1", Mode: cage.GateClosed}

	h.svc.mu.Lock()
	h.svc.hardRevoked = true
	h.svc.hardRevokeReason = "出口地区不受支持"
	h.svc.mu.Unlock()

	h.svc.scheduleNetworkRecovery(gate)
	h.svc.ensureNetworkRecoveryScheduled(gate)
	if h.svc.recovery.Scheduled {
		t.Fatal("hardRevoked=true must block network recovery scheduling")
	}

	// Clearing hard revoke (e.g. after node switch, uplink change, or Mihomo crash) restores recovery.
	h.svc.ClearHardRevoke()
	h.svc.scheduleNetworkRecovery(gate)
	if !h.svc.recovery.Scheduled {
		t.Fatal("expected ClearHardRevoke() to re-enable controlled network recovery")
	}
}

func TestCheckExitPolicyUsesUnifiedEvaluateReputationAndBannedIP(t *testing.T) {
	h := newSafetyHarness(t)
	ledger := &fakeDedicatedLedgerAccounts{bannedIPs: map[string]bool{"198.51.100.99": true}}
	h.svc.deps.Accounts = ledger
	h.prefs.SetPreferences(core.Preferences{BlockHostingASN: true})

	cfg := cage.DefaultConfig()
	cfg.ExitPolicy.Mode = "dynamic"
	cfg.ExitPolicy.Scope = "country"
	cfg.ExitPolicy.CountryCode = "US"

	// 1. Banned IP fails closed immediately.
	if st, msg := h.svc.checkExitPolicy(context.Background(), cfg, "198.51.100.99"); st != cage.CheckFailed || !strings.Contains(msg, "已封禁") {
		t.Fatalf("banned IP check = (%q, %q), want failed", st, msg)
	}

	// 2. Public VPN with BlockHostingASN=true fails via unified EvaluateReputation.
	h.svc.mu.Lock()
	h.svc.putLocationLocked("203.0.113.44", core.Location{
		IP:          "203.0.113.44",
		CountryCode: "US",
		ASN:         "AS64512 GenericVPN",
		IsVPN:       true,
		IntelSource: "ipquery",
	})
	h.svc.mu.Unlock()
	if st, msg := h.svc.checkExitPolicy(context.Background(), cfg, "203.0.113.44"); st != cage.CheckFailed || !strings.Contains(msg, "VPN") {
		t.Fatalf("VPN exit check with BlockHostingASN=true = (%q, %q), want failed", st, msg)
	}
}

func TestDedicatedExitMonitoringIsolatesOnlyViolatingAccount(t *testing.T) {
	h := newSafetyHarness(t)
	ledger := &fakeDedicatedLedgerAccounts{bannedIPs: map[string]bool{"198.51.100.88": true}}
	h.svc.deps.Accounts = ledger
	qBrowser := &fakeQuarantineBrowser{}
	h.svc.deps.Browser = qBrowser

	// Configure 2 dedicated listeners in managedproxy store.
	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	p.Listeners = []managedproxy.DedicatedListener{
		{ID: "acct-bad", NodeID: "n1", Port: 17901},
		{ID: "acct-good", NodeID: "n2", Port: 17902},
	}
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}

	origProbe := probeDedicatedExitIP
	origRevoke := revokeAccountEgress
	origClear := clearAccountEgressRevoke
	t.Cleanup(func() {
		probeDedicatedExitIP = origProbe
		revokeAccountEgress = origRevoke
		clearAccountEgressRevoke = origClear
	})

	badRecovered := false
	probeDedicatedExitIP = func(_ context.Context, cfg cage.Config) (string, error) {
		if strings.Contains(cfg.ProxyURL, ":17901") {
			if badRecovered {
				return "203.0.113.11", nil // clean residential IP after recovery
			}
			return "198.51.100.88", nil // tainted banned IP
		}
		return "203.0.113.10", nil // clean residential IP
	}
	h.proxy.probeByIP = func(_ context.Context, _ cage.Config, ip string) (core.Location, error) {
		return core.Location{IP: ip, CountryCode: "US", ASN: "AS7922 Comcast", IntelSource: "ipquery"}, nil
	}

	var revokedAccts []string
	var clearedAccts []string
	revokeAccountEgress = func(_ context.Context, _ string, accountID, _ string) (int, error) {
		revokedAccts = append(revokedAccts, accountID)
		return 1, nil
	}
	clearAccountEgressRevoke = func(_ context.Context, _ string, accountID string) error {
		clearedAccts = append(clearedAccts, accountID)
		return nil
	}

	cfg := cage.DefaultConfig()
	// Probe 1 -> acct-bad
	h.svc.monitorDedicatedAccountExits(context.Background(), cfg)
	// Reset throttle timestamp and probe 2 -> acct-good
	h.svc.mu.Lock()
	h.svc.lastDedicatedProbeAt = time.Time{}
	h.svc.mu.Unlock()
	h.svc.monitorDedicatedAccountExits(context.Background(), cfg)

	if len(revokedAccts) != 1 || revokedAccts[0] != "bad" {
		t.Fatalf("expected ONLY bad account revoked on VM, got %v", revokedAccts)
	}
	qBrowser.mu.Lock()
	_, badBrowserRevoked := qBrowser.revoked["bad"]
	_, goodBrowserRevoked := qBrowser.revoked["good"]
	qBrowser.mu.Unlock()
	if !badBrowserRevoked || goodBrowserRevoked {
		t.Fatalf("expected host browser proxy quarantine ONLY for bad account (bad=%v good=%v)", badBrowserRevoked, goodBrowserRevoked)
	}

	// Armor report must surface banned_exit_tainted for bad account without tainting good account.
	h.svc.mu.Lock()
	h.svc.exitIP = "203.0.113.10"
	h.svc.mu.Unlock()
	rep := h.svc.BuildArmorReport(context.Background())
	foundBannedAlert := false
	for _, a := range rep.ActiveAlerts {
		if a.Code == "banned_exit_tainted" {
			foundBannedAlert = true
		}
	}
	if !foundBannedAlert {
		t.Fatalf("expected banned_exit_tainted alert in armor report, got %+v", rep.ActiveAlerts)
	}

	// Recovery probe -> acct-bad gets clean IP; BOTH VM and host browser quarantine must clear!
	badRecovered = true
	h.svc.mu.Lock()
	h.svc.lastDedicatedProbeAt = time.Time{}
	h.svc.mu.Unlock()
	h.svc.monitorDedicatedAccountExits(context.Background(), cfg)

	if len(clearedAccts) != 1 || clearedAccts[0] != "bad" {
		t.Fatalf("expected VM clearAccountEgressRevoke for bad account on recovery, got %v", clearedAccts)
	}
	qBrowser.mu.Lock()
	_, stillRevoked := qBrowser.revoked["bad"]
	browserCleared := append([]string(nil), qBrowser.cleared...)
	qBrowser.mu.Unlock()
	if stillRevoked || len(browserCleared) != 1 || browserCleared[0] != "bad" {
		t.Fatalf("expected host browser proxy quarantine cleared for bad account on recovery (stillRevoked=%v cleared=%v)", stillRevoked, browserCleared)
	}
}

func TestBrowserAuditBareBaselineWebRTCICELeakAndArmorSelfHealing(t *testing.T) {
	cfg := cage.DefaultConfig()
	cfg.Timezone = "America/Los_Angeles"
	cfg.BrowserLanguage = "en-US"

	obs := browserObservation{
		Mode:             "host-native",
		Timezone:         "America/Los_Angeles",
		ExpectedTimezone: "America/Los_Angeles",
		Language:         "en-US",
		Platform:         "MacIntel",
		BareBaseline: &struct {
			Passed         bool `json:"passed"`
			WebDriverClean bool `json:"webdriver_clean"`
			BrandsClean    bool `json:"brands_clean"`
		}{Passed: false, WebDriverClean: false, BrandsClean: true},
		WebRTCICELeak: &struct {
			Checked    bool     `json:"checked"`
			Leaked     bool     `json:"leaked"`
			Candidates []string `json:"candidates,omitempty"`
		}{Checked: true, Leaked: true, Candidates: []string{"192.168.1.24"}},
	}
	issue := browserSettingsMismatch(obs, cfg)
	if !strings.Contains(issue, "bare_baseline") || !strings.Contains(issue, "WebRTC ICE") {
		t.Fatalf("browserSettingsMismatch missed bare_baseline or WebRTC ICE leak: %q", issue)
	}

	// Verify Armor A4 unprobed partial score, leaked env vars, clock skew alert, and self-healing actions.
	gin.SetMode(gin.TestMode)
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	skew := int64(4500)
	isSymlink := false
	h.svc.mu.Lock()
	h.svc.exitIP = "203.0.113.10"
	h.svc.lastGuestClockSkewMs = &skew
	h.svc.lastLeakedEnvVars = []string{"SSH_AUTH_SOCK", "HTTP_PROXY"}
	h.svc.lastLocaltimeIsSymlink = &isSymlink
	h.svc.lastGlobalIPDrifted = true
	h.svc.lastGlobalDriftDetail = "出口 IP 漂移"
	h.svc.lastBrowserBareBaselineFailed = true
	h.svc.report = &cage.SafetyReport{
		Checks: []cage.SafetyCheck{
			{ID: "browser_settings", State: cage.CheckFailed, Evidence: issue},
		},
	}
	h.svc.mu.Unlock()

	rep := h.svc.BuildArmorReport(context.Background())
	codes := map[string]bool{}
	for _, a := range rep.ActiveAlerts {
		codes[a.Code] = true
	}
	for _, want := range []string{"guest_env_leaked", "vm_clock_skew", "localtime_is_symlink", "browser_bare_baseline_leak", "exit_ip_drifted"} {
		if !codes[want] {
			t.Fatalf("missing canonical armor alert %q in %+v", want, rep.ActiveAlerts)
		}
	}

	// Verify no banned jargon leaked into armor report.
	rawRep, _ := json.Marshal(rep)
	for _, term := range []string{"客机", "气闸", "护甲"} {
		if strings.Contains(string(rawRep), term) {
			t.Fatalf("armor report leaked banned term %q: %s", term, rawRep)
		}
	}

	// Test self-healing actions end-to-end through RegisterRoutes (POST /api/safety/armor/apply).
	router := gin.New()
	reg := openapi.NewRegistry("test", "1.0.0")
	h.svc.RegisterRoutes(reg)
	reg.Mount(router)

	clockSyncCalled := false
	h.guest.guestControlFn = func(_ context.Context, script, source string) ([]byte, error) {
		if source == "clock-sync" && strings.Contains(script, "date -u -s") {
			clockSyncCalled = true
		}
		return []byte("ok"), nil
	}
	for _, action := range []string{"sync_guest_clock", "flush_dns_and_conns"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/safety/armor/apply", strings.NewReader(`{"action":"`+action+`"}`))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("apply action %s failed: HTTP %d body=%s", action, w.Code, w.Body.String())
		}
		var applyResp ArmorApplyResponse
		if err := json.Unmarshal(w.Body.Bytes(), &applyResp); err != nil || !applyResp.Applied {
			t.Fatalf("unexpected apply response for %s: err=%v body=%s", action, err, w.Body.String())
		}
	}
	if !clockSyncCalled {
		t.Fatal("expected sync_guest_clock to invoke guestControl clock-sync command")
	}
	h.svc.mu.Lock()
	afterDrift := h.svc.lastGlobalIPDrifted
	afterSkew := *h.svc.lastGuestClockSkewMs
	h.svc.mu.Unlock()
	if afterDrift || afterSkew != 0 {
		t.Fatalf("self-healing actions did not clear drift/skew state: drift=%v skew=%d", afterDrift, afterSkew)
	}
}
