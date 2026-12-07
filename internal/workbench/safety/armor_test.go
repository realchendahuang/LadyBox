package safety

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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
	summaries     []core.AccountIsolationSummary
	alerts        []core.ExitLedgerAlert
	sharedWarning string
}

func (f *fakeArmorAccounts) ActiveAccounts() []string { return nil }
func (f *fakeArmorAccounts) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	return f.summaries, nil
}
func (f *fakeArmorAccounts) EvaluateSharedExitWarningForAccounts() string { return f.sharedWarning }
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
	if base.SummaryTag != "JP 机房 · Asia/Shanghai" {
		t.Fatalf("expected spaced summary tag, got %q", base.SummaryTag)
	}
	bannedJargon := []string{
		"gitguard", "SMBIOS Type 0~4", "Virtio", "Apple Silicon 虚拟化框架（VZ）", "Kiosk", "webdriver=false", "Intl 时区特征", "满级防封护甲", "脏 IP 沾染",
		"气闸", "递信口", "护甲", "盒内", "玻璃盒", "大小姐", "安检", "时光机", "安全休眠", "客机",
	}
	rawBase, _ := json.Marshal(base)
	for _, term := range bannedJargon {
		if strings.Contains(string(rawBase), term) {
			t.Fatalf("armor report leaked jargon %q: %s", term, string(rawBase))
		}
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

func TestBuildArmorReportOfflineNoProxyMode(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.gate = &cage.GateStatus{
		Policy: cage.SafetyPolicyVersion,
		Mode:   cage.GateClosed,
		Reason: "未配置代理，当前处于离线隔离状态",
	}
	h.svc.report = nil
	h.svc.exitIP = ""
	h.svc.location = nil
	h.svc.mu.Unlock()

	rep := h.svc.BuildArmorReport(context.Background())
	if rep.BaseScore != 60 {
		t.Fatalf("expected full 60 base score in offline isolation mode, got %d", rep.BaseScore)
	}
	if len(rep.BaseModules) < 2 || !strings.Contains(rep.BaseModules[0].Evidence, "离线隔离") || !strings.Contains(rep.BaseModules[1].Evidence, "离线隔离") {
		t.Fatalf("expected clear offline isolation evidence in A1/A2, got %+v", rep.BaseModules[:2])
	}
	if len(rep.UpgradeModules) == 0 || !strings.Contains(rep.UpgradeModules[0].Evidence, "尚未配置代理节点") {
		t.Fatalf("expected friendly offline prompt in B1, got %+v", rep.UpgradeModules)
	}
	bannedJargon := []string{
		"gitguard", "SMBIOS Type 0~4", "Virtio", "Kiosk", "webdriver=false", "满级防封护甲",
		"气闸", "递信口", "护甲", "盒内", "玻璃盒", "大小姐", "安检", "时光机", "安全休眠", "客机",
	}
	raw, _ := json.Marshal(rep)
	for _, term := range bannedJargon {
		if strings.Contains(string(raw), term) {
			t.Fatalf("offline armor report leaked jargon %q: %s", term, string(raw))
		}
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

type armorCustomEnvGuest struct {
	*fakeGuest
	quickFn func(ctx context.Context, cmd string) ([]byte, error)
}

func (g *armorCustomEnvGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	if g.quickFn != nil {
		return g.quickFn(ctx, cmd)
	}
	return nil, nil
}

func TestBuildArmorReportManagedCustomProviderModeSuppressesFalseAlert(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	cfg := cage.DefaultConfig()
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.report = &cage.SafetyReport{
		Checks: []cage.SafetyCheck{
			{ID: "proxy_transport", State: cage.CheckPassed},
			{ID: "udp_policy", State: cage.CheckPassed},
			{ID: "ipv6_policy", State: cage.CheckPassed},
			{ID: "dns_transport", State: cage.CheckPassed},
		},
	}
	h.svc.mu.Unlock()

	h.svc.deps.Guest = &armorCustomEnvGuest{
		fakeGuest: h.guest,
		quickFn: func(_ context.Context, cmd string) ([]byte, error) {
			if strings.Contains(cmd, "ANTHROPIC_BASE_URL") {
				return []byte("http://127.0.0.1:18970"), nil
			}
			return nil, nil
		},
	}

	// 1. Official subscription mode + custom ANTHROPIC_BASE_URL must still raise high-severity alert.
	subRep := h.svc.BuildArmorReport(context.Background())
	foundAlert := false
	for _, a := range subRep.ActiveAlerts {
		if a.Code == "custom_anthropic_base_url" && a.Severity == "high" {
			foundAlert = true
		}
	}
	if !foundAlert {
		t.Fatalf("expected custom_anthropic_base_url high alert in subscription mode, got %+v", subRep.ActiveAlerts)
	}
	if subRep.BaseScore != 52 {
		t.Fatalf("expected BaseScore 52 (-8 on A4) in subscription mode with custom base URL, got %d", subRep.BaseScore)
	}

	// 2. LadyBox-managed custom provider mode must NOT emit false-positive alert and keeps full A4 score.
	providerStorePath := filepath.Join(h.profile, "claude-providers.json")
	if err := core.WritePrivate(providerStorePath, map[string]any{
		"version":            1,
		"active_mode":        "provider",
		"active_provider_id": "magpie-12345678",
		"providers": []map[string]any{
			{"id": "magpie-12345678", "name": "Magpie 本机路由"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	provRep := h.svc.BuildArmorReport(context.Background())
	for _, a := range provRep.ActiveAlerts {
		if a.Code == "custom_anthropic_base_url" {
			t.Fatalf("did not expect custom_anthropic_base_url alert in managed provider mode: %+v", a)
		}
	}
	if provRep.BaseScore != 60 {
		t.Fatalf("expected full 60 BaseScore in managed provider mode, got %d", provRep.BaseScore)
	}
	if len(provRep.BaseModules) < 4 || provRep.BaseModules[3].EarnedPoints != 12 || !strings.Contains(provRep.BaseModules[3].Evidence, "Magpie 本机路由") {
		t.Fatalf("expected A4 evidence to describe managed provider bridge, got %+v", provRep.BaseModules)
	}

	bannedJargon := []string{
		"gitguard", "SMBIOS Type 0~4", "Virtio", "Kiosk", "webdriver=false", "满级防封护甲",
		"气闸", "递信口", "护甲", "盒内", "玻璃盒", "大小姐", "安检", "时光机", "安全休眠", "客机",
	}
	raw, _ := json.Marshal(provRep)
	for _, term := range bannedJargon {
		if strings.Contains(string(raw), term) {
			t.Fatalf("managed provider armor report leaked jargon %q: %s", term, string(raw))
		}
	}
}

func TestSafetyExportRedactsPublicIPAndASN(t *testing.T) {
	h := newSafetyHarness(t)
	h.svc.mu.Lock()
	h.svc.report = &cage.SafetyReport{
		Policy: cage.SafetyPolicyVersion,
		Checks: []cage.SafetyCheck{
			{
				ID:       "proxy_transport",
				Title:    "终端检测通道",
				State:    cage.CheckPassed,
				Critical: true,
				Evidence: "出口 IP 198.51.100.42",
			},
			{
				ID:       "exit_consistency",
				Title:    "出口符合已保存规则",
				State:    cage.CheckFailed,
				Critical: true,
				Evidence: "宿主机（203.0.113.10）、隔离环境终端（198.51.100.42）与隔离浏览器（2001:db8::9）不一致",
				Remedy:   "检查 /Users/alice/config.json 与 token=super-secret-value",
			},
			{
				ID:       "third_party_reputation",
				Title:    "第三方 IP 信誉与运营商类型",
				State:    cage.CheckFailed,
				Evidence: "检测到当前出口属于数据中心/云主机运营商（AS14061 DigitalOcean · DigitalOcean），极易触发风控。",
			},
		},
	}
	h.svc.mu.Unlock()

	req := httptest.NewRequest(http.MethodGet, h.origin+"/api/safety/report", nil)
	req.Header.Set("Origin", h.origin)
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/safety/report status=%d body=%s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	for _, secret := range []string{"198.51.100.42", "203.0.113.10", "2001:db8::9", "AS14061", "DigitalOcean", "/Users/alice", "super-secret-value"} {
		if strings.Contains(body, secret) {
			t.Fatalf("GET /api/safety/report leaked sensitive value %q: %s", secret, body)
		}
	}
	if !strings.Contains(body, "[ip]") || !strings.Contains(body, "[asn]") {
		t.Fatalf("expected redacted markers in safety report export: %s", body)
	}
}

func TestBuildArmorReportScoreConsistencyModesAndEdgeCases(t *testing.T) {
	t.Run("offline and local provider modes score fairly without N/A penalties and self-consistent denominators", func(t *testing.T) {
		h := newSafetyHarness(t)
		cfg := cage.DefaultConfig()
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		h.prefs.SetPreferences(core.Preferences{AutoTimezone: true})
		h.svc.mu.Lock()
		h.svc.gate = &cage.GateStatus{Policy: cage.SafetyPolicyVersion, Mode: cage.GateClosed}
		h.svc.mu.Unlock()

		// Add local loopback custom provider (e.g. Magpie).
		if err := core.WritePrivate(filepath.Join(h.profile, "claude-providers.json"), map[string]any{
			"version":            1,
			"active_mode":        "provider",
			"active_provider_id": "magpie-local",
			"providers": []map[string]any{
				{"id": "magpie-local", "name": "Magpie", "target_kind": "host_loopback", "network_mode": "auto"},
			},
		}); err != nil {
			t.Fatal(err)
		}

		rep := h.svc.BuildArmorReport(context.Background())
		if rep.BaseMaxScore+rep.UpgradeMaxScore != rep.MaxAchievableScore {
			t.Fatalf("score denominators inconsistent: baseMax=%d upgradeMax=%d maxAchievable=%d", rep.BaseMaxScore, rep.UpgradeMaxScore, rep.MaxAchievableScore)
		}
		if rep.ScoringMode != "local_provider" || rep.Tier != "hardened" {
			t.Fatalf("expected local_provider hardened tier for clean offline bridge, got mode=%q tier=%q total=%d/%d", rep.ScoringMode, rep.Tier, rep.TotalScore, rep.MaxAchievableScore)
		}
		for _, m := range rep.UpgradeModules {
			switch m.ID {
			case "exit_purity", "account_exit_escort":
				if !m.NotApplicable || m.Status != "not_applicable" || m.MaxPoints != 0 {
					t.Fatalf("expected %s to be not_applicable in local_provider mode, got %+v", m.ID, m)
				}
			case "timezone_locale":
				if m.ApplyAction == "follow_exit_timezone" {
					t.Fatalf("offline AutoTimezone=true must not emit no-op follow_exit_timezone button: %+v", m)
				}
				if m.EarnedPoints != m.MaxPoints || m.Status != "active" {
					t.Fatalf("expected full offline B2 score for Etc/UTC, got %+v", m)
				}
			case "display_hardware":
				if m.MaxPoints != 4 {
					t.Fatalf("Apple Silicon display_hardware.MaxPoints = %d, want 4", m.MaxPoints)
				}
			}
		}
	})

	t.Run("stopped VM and CheckUnknown degrade A1/A2/A3/A5 honestly and B2 handles empty timezone/lang cleanly", func(t *testing.T) {
		h := newSafetyHarness(t)
		cfg := cage.DefaultConfig()
		cfg.Timezone = ""
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		rep := h.svc.BuildArmorReport(context.Background())
		if strings.Contains(rep.BaseModules[1].Evidence, "代理内加密 DNS 已生效") {
			t.Fatalf("stopped VM falsely claimed encrypted DNS active: %+v", rep.BaseModules[1])
		}
		if rep.BaseModules[1].EarnedPoints >= rep.BaseModules[1].MaxPoints {
			t.Fatalf("stopped VM should degrade A2 points, got %+v", rep.BaseModules[1])
		}
		for _, a := range rep.ActiveAlerts {
			if strings.Contains(a.Title, "（）") {
				t.Fatalf("empty timezone produced empty parentheses in alert title: %+v", a)
			}
		}

		// Online mode with exitTZ == tz but empty suggestedLang must not emit sync_browser_language (prevents 409).
		cfg.Timezone = "America/Los_Angeles"
		_ = core.WritePrivate(h.configPath, cfg)
		h.svc.mu.Lock()
		h.svc.report = &cage.SafetyReport{
			Checks: []cage.SafetyCheck{
				{ID: "proxy_transport", State: cage.CheckUnknown, Title: "终端检测通道", Evidence: "未完成"},
				{ID: "dns_transport", State: cage.CheckUnknown, Title: "DNS 与解析约束", Evidence: "未完成"},
				{ID: "browser_settings", State: cage.CheckFailed, Title: "浏览器时区与语言", Evidence: "语言不一致"},
			},
		}
		h.svc.exitIP = "198.51.100.77"
		h.svc.location = &core.Location{IP: "198.51.100.77", CountryCode: "US", Timezone: "America/Los_Angeles", SuggestedBrowserLanguage: ""}
		h.svc.mu.Unlock()

		rep2 := h.svc.BuildArmorReport(context.Background())
		if rep2.BaseModules[0].Status != "partial" || rep2.BaseModules[1].Status != "partial" || rep2.BaseModules[4].Status != "warning" {
			t.Fatalf("expected CheckUnknown/CheckFailed degradation on A1/A2/A5, got %+v", rep2.BaseModules)
		}
		for _, m := range rep2.UpgradeModules {
			if m.ID == "timezone_locale" && m.ApplyAction == "sync_browser_language" {
				t.Fatalf("empty suggestedLang must not emit sync_browser_language: %+v", m)
			}
		}
	})
}

type dynamicArmorProjects struct {
	*fakeProjects
	mu sync.Mutex
}

func (p *dynamicArmorProjects) ProjectPaths() ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.paths...), nil
}

func TestArmorCacheTTLAndInvalidation(t *testing.T) {
	if gitGuardScanCacheTTL != 3*time.Minute {
		t.Fatalf("gitGuardScanCacheTTL = %v, want 3m", gitGuardScanCacheTTL)
	}

	h := newSafetyHarness(t)
	projA := t.TempDir()
	projB := t.TempDir()
	projs := &dynamicArmorProjects{fakeProjects: &fakeProjects{paths: []string{projA}}}
	h.svc.deps.Projects = projs

	// 1. Initial scan finds 0 secrets and caches for 3m.
	total, secrets, _ := h.svc.scanAuthorizedProjectsGitGuard(context.Background())
	if total != 1 || secrets != 0 {
		t.Fatalf("initial scan = (%d, %d), want (1, 0)", total, secrets)
	}
	// Drop a secret in projA; within 3m TTL, cache hit keeps 0 findings until invalidated.
	if err := os.WriteFile(filepath.Join(projA, ".env"), []byte("ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdef1234567890abcdef\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	totalCached, secretsCached, _ := h.svc.scanAuthorizedProjectsGitGuard(context.Background())
	if totalCached != 1 || secretsCached != 0 {
		t.Fatalf("expected cached result within 3m TTL, got (%d, %d)", totalCached, secretsCached)
	}

	// 2. Adding a project changes the authorized project fingerprint -> immediate cache invalidation!
	projs.mu.Lock()
	projs.paths = []string{projA, projB}
	projs.mu.Unlock()
	totalAdded, secretsAdded, _ := h.svc.scanAuthorizedProjectsGitGuard(context.Background())
	if totalAdded != 2 || secretsAdded == 0 {
		t.Fatalf("expected immediate rescan on project add, got total=%d secrets=%d", totalAdded, secretsAdded)
	}

	// 3. Removing .env and calling InvalidateArmorCaches() reflects changes immediately.
	if err := os.Remove(filepath.Join(projA, ".env")); err != nil {
		t.Fatal(err)
	}
	h.svc.InvalidateArmorCaches()

	_, secretsCleared, _ := h.svc.scanAuthorizedProjectsGitGuard(context.Background())
	if secretsCleared != 0 {
		t.Fatalf("expected InvalidateArmorCaches to clear git-guard cache, got secrets=%d", secretsCleared)
	}
}

func TestSafetyServiceLocationsBoundedAt256WithLRUEviction(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = "socks5://127.0.0.1:17896"
	cfg.ProxyRevision = "rev-1"
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US"}
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	h.proxy.probeByIP = func(_ context.Context, _ cage.Config, ip string) (core.Location, error) {
		return core.Location{IP: ip, CountryCode: "US", Country: "United States", ASN: "AS7922 Comcast Cable"}, nil
	}

	// Populate exactly maxCachedLocations entries.
	firstIP := "198.51.0.1"
	secondIP := "198.51.0.2"
	for i := 1; i <= maxCachedLocations; i++ {
		ip := fmt.Sprintf("198.51.%d.%d", i/250, (i%250)+1)
		if i == 1 {
			ip = firstIP
		} else if i == 2 {
			ip = secondIP
		}
		state, reason := h.svc.CheckExitPolicy(context.Background(), cfg, ip)
		if state != cage.CheckPassed {
			t.Fatalf("CheckExitPolicy(%s) = %v (%s), want passed", ip, state, reason)
		}
	}

	// Touch firstIP so it becomes most-recently-used; secondIP is now the LRU victim.
	if state, _ := h.svc.CheckExitPolicy(context.Background(), cfg, firstIP); state != cage.CheckPassed {
		t.Fatalf("re-checking %s failed", firstIP)
	}

	// Insert 40 additional dynamic residential IPs (both via CheckExitPolicy and FinishLocationProbe).
	for i := 1; i <= 20; i++ {
		ip := fmt.Sprintf("203.0.113.%d", i)
		_, _ = h.svc.CheckExitPolicy(context.Background(), cfg, ip)
	}
	for i := 21; i <= 40; i++ {
		ip := fmt.Sprintf("203.0.113.%d", i)
		if err := h.svc.FinishLocationProbe(cfg, core.Location{IP: ip, CountryCode: "US", ASN: "AS7922 Comcast Cable"}, nil); err != nil {
			t.Fatalf("FinishLocationProbe(%s) failed: %v", ip, err)
		}
	}

	h.svc.mu.Lock()
	locLen := len(h.svc.locations)
	_, hasFirst := h.svc.locations[firstIP]
	_, hasSecond := h.svc.locations[secondIP]
	_, hasNewest := h.svc.locations["203.0.113.40"]
	h.svc.mu.Unlock()

	if locLen != maxCachedLocations {
		t.Fatalf("locations map size = %d, want bounded cap %d", locLen, maxCachedLocations)
	}
	if !hasFirst {
		t.Fatalf("expected recently touched IP %s to survive LRU eviction", firstIP)
	}
	if hasSecond {
		t.Fatalf("expected least-recently-used IP %s to be evicted", secondIP)
	}
	if !hasNewest {
		t.Fatal("expected newest IP 203.0.113.40 to be retained")
	}
}

func TestBuildArmorReportSurfacesSharedExitTimezoneMismatchAndBrowserLeakFaults(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	cfg.Timezone = "Asia/Singapore"
	cfg.BrowserLanguage = "en-US"
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	accts := &fakeArmorAccounts{
		summaries: []core.AccountIsolationSummary{
			{ID: "acct1", Enabled: true, Status: "ready"},
			{ID: "acct2", Enabled: true, Status: "ready"},
		},
		sharedWarning: "当前有多个启用的 Claude 账号未绑定独立出口节点，共用同一隔离环境出口 IP 与设备环境存在跨账号关联风险。",
	}
	h.svc.deps.Accounts = accts
	h.prefs.SetPreferences(core.Preferences{AutoTimezone: false})

	h.svc.mu.Lock()
	h.svc.report = &cage.SafetyReport{
		Checks: []cage.SafetyCheck{
			{ID: "proxy_transport", State: cage.CheckPassed},
			{ID: "udp_policy", State: cage.CheckPassed},
			{ID: "ipv6_policy", State: cage.CheckPassed},
			{ID: "dns_transport", State: cage.CheckPassed},
			{ID: "browser_settings", State: cage.CheckFailed, Title: "浏览器时区与语言", Evidence: "浏览器 WebRTC 策略未禁用直连 UDP（当前 \"default\"）"},
		},
	}
	h.svc.exitIP = "203.0.113.55"
	h.svc.location = &core.Location{
		IP:                       "203.0.113.55",
		CountryCode:              "US",
		ASN:                      "AS7922 Comcast Cable",
		Timezone:                 "America/Los_Angeles",
		SuggestedBrowserLanguage: "en-US",
	}
	h.svc.mu.Unlock()

	rep := h.svc.BuildArmorReport(context.Background())
	if rep.Tier != "degraded" {
		t.Fatalf("expected degraded tier on browser WebRTC leak fault, got %q", rep.Tier)
	}
	seenCodes := map[string]ArmorAlert{}
	for _, a := range rep.ActiveAlerts {
		seenCodes[a.Code] = a
	}
	for _, want := range []string{"browser_leak_or_automation", "timezone_exit_mismatch", "shared_exit_accounts"} {
		if _, ok := seenCodes[want]; !ok {
			t.Fatalf("expected alert %q in ActiveAlerts, got %+v", want, rep.ActiveAlerts)
		}
	}
	if seenCodes["browser_leak_or_automation"].Severity != "high" {
		t.Fatalf("expected browser_leak_or_automation severity=high, got %+v", seenCodes["browser_leak_or_automation"])
	}
	if seenCodes["timezone_exit_mismatch"].ApplyAction != "follow_exit_timezone" {
		t.Fatalf("expected timezone_exit_mismatch to offer follow_exit_timezone, got %+v", seenCodes["timezone_exit_mismatch"])
	}
	bannedJargon := []string{
		"gitguard", "SMBIOS Type 0~4", "Virtio", "Apple Silicon 虚拟化框架（VZ）", "Kiosk", "webdriver=false", "Intl 时区特征", "满级防封护甲", "脏 IP 沾染",
		"气闸", "递信口", "护甲", "盒内", "玻璃盒", "大小姐", "安检", "时光机", "安全休眠", "客机",
	}
	raw, _ := json.Marshal(rep)
	for _, term := range bannedJargon {
		if strings.Contains(string(raw), term) {
			t.Fatalf("armor report leaked jargon %q: %s", term, string(raw))
		}
	}
}

func TestBuildArmorReportCloudDirectAndAnthropicDirectAlert(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.gate = &cage.GateStatus{Policy: cage.SafetyPolicyVersion, Mode: cage.GateClosed}
	h.svc.report = nil
	h.svc.exitIP = ""
	h.svc.location = nil
	h.svc.mu.Unlock()

	providerStorePath := filepath.Join(h.profile, "claude-providers.json")

	// 1. Third-party cloud direct provider (DeepSeek) in offlineNoProxy mode -> "云端直连", no Anthropic alert.
	if err := core.WritePrivate(providerStorePath, map[string]any{
		"version":            1,
		"active_mode":        "provider",
		"active_provider_id": "deepseek-1",
		"providers": []map[string]any{
			{
				"id":           "deepseek-1",
				"name":         "DeepSeek",
				"base_url":     "https://api.deepseek.com/anthropic",
				"target_kind":  "cloud",
				"network_mode": "direct",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	dsRep := h.svc.BuildArmorReport(context.Background())
	if !strings.Contains(dsRep.SummaryTag, "云端直连") {
		t.Fatalf("expected SummaryTag to include 云端直连 for cloud direct provider, got %q", dsRep.SummaryTag)
	}
	for _, a := range dsRep.ActiveAlerts {
		if a.Code == "anthropic_api_direct_host_ip" {
			t.Fatalf("did not expect anthropic_api_direct_host_ip alert for DeepSeek: %+v", a)
		}
	}

	// 2. Official api.anthropic.com provider without proxy -> must emit high-severity anthropic_api_direct_host_ip alert!
	if err := core.WritePrivate(providerStorePath, map[string]any{
		"version":            1,
		"active_mode":        "provider",
		"active_provider_id": "anthropic-1",
		"providers": []map[string]any{
			{
				"id":           "anthropic-1",
				"name":         "Anthropic API",
				"base_url":     "https://api.anthropic.com",
				"target_kind":  "cloud",
				"network_mode": "auto",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	antRep := h.svc.BuildArmorReport(context.Background())
	foundAnthropicAlert := false
	for _, a := range antRep.ActiveAlerts {
		if a.Code == "anthropic_api_direct_host_ip" && a.Severity == "high" {
			foundAnthropicAlert = true
			if a.ActionRoute != "providers" {
				t.Fatalf("expected anthropic_api_direct_host_ip to route to providers, got %q", a.ActionRoute)
			}
		}
	}
	if !foundAnthropicAlert {
		t.Fatalf("expected high-severity anthropic_api_direct_host_ip alert, got %+v", antRep.ActiveAlerts)
	}

	bannedJargon := []string{
		"gitguard", "SMBIOS Type 0~4", "Virtio", "Apple Silicon 虚拟化框架（VZ）", "Kiosk", "webdriver=false", "Intl 时区特征", "满级防封护甲", "脏 IP 沾染",
		"气闸", "递信口", "护甲", "盒内", "玻璃盒", "大小姐", "安检", "时光机", "安全休眠", "客机",
	}
	raw, _ := json.Marshal(antRep)
	for _, term := range bannedJargon {
		if strings.Contains(string(raw), term) {
			t.Fatalf("cloud provider armor report leaked jargon %q: %s", term, string(raw))
		}
	}
}

func TestBuildArmorReportDistinguishesHostingBlockRegionAndPolicyMismatch(t *testing.T) {
	t.Run("US hosting IP blocked by BlockHostingASN surfaces hosting_exit_blocked with disable action instead of unsupported region", func(t *testing.T) {
		h := newSafetyHarness(t)
		cfg := cage.DefaultConfig()
		cfg.Timezone = "America/Los_Angeles"
		cfg.BrowserLanguage = "en-US"
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		h.prefs.SetPreferences(core.Preferences{BlockHostingASN: true})
		h.svc.mu.Lock()
		h.svc.report = &cage.SafetyReport{
			Checks: []cage.SafetyCheck{
				{ID: "proxy_transport", State: cage.CheckPassed},
				{ID: "udp_policy", State: cage.CheckPassed},
				{ID: "ipv6_policy", State: cage.CheckPassed},
				{ID: "dns_transport", State: cage.CheckPassed},
				{
					ID:       "exit_consistency",
					State:    cage.CheckFailed,
					Critical: true,
					Evidence: "出口属于数据中心或云厂商 ASN（AS14061 DigitalOcean · DigitalOcean），已按「拦截机房 / VPN 出口」规则拦截",
				},
				{
					ID:       "third_party_reputation",
					State:    cage.CheckFailed,
					Critical: true,
					Evidence: "检测到当前出口属于数据中心/云主机运营商（AS14061 DigitalOcean · DigitalOcean）",
				},
			},
		}
		h.svc.exitIP = "198.51.100.10"
		h.svc.location = &core.Location{
			IP:                       "198.51.100.10",
			CountryCode:              "US",
			ASN:                      "AS14061 DigitalOcean",
			Timezone:                 "America/Los_Angeles",
			SuggestedBrowserLanguage: "en-US",
		}
		h.svc.mu.Unlock()

		rep := h.svc.BuildArmorReport(context.Background())
		if !rep.BlockHostingASN {
			t.Fatal("expected BlockHostingASN=true on armor report")
		}
		var foundHostingBlock bool
		for _, a := range rep.ActiveAlerts {
			if a.Code == "unsupported_exit_region" {
				t.Fatalf("US hosting block must never emit unsupported_exit_region: %+v", a)
			}
			if a.Code == "hosting_exit_blocked" {
				foundHostingBlock = true
				if a.ApplyAction != "disable_hosting_shield" || a.ApplyLabel == "" {
					t.Fatalf("expected hosting_exit_blocked to provide disable_hosting_shield CTA, got %+v", a)
				}
			}
		}
		if !foundHostingBlock {
			t.Fatalf("expected hosting_exit_blocked alert, got %+v", rep.ActiveAlerts)
		}
		for _, m := range rep.UpgradeModules {
			if m.ID == "exit_purity" {
				if m.ApplyAction != "disable_hosting_shield" || strings.Contains(m.Evidence, "暂不支持的地区") {
					t.Fatalf("unexpected exit_purity module for US hosting block: %+v", m)
				}
			}
			if m.ID == "project_guard" {
				if m.ApplyAction != "" || m.MaxPoints != 4 || m.EarnedPoints != 4 {
					t.Fatalf("project_guard must stay decoupled from hosting shield (4/4 pure git guard), got %+v", m)
				}
			}
		}

		// Disable via POST /api/safety/armor/apply {"action":"disable_hosting_shield"} and verify immediate recovery
		// even when the cached report still holds the stale hosting-block check (e.g. stopped/paused environment).
		h.svc.deps.Env = &fakeArmorEnv{
			applyFn: func(profile core.SavedProfile, _ bool) error {
				h.prefs.SetPreferences(profile.Preferences)
				return nil
			},
		}
		req := httptest.NewRequest(http.MethodPost, h.origin+"/api/safety/armor/apply", strings.NewReader(`{"action":"disable_hosting_shield"}`))
		req.Header.Set("Origin", h.origin)
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
		w := httptest.NewRecorder()
		h.router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("disable_hosting_shield returned %d: %s", w.Code, w.Body.String())
		}
		if h.prefs.GetPreferences().BlockHostingASN {
			t.Fatal("expected BlockHostingASN=false after disable_hosting_shield")
		}
		var resp ArmorApplyResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || !resp.Applied {
			t.Fatalf("unexpected disable_hosting_shield response: %s (%v)", w.Body.String(), err)
		}
		if resp.Report.BlockHostingASN {
			t.Fatal("expected refreshed report BlockHostingASN=false")
		}
		for _, a := range resp.Report.ActiveAlerts {
			if a.Code == "hosting_exit_blocked" || a.Code == "unsupported_exit_region" || a.Code == "exit_policy_mismatch" {
				t.Fatalf("expected stale hosting block alerts cleared after disabling, got %+v", a)
			}
		}
	})

	t.Run("genuine unsupported region still emits unsupported_exit_region and static-IP drift emits exit_policy_mismatch", func(t *testing.T) {
		h := newSafetyHarness(t)
		cfg := cage.DefaultConfig()
		if err := core.WritePrivate(h.configPath, cfg); err != nil {
			t.Fatal(err)
		}
		h.prefs.SetPreferences(core.Preferences{BlockHostingASN: false})

		// 1. Unsupported country (HK) -> unsupported_exit_region
		h.svc.mu.Lock()
		h.svc.exitIP = "203.0.113.8"
		h.svc.location = &core.Location{IP: "203.0.113.8", CountryCode: "HK", ASN: "AS4515 PCCW"}
		h.svc.report = &cage.SafetyReport{
			Checks: []cage.SafetyCheck{
				{ID: "exit_consistency", State: cage.CheckFailed, Evidence: "检测出口位于 Anthropic 不支持地区（香港 / HK），外网保持关闭"},
			},
		}
		h.svc.mu.Unlock()

		hkRep := h.svc.BuildArmorReport(context.Background())
		foundUnsupported := false
		for _, a := range hkRep.ActiveAlerts {
			if a.Code == "unsupported_exit_region" {
				foundUnsupported = true
			}
		}
		if !foundUnsupported {
			t.Fatalf("expected unsupported_exit_region for HK exit, got %+v", hkRep.ActiveAlerts)
		}

		// 2. Supported US exit failing static IP rule -> exit_policy_mismatch (never unsupported_exit_region)
		h.svc.mu.Lock()
		h.svc.exitIP = "198.51.100.99"
		h.svc.location = &core.Location{IP: "198.51.100.99", CountryCode: "US", ASN: "AS7922 Comcast Cable"}
		h.svc.report = &cage.SafetyReport{
			Checks: []cage.SafetyCheck{
				{ID: "exit_consistency", State: cage.CheckFailed, Evidence: "检测出口已偏离绑定的静态 IP"},
			},
		}
		h.svc.mu.Unlock()

		driftRep := h.svc.BuildArmorReport(context.Background())
		foundMismatch := false
		for _, a := range driftRep.ActiveAlerts {
			if a.Code == "unsupported_exit_region" {
				t.Fatalf("static IP drift on US exit must not emit unsupported_exit_region: %+v", a)
			}
			if a.Code == "exit_policy_mismatch" && strings.Contains(a.Detail, "偏离绑定的静态 IP") {
				foundMismatch = true
			}
		}
		if !foundMismatch {
			t.Fatalf("expected exit_policy_mismatch for static IP drift, got %+v", driftRep.ActiveAlerts)
		}
	})
}
