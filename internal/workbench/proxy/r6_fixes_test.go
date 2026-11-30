package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func startMockMihomoForHotReload(t *testing.T, profile string, initialStore managedproxy.Store, iface string) (*atomic.Int32, *atomic.Bool) {
	t.Helper()
	sockPath, err := managedproxy.PrepareSocket(profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(sockPath)) })
	initialYAML, err := initialStore.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	boundYAML, err := managedproxy.BindInterface(initialYAML, iface)
	if err != nil {
		t.Fatal(err)
	}
	if err := managedproxy.Write(filepath.Join(managedproxy.Dir(profile), "config.yaml"), boundYAML); err != nil {
		t.Fatal(err)
	}

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	loaded := map[string]bool{}
	for _, src := range initialStore.Sources {
		for _, n := range src.Nodes {
			loaded[n.ID] = true
		}
	}
	activeNow := initialStore.Selected
	var reloadCalls atomic.Int32
	var failReload atomic.Bool

	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/configs":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"mixed-port":     initialStore.Port,
				"interface-name": iface,
				"unified-delay":  true,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/proxies/"+managedproxy.Group:
			_ = json.NewEncoder(w).Encode(map[string]any{"now": activeNow})
		case r.Method == http.MethodPut && r.URL.Path == "/configs":
			if failReload.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			if r.URL.Query().Get("force") != "false" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var req struct {
				Payload string `json:"payload"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var parsed struct {
				Proxies []map[string]any `yaml:"proxies"`
				Groups  []struct {
					Name    string   `yaml:"name"`
					Proxies []string `yaml:"proxies"`
				} `yaml:"proxy-groups"`
			}
			if err := yaml.Unmarshal([]byte(req.Payload), &parsed); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			next := map[string]bool{}
			for _, p := range parsed.Proxies {
				if name, _ := p["name"].(string); name != "" {
					next[name] = true
				}
			}
			loaded = next
			for _, g := range parsed.Groups {
				if g.Name == managedproxy.Group && len(g.Proxies) > 0 {
					activeNow = g.Proxies[0]
				}
			}
			reloadCalls.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/proxies/") && strings.HasSuffix(r.URL.Path, "/delay"):
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/proxies/"), "/delay")
			if !loaded[id] {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"delay": 64})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })
	return &reloadCalls, &failReload
}

func TestStandbyImportRefreshDeleteHotReloadsMihomoWithoutClosingGate(t *testing.T) {
	h, gate := interfaceMonitorHarness(t)
	origValidate, origStart, origFetch := validateProxyCore, startProxyCore, fetchProxySource
	t.Cleanup(func() { validateProxyCore, startProxyCore, fetchProxySource = origValidate, origStart, origFetch })
	validateProxyCore = func(_ context.Context, profile string, candidate managedproxy.Store) error {
		_, err := candidate.Runtime(profile)
		return err
	}
	var startCalls atomic.Int32
	startProxyCore = func(context.Context, string, managedproxy.Store) error {
		startCalls.Add(1)
		return nil
	}

	initialStore, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	reloadCalls, failReload := startMockMihomoForHotReload(t, h.profile, initialStore, "en0")

	// 1. Importing backup source B hot-reloads Mihomo without closing gate or restarting core,
	//    so POST /api/proxy/delay on backup node B succeeds immediately.
	backupYAML := `proxies: [{name: backup-jp, type: socks5, server: 203.0.113.10, port: 1080}]`
	if err := h.svc.changeProxy("import", ProxyInput{Name: "backup-sub", Content: backupYAML}, nil); err != nil {
		t.Fatalf("import backup source failed: %v", err)
	}
	if startCalls.Load() != 0 || gate.Status().Mode == cage.GateClosed {
		t.Fatalf("backup import disrupted active proxy: startCalls=%d gate=%v", startCalls.Load(), gate.Status().Mode)
	}
	if reloadCalls.Load() != 1 {
		t.Fatalf("expected 1 hot reload on backup import, got %d", reloadCalls.Load())
	}
	afterImport, _ := managedproxy.Load(h.profile)
	backupNodeID := afterImport.Sources[1].Nodes[0].ID
	w := h.request("POST", "/api/proxy/delay", h.origin, `{"node_id":"`+backupNodeID+`"}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"delay":64`) {
		t.Fatalf("expected newly imported backup node delay probe to succeed immediately, got %d %s", w.Code, w.Body.String())
	}

	// 2. Refreshing backup source B hot-reloads the new node and keeps gate open.
	backupSourceID := afterImport.Sources[1].ID
	afterImport.Sources[1].URL = "https://backup.example/sub"
	if err := afterImport.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: backup-sg, type: socks5, server: 203.0.113.20, port: 1080}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: backupSourceID, HostDownload: true}, nil); err != nil {
		t.Fatalf("refresh backup source failed: %v", err)
	}
	if startCalls.Load() != 0 || gate.Status().Mode == cage.GateClosed || reloadCalls.Load() != 2 {
		t.Fatalf("unexpected state after backup refresh: startCalls=%d gate=%v reloads=%d", startCalls.Load(), gate.Status().Mode, reloadCalls.Load())
	}
	afterRefresh, _ := managedproxy.Load(h.profile)
	refreshedNodeID := afterRefresh.Sources[1].Nodes[0].ID
	w = h.request("POST", "/api/proxy/delay", h.origin, `{"node_id":"`+refreshedNodeID+`"}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"delay":64`) {
		t.Fatalf("expected refreshed backup node delay probe to succeed immediately, got %d %s", w.Code, w.Body.String())
	}

	// 3. Reload API failure degrades cleanly (persists sources.json, keeps gate open, no error returned).
	failReload.Store(true)
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: backup-us, type: socks5, server: 203.0.113.30, port: 1080}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: backupSourceID, HostDownload: true}, nil); err != nil {
		t.Fatalf("reload failure should degrade with warning, got error: %v", err)
	}
	if gate.Status().Mode == cage.GateClosed {
		t.Fatal("failed hot reload must not close EgressGate")
	}
	afterDegrade, _ := managedproxy.Load(h.profile)
	if afterDegrade.Sources[1].Nodes[0].Name != "backup-us" {
		t.Fatalf("sources.json was not persisted on reload degradation: %+v", afterDegrade.Sources[1].Nodes)
	}

	// 4. Deleting unused backup source hot-reloads Mihomo without closing gate.
	failReload.Store(false)
	if err := h.svc.changeProxy("delete", ProxyInput{ID: backupSourceID}, nil); err != nil {
		t.Fatalf("delete backup source failed: %v", err)
	}
	if startCalls.Load() != 0 || gate.Status().Mode == cage.GateClosed || reloadCalls.Load() != 3 {
		t.Fatalf("unexpected state after backup delete: startCalls=%d gate=%v reloads=%d", startCalls.Load(), gate.Status().Mode, reloadCalls.Load())
	}
}

func TestSelectExitNodeAfterStopRestartsCoreAndMutexSerializesMutations(t *testing.T) {
	t.Run("reselecting same node after stop restarts core when Running is false", func(t *testing.T) {
		h, _ := interfaceMonitorHarness(t)
		origValidate, origStart, origStop, origRunning := validateProxyCore, startProxyCore, stopProxyCore, proxyCoreRunning
		t.Cleanup(func() {
			validateProxyCore, startProxyCore, stopProxyCore, proxyCoreRunning = origValidate, origStart, origStop, origRunning
		})
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		var coreRunning atomic.Bool
		coreRunning.Store(true)
		var startCalls atomic.Int32
		startProxyCore = func(context.Context, string, managedproxy.Store) error {
			startCalls.Add(1)
			coreRunning.Store(true)
			return nil
		}
		stopProxyCore = func(string) error {
			coreRunning.Store(false)
			return nil
		}
		proxyCoreRunning = func(context.Context, string, managedproxy.Store) bool {
			return coreRunning.Load()
		}

		p, _ := managedproxy.Load(h.profile)
		sameNodeID := p.Selected

		// 1. When core IS running on sameNodeID, SelectExitNodeWithBeforeCheck takes fast path.
		beforeCalled := false
		if err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), sameNodeID, func(context.Context) error {
			beforeCalled = true
			return nil
		}); err != nil {
			t.Fatalf("fast-path SelectExitNodeWithBeforeCheck failed: %v", err)
		}
		if !beforeCalled || startCalls.Load() != 0 {
			t.Fatalf("expected fast path when running: beforeCalled=%v startCalls=%d", beforeCalled, startCalls.Load())
		}

		// 2. Stop proxy core (cfg.ProxyRevision remains intact, core is stopped).
		if err := h.svc.changeProxy("stop", ProxyInput{}, nil); err != nil {
			t.Fatalf("changeProxy(stop) failed: %v", err)
		}
		if coreRunning.Load() {
			t.Fatal("expected core stopped")
		}

		// 3. Selecting the SAME node must NOT early-return; it must restart core and run safety check!
		if err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), sameNodeID, nil); err != nil {
			t.Fatalf("SelectExitNodeWithBeforeCheck after stop failed: %v", err)
		}
		if startCalls.Load() != 1 || !coreRunning.Load() {
			t.Fatalf("expected core restarted after stop + same-node reselect: startCalls=%d running=%v", startCalls.Load(), coreRunning.Load())
		}
		h.safety.mu.Lock()
		checks := h.safety.runCheckCalls
		paused := h.safety.paused
		h.safety.mu.Unlock()
		if checks != 1 || paused {
			t.Fatalf("expected network resumed and RunSafetyCheck called once, got checks=%d paused=%v", checks, paused)
		}
	})

	t.Run("mutateMu serializes concurrent SelectExitNodeWithBeforeCheck and changeProxy refresh", func(t *testing.T) {
		h, _ := interfaceMonitorHarness(t)
		p, _ := managedproxy.Load(h.profile)
		p.Sources[0].URL = "https://sub.example/nodes"
		if err := p.Import("second", "", []byte(`proxies: [{name: jp-2, type: socks5, server: 198.51.100.2, port: 1080}]`), "second", 0, ""); err != nil {
			t.Fatal(err)
		}
		if err := p.Save(h.profile); err != nil {
			t.Fatal(err)
		}
		nodeB := p.Sources[1].Nodes[0].ID

		origValidate, origStart, origStop, origFetch, origRunning, origReload := validateProxyCore, startProxyCore, stopProxyCore, fetchProxySource, proxyCoreRunning, reloadProxyCoreNodes
		t.Cleanup(func() {
			validateProxyCore, startProxyCore, stopProxyCore, fetchProxySource, proxyCoreRunning, reloadProxyCoreNodes = origValidate, origStart, origStop, origFetch, origRunning, origReload
		})

		var inCritical atomic.Int32
		var overlapDetected atomic.Bool
		enter := func() {
			if inCritical.Add(1) > 1 {
				overlapDetected.Store(true)
			}
			time.Sleep(15 * time.Millisecond)
			inCritical.Add(-1)
		}
		validateProxyCore = func(context.Context, string, managedproxy.Store) error {
			enter()
			return nil
		}
		startProxyCore = func(context.Context, string, managedproxy.Store) error {
			enter()
			return nil
		}
		stopProxyCore = func(string) error { return nil }
		proxyCoreRunning = func(context.Context, string, managedproxy.Store) bool { return false }
		reloadProxyCoreNodes = func(context.Context, string, managedproxy.Store) error { return nil }
		fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
			return []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1}]`), "", nil
		}

		var wg sync.WaitGroup
		wg.Add(2)
		var errSelect, errRefresh error
		go func() {
			defer wg.Done()
			errSelect = h.svc.SelectExitNodeWithBeforeCheck(context.Background(), nodeB, nil)
		}()
		go func() {
			defer wg.Done()
			errRefresh = h.svc.changeProxy("refresh", ProxyInput{ID: "source", HostDownload: true}, nil)
		}()
		wg.Wait()

		if errSelect != nil || errRefresh != nil {
			t.Fatalf("concurrent mutations failed: select=%v refresh=%v", errSelect, errRefresh)
		}
		if overlapDetected.Load() {
			t.Fatal("detected concurrent overlap between SelectExitNodeWithBeforeCheck and changeProxy")
		}
		finalStore, err := managedproxy.Load(h.profile)
		if err != nil {
			t.Fatal(err)
		}
		finalCfg, err := core.LoadConfig(h.configPath)
		if err != nil {
			t.Fatal(err)
		}
		if finalCfg.ProxyRevision != finalStore.Revision {
			t.Fatalf("revision torn between config.json (%q) and sources.json (%q)", finalCfg.ProxyRevision, finalStore.Revision)
		}
	})
}

func TestApplyProxyRollbackRestoresMonitoringAndDefersOnExitNodeChanged(t *testing.T) {
	setupTwoNodes := func(t *testing.T) (*proxyHarness, string, string) {
		t.Helper()
		h, _ := interfaceMonitorHarness(t)
		p, _ := managedproxy.Load(h.profile)
		if err := p.Import("second", "", []byte(`proxies: [{name: bad-node, type: socks5, server: 198.51.100.2, port: 1080}]`), "second", 0, ""); err != nil {
			t.Fatal(err)
		}
		if err := p.Save(h.profile); err != nil {
			t.Fatal(err)
		}
		return h, p.Selected, p.Sources[1].Nodes[0].ID
	}

	t.Run("proxy-page select failure rolls back core and restores RunSafetyCheck when not paused", func(t *testing.T) {
		h, prevID, badID := setupTwoNodes(t)
		origValidate, origStart, origStop := validateProxyCore, startProxyCore, stopProxyCore
		t.Cleanup(func() { validateProxyCore, startProxyCore, stopProxyCore = origValidate, origStart, origStop })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		stopProxyCore = func(string) error { return nil }
		var started []string
		startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
			started = append(started, s.Selected)
			if s.Selected == badID {
				return errors.New("bad node core startup failed")
			}
			return nil
		}

		err := h.svc.changeProxy("select", ProxyInput{NodeID: badID}, nil)
		if err == nil {
			t.Fatal("expected changeProxy(select) error on bad node")
		}
		h.safety.mu.Lock()
		checks := h.safety.runCheckCalls
		h.safety.mu.Unlock()
		if checks != 1 {
			t.Fatalf("expected rollback to call RunSafetyCheck once when unpaused, got %d", checks)
		}
		pAfter, _ := managedproxy.Load(h.profile)
		if pAfter.Selected != prevID {
			t.Fatalf("expected rollback to %q, got %q", prevID, pAfter.Selected)
		}
		if len(started) != 2 || started[0] != badID || started[1] != prevID {
			t.Fatalf("unexpected startProxyCore sequence: %v", started)
		}
	})

	t.Run("proxy-page select failure skips RunSafetyCheck when originally manually paused", func(t *testing.T) {
		h, _, badID := setupTwoNodes(t)
		h.safety.mu.Lock()
		h.safety.paused = true
		h.safety.mu.Unlock()

		origValidate, origStart, origStop := validateProxyCore, startProxyCore, stopProxyCore
		t.Cleanup(func() { validateProxyCore, startProxyCore, stopProxyCore = origValidate, origStart, origStop })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		stopProxyCore = func(string) error { return nil }
		startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
			if s.Selected == badID {
				return errors.New("startup failed")
			}
			return nil
		}

		if err := h.svc.changeProxy("select", ProxyInput{NodeID: badID}, nil); err == nil {
			t.Fatal("expected error")
		}
		h.safety.mu.Lock()
		checks := h.safety.runCheckCalls
		h.safety.mu.Unlock()
		if checks != 0 {
			t.Fatalf("expected RunSafetyCheck skipped when originally paused, got %d", checks)
		}
	})

	t.Run("failure after CancelMonitor/CloseProxyGate before Stop triggers rollback RunSafetyCheck", func(t *testing.T) {
		h, _, badID := setupTwoNodes(t)
		origValidate, origStop := validateProxyCore, stopProxyCore
		t.Cleanup(func() { validateProxyCore, stopProxyCore = origValidate, origStop })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		stopProxyCore = func(string) error { return errors.New("launchctl bootout failed") }

		if err := h.svc.changeProxy("select", ProxyInput{NodeID: badID}, nil); err == nil {
			t.Fatal("expected stopProxyCore error")
		}
		h.safety.mu.Lock()
		checks := h.safety.runCheckCalls
		h.safety.mu.Unlock()
		if checks != 1 {
			t.Fatalf("expected early rollback defer to restore monitoring via RunSafetyCheck, got %d", checks)
		}
	})

	t.Run("OnExitNodeChanged is deferred until after beforeCheck succeeds", func(t *testing.T) {
		h, _, targetID := setupTwoNodes(t)
		origValidate, origStart, origStop := validateProxyCore, startProxyCore, stopProxyCore
		t.Cleanup(func() { validateProxyCore, startProxyCore, stopProxyCore = origValidate, origStart, origStop })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		startProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		stopProxyCore = func(string) error { return nil }

		var events []string
		h.svc.deps.OnExitNodeChanged = func(_ context.Context, _, _ string) {
			events = append(events, "onExitNodeChanged")
		}

		// 1. Failing beforeCheck must NOT invoke OnExitNodeChanged.
		err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			events = append(events, "beforeCheck-fail")
			return errors.New("ide switch failed")
		})
		if err == nil {
			t.Fatal("expected beforeCheck error")
		}
		if strings.Join(events, ",") != "beforeCheck-fail" {
			t.Fatalf("OnExitNodeChanged fired despite beforeCheck failure: %v", events)
		}

		// 2. Succeeding beforeCheck invokes OnExitNodeChanged AFTER beforeCheck.
		events = nil
		err = h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			events = append(events, "beforeCheck-ok")
			return nil
		})
		if err != nil {
			t.Fatalf("SelectExitNodeWithBeforeCheck failed: %v", err)
		}
		if strings.Join(events, ",") != "beforeCheck-ok,onExitNodeChanged" {
			t.Fatalf("expected beforeCheck-ok before onExitNodeChanged, got: %v", events)
		}
	})

	t.Run("AutoTimezone WritePrivate failure before commit still rolls back", func(t *testing.T) {
		h, prevID, targetID := setupTwoNodes(t)
		h.prefs.SetPreferences(core.Preferences{AutoTimezone: true, Keyboard: "mac"})
		cfgBefore, _ := core.LoadConfig(h.configPath)

		origValidate, origStart, origStop, origProbe := validateProxyCore, startProxyCore, stopProxyCore, probeLocationFunc
		t.Cleanup(func() {
			validateProxyCore, startProxyCore, stopProxyCore, probeLocationFunc = origValidate, origStart, origStop, origProbe
		})
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		stopProxyCore = func(string) error { return nil }
		var started []string
		startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
			started = append(started, s.Selected)
			return nil
		}
		probeLocationFunc = func(context.Context, cage.Config) (core.Location, error) {
			return core.Location{IP: "198.51.100.2", CountryCode: "JP", Timezone: "Asia/Tokyo"}, nil
		}
		var onChangedCalls int
		h.svc.deps.OnExitNodeChanged = func(context.Context, string, string) { onChangedCalls++ }

		// Fail WritePrivate(nextCfg) by replacing configPath with an unwritable directory inside beforeCheck,
		// then restore path immediately after beforeCheck? Even cleaner: swap h.rt.configPath isn't re-read,
		// so fail ResumeNetworkIntentAt by making profile/network-intent.json a directory!
		intentDir := filepath.Join(h.profile, "network-intent.json")
		if err := os.Mkdir(intentDir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(intentDir) })

		err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			return nil
		})
		if err == nil {
			t.Fatal("expected AutoTimezone branch error when applySafetyIntent fails")
		}
		if onChangedCalls != 0 || h.env.stopCalls != 0 || h.env.startCalls != 0 {
			t.Fatalf("AutoTimezone pre-commit failure must not trigger OnExitNodeChanged or VM restart: onChanged=%d stop=%d start=%d", onChangedCalls, h.env.stopCalls, h.env.startCalls)
		}
		pAfter, _ := managedproxy.Load(h.profile)
		cfgAfter, _ := core.LoadConfig(h.configPath)
		if pAfter.Selected != prevID || cfgAfter.Timezone != cfgBefore.Timezone {
			t.Fatalf("AutoTimezone pre-commit failure did not roll back: selected=%q want=%q tz=%q wantTz=%q", pAfter.Selected, prevID, cfgAfter.Timezone, cfgBefore.Timezone)
		}
		if len(started) != 2 || started[0] != targetID || started[1] != prevID {
			t.Fatalf("expected rollback to previous core, got starts=%v", started)
		}
	})
}

func TestPurityRetainsCloudflareTraceTorAndRegionWhenExitIPProbeFails(t *testing.T) {
	h := newProxyHarness(t)
	origDelay, origExitIP, origCF, origLoc := probeNodeDelayFunc, probeExitIPFunc, probeCFTraceFunc, probeLocationForIPFunc
	t.Cleanup(func() {
		probeNodeDelayFunc = origDelay
		probeExitIPFunc = origExitIP
		probeCFTraceFunc = origCF
		probeLocationForIPFunc = origLoc
	})

	p, _ := managedproxy.Load(h.profile)
	nodeID := p.Selected
	probeNodeDelayFunc = func(_ context.Context, _, _, _ string) int { return 95 }
	probeExitIPFunc = func(context.Context, cage.Config) (string, error) {
		return "", errors.New("exit ip probe timed out")
	}

	t.Run("Tor (T1) detected via Cloudflare trace blocks verdict even when exit IP probe fails", func(t *testing.T) {
		probeCFTraceFunc = func(context.Context, cage.Config) (string, string, bool) {
			return "198.51.100.8", "T1", true
		}
		w := h.request("POST", "/api/proxy/purity", h.origin, `{"node_id":"`+nodeID+`"}`, true)
		if w.Code != http.StatusOK {
			t.Fatalf("purity probe failed: %d %s", w.Code, w.Body.String())
		}
		var rep PurityReport
		if err := json.Unmarshal(w.Body.Bytes(), &rep); err != nil {
			t.Fatal(err)
		}
		if !rep.IsTor || rep.CloudflareIP != "198.51.100.8" || rep.Verdict != "blocked" || rep.PurityScore > 20 {
			t.Fatalf("expected Tor blocked verdict when exitIP failed, got: %+v", rep)
		}
		if rep.SupportedRegion == nil || *rep.SupportedRegion {
			t.Fatalf("expected SupportedRegion=false for Tor, got: %+v", rep.SupportedRegion)
		}
	})

	t.Run("Unsupported country (CN) detected via Cloudflare trace blocks verdict even when exit IP probe fails", func(t *testing.T) {
		probeCFTraceFunc = func(context.Context, cage.Config) (string, string, bool) {
			return "198.51.100.9", "CN", false
		}
		w := h.request("POST", "/api/proxy/purity", h.origin, `{"node_id":"`+nodeID+`"}`, true)
		if w.Code != http.StatusOK {
			t.Fatalf("purity probe failed: %d %s", w.Code, w.Body.String())
		}
		var rep PurityReport
		if err := json.Unmarshal(w.Body.Bytes(), &rep); err != nil {
			t.Fatal(err)
		}
		if rep.IsTor || rep.CountryCode != "CN" || rep.Verdict != "blocked" || rep.PurityScore > 20 {
			t.Fatalf("expected unsupported CN blocked verdict when exitIP failed, got: %+v", rep)
		}
		if rep.SupportedRegion == nil || *rep.SupportedRegion {
			t.Fatalf("expected SupportedRegion=false for CN, got: %+v", rep.SupportedRegion)
		}
	})
}
