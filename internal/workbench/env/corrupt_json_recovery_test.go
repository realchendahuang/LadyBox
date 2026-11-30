package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestCorruptAndZeroByteConfigEnvironmentAndStateSelfHeal(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{"zero_bytes", ""},
		{"truncated", `{"broken":`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newTestHarness(t)

			// 1. config.json -> GET /api/settings quarantines, rewrites fail-closed default, closes gate, returns 200.
			if err := os.WriteFile(h.svc.configPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			w := h.req(http.MethodGet, "/api/settings", "", "", true, false)
			if w.Code != http.StatusOK {
				t.Fatalf("GET /api/settings on %s config.json = %d: %s", tc.name, w.Code, w.Body.String())
			}
			if matches, _ := filepath.Glob(h.svc.configPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined config.json backup, got %v", matches)
			}
			recoveredCfg, err := core.LoadConfig(h.svc.configPath)
			if err != nil {
				t.Fatalf("recovered config.json failed to load: %v", err)
			}
			if recoveredCfg.ProxyRevision != "" || recoveredCfg.RequireManagedProxy(h.svc.profile) == nil {
				t.Fatalf("recovered config.json must stay fail-closed offline: %+v", recoveredCfg)
			}
			if len(h.proxy.closedGates) == 0 {
				t.Fatal("expected CloseProxyGate to be invoked after config.json quarantine recovery")
			}

			// 2. environment.json -> PrepareEnvironment quarantines and succeeds without storage recovery loop.
			envPath := filepath.Join(h.svc.profile, "environment.json")
			if err := os.WriteFile(envPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := h.svc.PrepareEnvironment(); err != nil {
				t.Fatalf("PrepareEnvironment on %s environment.json failed: %v", tc.name, err)
			}
			if matches, _ := filepath.Glob(envPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined environment.json backup, got %v", matches)
			}

			// 3. initialization.json -> GET /api/environment/initialization quarantines and succeeds.
			initPath := filepath.Join(h.svc.profile, "initialization.json")
			if err := os.WriteFile(initPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			wInit := h.req(http.MethodGet, "/api/environment/initialization", "", "", true, false)
			if wInit.Code != http.StatusOK {
				t.Fatalf("GET /api/environment/initialization on %s = %d: %s", tc.name, wInit.Code, wInit.Body.String())
			}
			if matches, _ := filepath.Glob(initPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined initialization.json backup, got %v", matches)
			}

			// 4. appearance.json -> GET /api/appearance quarantines and returns DefaultAppearance.
			appPath := filepath.Join(h.svc.profile, "appearance.json")
			if err := os.WriteFile(appPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			wApp := h.req(http.MethodGet, "/api/appearance", "", "", true, false)
			if wApp.Code != http.StatusOK {
				t.Fatalf("GET /api/appearance on %s = %d: %s", tc.name, wApp.Code, wApp.Body.String())
			}
			var gotApp Appearance
			if err := json.Unmarshal(wApp.Body.Bytes(), &gotApp); err != nil || gotApp.Mode != DefaultAppearance().Mode {
				t.Fatalf("unexpected recovered appearance: %s (%v)", wApp.Body.String(), err)
			}
			if matches, _ := filepath.Glob(appPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined appearance.json backup, got %v", matches)
			}

			// 5. resource-limits.json -> GET /api/environment/resources quarantines and returns automatic limits.
			resPath := cage.ResourceAllocationPath(h.svc.configPath)
			if err := os.WriteFile(resPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			wRes := h.req(http.MethodGet, "/api/environment/resources", "", "", true, false)
			if wRes.Code != http.StatusOK {
				t.Fatalf("GET /api/environment/resources on %s = %d: %s", tc.name, wRes.Code, wRes.Body.String())
			}
			var gotRes ResourceStatusResponse
			if err := json.Unmarshal(wRes.Body.Bytes(), &gotRes); err != nil || !gotRes.Automatic {
				t.Fatalf("expected automatic resource allocation on recovery: %s (%v)", wRes.Body.String(), err)
			}
			if matches, _ := filepath.Glob(resPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined resource-limits.json backup, got %v", matches)
			}

			// 6. workbench.json -> loadPreferencesTolerant (used by runtime.New and StartGuestServices) quarantines and falls back.
			wbPath := filepath.Join(h.svc.profile, "workbench.json")
			if err := os.WriteFile(wbPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			prefs, err := loadPreferencesTolerant(h.svc.profile)
			if err != nil || !prefs.BalancedDisplay || !prefs.AutoTimezone {
				t.Fatalf("loadPreferencesTolerant(%s) = (%+v, %v)", tc.name, prefs, err)
			}
			if matches, _ := filepath.Glob(wbPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined workbench.json backup, got %v", matches)
			}

			// 7. cage-running.json -> IsVMRunning quarantines and returns false.
			instDir := h.svc.InstanceDir()
			if err := os.MkdirAll(instDir, 0o700); err != nil {
				t.Fatal(err)
			}
			runPath := filepath.Join(instDir, "cage-running.json")
			if err := os.WriteFile(runPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if h.svc.IsVMRunning() {
				t.Fatalf("IsVMRunning() returned true on %s cage-running.json", tc.name)
			}
			if matches, _ := filepath.Glob(runPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined cage-running.json backup, got %v", matches)
			}
		})
	}
}
