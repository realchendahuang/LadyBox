package safety

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type fakeArmorPrefs struct {
	prefs core.Preferences
}

func (f *fakeArmorPrefs) GetPreferences() core.Preferences { return f.prefs }
func (f *fakeArmorPrefs) Workspace() string                { return "" }
func (f *fakeArmorPrefs) SetClientWorkspace(string)        {}
func (f *fakeArmorPrefs) SaveWorkspace(string) error       { return nil }
func (f *fakeArmorPrefs) BrowserHomeURL() string           { return core.DefaultBrowserHomeURL }
func (f *fakeArmorPrefs) SaveBrowserHomeURL(string) error  { return nil }
func (f *fakeArmorPrefs) ClaudeTerminalCommand() string    { return "claude" }

type fakeArmorAccounts struct {
	summaries []core.AccountIsolationSummary
	alerts    []core.ExitLedgerAlert
}

func (f *fakeArmorAccounts) ActiveAccounts() []string { return nil }
func (f *fakeArmorAccounts) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	return f.summaries, nil
}
func (f *fakeArmorAccounts) EvaluateSharedExitWarningForAccounts() string { return "" }
func (f *fakeArmorAccounts) ExitLedgerAlerts() []core.ExitLedgerAlert     { return f.alerts }

func TestBuildArmorReportPositiveProgression(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	cfg.Timezone = "Asia/Shanghai"
	cfg.BrowserLanguage = "zh-CN"
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	accts := &fakeArmorAccounts{
		summaries: []core.AccountIsolationSummary{
			{ID: "acct1", Enabled: true, Status: "ready"},
		},
	}
	h.svc.deps.Accounts = accts
	h.prefs.SetPreferences(core.Preferences{})
	svc := h.svc
	cfgPath := h.configPath
	_ = filepath.Base(cfgPath)

	// Baseline: generic hosting exit + Asia/Shanghai + adaptive display
	svc.mu.Lock()
	svc.report = &cage.SafetyReport{
		Checks: []cage.SafetyCheck{
			{ID: "proxy_transport", State: cage.CheckPassed},
			{ID: "udp_policy", State: cage.CheckPassed},
			{ID: "ipv6_policy", State: cage.CheckPassed},
			{ID: "dns_transport", State: cage.CheckPassed},
		},
	}
	svc.exitIP = "198.51.100.10"
	svc.location = &core.Location{
		IP:                       "198.51.100.10",
		CountryCode:              "JP",
		ASN:                      "AS14061 DigitalOcean",
		Timezone:                 "Asia/Tokyo",
		SuggestedBrowserLanguage: "ja-JP",
	}
	svc.mu.Unlock()

	base := svc.BuildArmorReport(context.Background())
	if base.BaseScore != 60 {
		t.Fatalf("expected full 60 base score, got %d", base.BaseScore)
	}
	if base.TotalScore != 72 {
		t.Fatalf("expected baseline score 72 (60 base + 4 exit + 4 escort + 4 project), got %d (upgrade=%d)", base.TotalScore, base.UpgradeScore)
	}

	// Upgrade 1: Safe East-Eight (+4) + Bind Node (+4) + Residential ISP (+8 over hosting) + Lock Std Res (+4) + Hosting Shield (+2)
	cfg.Timezone = "Asia/Tokyo"
	cfg.BrowserLanguage = "ja-JP"
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	h.prefs.SetPreferences(core.Preferences{
		AutoTimezone:           true,
		LockStandardResolution: true,
		BlockHostingASN:        true,
	})
	accts.summaries[0].BoundExitNode = "jp-res-1"
	svc.mu.Lock()
	svc.location.ASN = "AS2516 KDDI Corporation"
	svc.mu.Unlock()

	upgraded := svc.BuildArmorReport(context.Background())
	if upgraded.TotalScore != upgraded.MaxAchievableScore {
		t.Fatalf("expected full achievable score %d after all upgrades, got %d (base=%d upgrade=%d)", upgraded.MaxAchievableScore, upgraded.TotalScore, upgraded.BaseScore, upgraded.UpgradeScore)
	}
	if upgraded.Tier != "hardened" {
		t.Fatalf("expected hardened tier, got %s", upgraded.Tier)
	}

	// Fault drops base score and sets degraded tier.
	svc.mu.Lock()
	svc.report.Checks[1].State = cage.CheckFailed
	svc.report.Checks[1].Title = "UDP 拦截"
	svc.mu.Unlock()
	faulted := svc.BuildArmorReport(context.Background())
	if faulted.Tier != "degraded" || faulted.BaseScore >= 60 {
		t.Fatalf("expected degraded tier and reduced base score on UDP failure, got tier=%s base=%d", faulted.Tier, faulted.BaseScore)
	}
}

type fakeArmorEnv struct {
	applyFn func(profile core.SavedProfile, restart bool) error
}

func (f *fakeArmorEnv) StartEnvironment(bool) error { return nil }
func (f *fakeArmorEnv) StopEnvironment() error      { return nil }
func (f *fakeArmorEnv) Attach() error               { return nil }
func (f *fakeArmorEnv) PrepareEnvironment() error   { return nil }
func (f *fakeArmorEnv) GuestUpdateRequired() bool   { return false }
func (f *fakeArmorEnv) Apply(profile core.SavedProfile, restart bool) error {
	if f.applyFn != nil {
		return f.applyFn(profile, restart)
	}
	return nil
}

func TestHandleApplyArmorSubmitsSettingsJobForRestartAndSurfacesErrors(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	cfg := cage.DefaultConfig()
	cfg.Timezone = "Asia/Shanghai"
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	h.prefs.SetPreferences(core.Preferences{AutoTimezone: true})

	started := make(chan struct{})
	release := make(chan struct{})
	h.svc.deps.Env = &fakeArmorEnv{
		applyFn: func(profile core.SavedProfile, _ bool) error {
			close(started)
			<-release
			return errors.New("restart failed: vm disk busy")
		},
	}

	req := httptest.NewRequest(http.MethodPost, h.origin+"/api/safety/armor/apply", strings.NewReader(`{"action":"safe_east_eight"}`))
	req.Header.Set("Origin", h.origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 submitting restart job, got %d: %s", w.Code, w.Body.String())
	}
	var resp ArmorApplyResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || !resp.Applied {
		t.Fatalf("unexpected response: %s (%v)", w.Body.String(), err)
	}

	<-started
	snap := h.jobs.Snapshot()
	if snap.Kind != "settings" || !snap.Running {
		t.Fatalf("expected running settings job, got %+v", snap)
	}

	// Concurrent request while settings job is active must be rejected with 409.
	req2 := httptest.NewRequest(http.MethodPost, h.origin+"/api/safety/armor/apply", strings.NewReader(`{"action":"safe_east_eight"}`))
	req2.Header.Set("Origin", h.origin)
	req2.Header.Set("Content-Type", "application/json")
	req2.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	w2 := httptest.NewRecorder()
	h.router.ServeHTTP(w2, req2)
	if w2.Code != http.StatusConflict {
		t.Fatalf("expected 409 when settings job is busy, got %d: %s", w2.Code, w2.Body.String())
	}

	close(release)
	h.jobs.workers.Wait()

	finalSnap := h.jobs.Snapshot()
	if finalSnap.Running || !strings.Contains(finalSnap.Error, "restart failed") {
		t.Fatalf("expected background apply error recorded on job snapshot, got %+v", finalSnap)
	}
	h.events.mu.Lock()
	eventCount := len(h.events.events)
	h.events.mu.Unlock()
	if eventCount == 0 {
		t.Fatal("expected publishSafety ControlWS event after settings job finished")
	}
}

func TestHandleApplyArmorHostingShieldReturns200WhenSavedAndBlocked(t *testing.T) {
	t.Run("persisted hosting shield with safety check block returns 200 and refreshed report", func(t *testing.T) {
		h := newSafetyHarness(t)
		h.rt.vmRunning.Store(true)
		cfg := cage.DefaultConfig()
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		h.prefs.SetPreferences(core.Preferences{BlockHostingASN: false})
		h.svc.deps.Env = &fakeArmorEnv{
			applyFn: func(profile core.SavedProfile, _ bool) error {
				// Simulate Env.Apply persisting preferences then RunSafetyCheck blocking datacenter IP.
				h.prefs.SetPreferences(profile.Preferences)
				return errors.New("当前出口 ASN 属于机房/数据中心，已拦截外网")
			},
		}

		enable := true
		body, _ := json.Marshal(ArmorApplyRequest{Action: "enable_hosting_shield", Enable: &enable})
		req := httptest.NewRequest(http.MethodPost, h.origin+"/api/safety/armor/apply", strings.NewReader(string(body)))
		req.Header.Set("Origin", h.origin)
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
		w := httptest.NewRecorder()
		h.router.ServeHTTP(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 when hosting shield persisted and enforced, got %d: %s", w.Code, w.Body.String())
		}
		var resp ArmorApplyResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || !resp.Applied {
			t.Fatalf("unexpected response: %s (%v)", w.Body.String(), err)
		}
		if !h.prefs.GetPreferences().BlockHostingASN {
			t.Fatal("expected BlockHostingASN persisted")
		}
	})

	t.Run("genuine persistence error before saving still returns 409", func(t *testing.T) {
		h := newSafetyHarness(t)
		cfg := cage.DefaultConfig()
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		h.prefs.SetPreferences(core.Preferences{BlockHostingASN: false})
		h.svc.deps.Env = &fakeArmorEnv{
			applyFn: func(core.SavedProfile, bool) error {
				return errors.New("disk full: cannot write workbench.json")
			},
		}

		enable := true
		body, _ := json.Marshal(ArmorApplyRequest{Action: "enable_hosting_shield", Enable: &enable})
		req := httptest.NewRequest(http.MethodPost, h.origin+"/api/safety/armor/apply", strings.NewReader(string(body)))
		req.Header.Set("Origin", h.origin)
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
		w := httptest.NewRecorder()
		h.router.ServeHTTP(w, req)

		if w.Code != http.StatusConflict {
			t.Fatalf("expected 409 on real persistence error, got %d: %s", w.Code, w.Body.String())
		}
	})
}
