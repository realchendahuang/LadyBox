package env

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestApplyAndRestoreEnforceConfigAndWorkspaceValidation(t *testing.T) {
	h := newTestHarness(t)
	h.svc.runCageHook = func(args ...string) error { return nil }
	h.svc.attachHook = func() error { return nil }

	originalConfig, err := os.ReadFile(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	baseCfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	basePrefs := h.svc.GetPreferences()

	invalidCases := []struct {
		name   string
		mutate func(*core.SavedProfile)
	}{
		{
			name:   "invalid_timezone",
			mutate: func(p *core.SavedProfile) { p.Config.Timezone = "Mars/Olympus_Mons" },
		},
		{
			name:   "local_timezone",
			mutate: func(p *core.SavedProfile) { p.Config.Timezone = "Local" },
		},
		{
			name:   "invalid_locale",
			mutate: func(p *core.SavedProfile) { p.Config.Locale = "en_US" },
		},
		{
			name:   "invalid_proxy_hostname",
			mutate: func(p *core.SavedProfile) { p.Config.ProxyURL = "socks5://evil.example:1080" },
		},
		{
			name:   "invalid_proxy_scheme",
			mutate: func(p *core.SavedProfile) { p.Config.ProxyURL = "ftp://127.0.0.1:8080" },
		},
		{
			name:   "invalid_dns_url",
			mutate: func(p *core.SavedProfile) { p.Config.DNSURL = "http://1.1.1.1/dns-query" },
		},
		{
			name:   "workspace_is_profile_dir",
			mutate: func(p *core.SavedProfile) { p.Preferences.Workspace = h.svc.profile },
		},
		{
			name:   "workspace_missing",
			mutate: func(p *core.SavedProfile) { p.Preferences.Workspace = filepath.Join(t.TempDir(), "does-not-exist") },
		},
		{
			name:   "invalid_browser_home",
			mutate: func(p *core.SavedProfile) { p.Preferences.BrowserHomeURL = "javascript:alert(1)" },
		},
		{
			name:   "negative_idle_suspend_minutes",
			mutate: func(p *core.SavedProfile) { p.Preferences.IdleSuspendMinutes = -15 },
		},
		{
			name:   "excessive_idle_suspend_minutes",
			mutate: func(p *core.SavedProfile) { p.Preferences.IdleSuspendMinutes = maxIdleSuspendMinutes + 1 },
		},
	}

	prevPath := filepath.Join(h.svc.profile, "previous-profile.json")
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			candidate := core.SavedProfile{Config: baseCfg, Preferences: basePrefs}
			tc.mutate(&candidate)

			if err := h.svc.Apply(candidate, false); err == nil {
				t.Fatalf("Apply accepted invalid profile %s", tc.name)
			}
			afterApply, _ := os.ReadFile(h.svc.configPath)
			if !bytes.Equal(originalConfig, afterApply) {
				t.Fatalf("Apply mutated config.json on invalid profile %s", tc.name)
			}

			raw, err := json.Marshal(candidate)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(prevPath, raw, 0o600); err != nil {
				t.Fatal(err)
			}
			w := h.req(http.MethodPost, "/api/restore", h.svc.origin, "{}", true, false)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("POST /api/restore with %s = %d (want 400): %s", tc.name, w.Code, w.Body.String())
			}
			afterRestore, _ := os.ReadFile(h.svc.configPath)
			if !bytes.Equal(originalConfig, afterRestore) {
				t.Fatalf("handleRestore mutated config.json on invalid profile %s", tc.name)
			}
			h.proxy.mu.Lock()
			savedCount := len(h.proxy.savedConfigs)
			h.proxy.mu.Unlock()
			if savedCount != 0 {
				t.Fatalf("invalid profile %s unexpectedly invoked SaveExitPolicyConfig (%d times)", tc.name, savedCount)
			}
		})
	}

	target := filepath.Join(t.TempDir(), "real.json")
	validBytes, _ := json.Marshal(core.SavedProfile{Config: baseCfg, Preferences: basePrefs})
	if err := os.WriteFile(target, validBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(prevPath)
	if err := os.Symlink(target, prevPath); err != nil {
		t.Fatal(err)
	}
	w := h.req(http.MethodPost, "/api/restore", h.svc.origin, "{}", true, false)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("POST /api/restore accepted symlink previous-profile.json: %d %s", w.Code, w.Body.String())
	}
	_ = os.Remove(prevPath)

	// Valid previous-profile.json restores cleanly via Apply while preserving the managed endpoint.
	validWorkspace := t.TempDir()
	validRestore := core.SavedProfile{
		Config: cage.Config{
			ProxyURL:        "socks5://127.0.0.1:17896",
			DNSURL:          "https://1.1.1.1/dns-query",
			Timezone:        "Asia/Tokyo",
			Locale:          "en_US.UTF-8",
			BrowserLanguage: "en-US",
			ExitPolicy:      cage.ExitPolicy{Mode: "dynamic", Scope: "any"}.Normalized(),
		},
		Preferences: core.Preferences{
			Keyboard:           "mac",
			IdleSuspendMinutes: 30,
			Workspace:          validWorkspace,
			BrowserHomeURL:     "https://example.com/",
		},
	}
	if err := h.svc.Apply(validRestore, false); err != nil {
		t.Fatalf("Apply rejected valid profile: %v", err)
	}
	h.proxy.mu.Lock()
	savedCfgs := append([]cage.Config(nil), h.proxy.savedConfigs...)
	h.proxy.mu.Unlock()
	if len(savedCfgs) != 1 || savedCfgs[0].Timezone != "Asia/Tokyo" || savedCfgs[0].ProxyURL != baseCfg.ProxyURL || savedCfgs[0].ProxyRevision != baseCfg.ProxyRevision {
		t.Fatalf("unexpected saved config after valid Apply: %+v", savedCfgs)
	}
	if got := h.svc.GetPreferences().Workspace; got == "" {
		t.Fatal("expected valid workspace to be persisted")
	}
	if got := h.svc.GetPreferences().IdleSuspendMinutes; got != 30 {
		t.Fatalf("expected IdleSuspendMinutes=30 after valid Apply, got %d", got)
	}

	// Offline/direct WritePrivate path also persists validated config to disk.
	h.svc.deps.Proxy = nil
	validRestore.Config.Timezone = "America/New_York"
	if err := h.svc.Apply(validRestore, false); err != nil {
		t.Fatalf("direct Apply rejected valid profile: %v", err)
	}
	loaded, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Timezone != "America/New_York" || loaded.ProxyURL != baseCfg.ProxyURL {
		t.Fatalf("unexpected persisted config on disk after direct Apply: %+v", loaded)
	}
}
