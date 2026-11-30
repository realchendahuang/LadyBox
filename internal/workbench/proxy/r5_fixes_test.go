package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestBackupSourceImportRefreshDeleteDoNotInterruptActiveProxy(t *testing.T) {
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

	// Gate is in Checking mode before backup mutations; backup operations must NOT close it.
	if gate.Status().Mode == cage.GateClosed {
		t.Fatalf("expected non-closed gate at test start, got %v", gate.Status().Mode)
	}
	beforeP, _ := managedproxy.Load(h.profile)
	beforeRev := beforeP.Revision

	// 1. Importing a 2nd backup source must NOT revoke the gate or restart Mihomo.
	backupYAML := `proxies: [{name: backup-1, type: socks5, server: 203.0.113.10, port: 1080}]`
	if err := h.svc.changeProxy("import", ProxyInput{Name: "backup-sub", Content: backupYAML}, nil); err != nil {
		t.Fatalf("import backup source failed: %v", err)
	}
	if startCalls.Load() != 0 {
		t.Fatalf("importing backup source unexpectedly restarted Mihomo (%d calls)", startCalls.Load())
	}
	if gate.Status().Mode == cage.GateClosed {
		t.Fatal("importing backup source closed the active EgressGate")
	}
	afterImport, _ := managedproxy.Load(h.profile)
	if len(afterImport.Sources) != 2 || afterImport.Selected != beforeP.Selected || afterImport.Revision != beforeRev {
		t.Fatalf("backup import altered active selection/revision: sources=%d selected=%q rev=%q", len(afterImport.Sources), afterImport.Selected, afterImport.Revision)
	}

	// 2. Refreshing the unused backup source must NOT revoke the gate or restart Mihomo.
	backupID := afterImport.Sources[1].ID
	afterImport.Sources[1].URL = "https://backup.example/sub"
	if err := afterImport.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: backup-2, type: socks5, server: 203.0.113.11, port: 1080}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: backupID, HostDownload: true}, nil); err != nil {
		t.Fatalf("refresh backup source failed: %v", err)
	}
	if startCalls.Load() != 0 || gate.Status().Mode == cage.GateClosed {
		t.Fatalf("refreshing unused backup source interrupted active proxy: startCalls=%d gate=%v", startCalls.Load(), gate.Status().Mode)
	}
	afterRefresh, _ := managedproxy.Load(h.profile)
	if afterRefresh.Sources[1].Nodes[0].Name != "backup-2" {
		t.Fatalf("backup source refresh was not persisted: %+v", afterRefresh.Sources[1].Nodes)
	}

	// 3. Deleting the unused backup source must NOT revoke the gate or restart Mihomo.
	if err := h.svc.changeProxy("delete", ProxyInput{ID: backupID}, nil); err != nil {
		t.Fatalf("delete backup source failed: %v", err)
	}
	if startCalls.Load() != 0 || gate.Status().Mode == cage.GateClosed {
		t.Fatalf("deleting unused backup source interrupted active proxy: startCalls=%d gate=%v", startCalls.Load(), gate.Status().Mode)
	}
	afterDelete, _ := managedproxy.Load(h.profile)
	if len(afterDelete.Sources) != 1 {
		t.Fatalf("backup source was not deleted: %d", len(afterDelete.Sources))
	}
}

func TestRefreshAllowDropMissingAndFuzzyMigration(t *testing.T) {
	h, gate := interfaceMonitorHarness(t)
	origValidate, origStart, origFetch := validateProxyCore, startProxyCore, fetchProxySource
	t.Cleanup(func() { validateProxyCore, startProxyCore, fetchProxySource = origValidate, origStart, origFetch })
	validateProxyCore = func(_ context.Context, profile string, candidate managedproxy.Store) error {
		_, err := candidate.Runtime(profile)
		return err
	}
	startProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }

	p, _ := managedproxy.Load(h.profile)
	p.Sources[0].URL = "https://sub.example/nodes"
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	cfg, _ := core.LoadConfig(h.configPath)
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "static", Scope: "country", IP: "198.51.100.77", CountryCode: "US"}
	if err := h.svc.SaveExitPolicyConfig(cfg); err != nil {
		t.Fatal(err)
	}
	oldID := p.Selected

	// 1. Dynamic suffix rename with identical server+port+type smoothly migrates Selected + ExitPolicy.
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: "qa 2x [fast]", type: socks5, server: 127.0.0.1, port: 1}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: "source", HostDownload: true}, nil); err != nil {
		t.Fatalf("renamed active node refresh failed: %v", err)
	}
	migrated, _ := managedproxy.Load(h.profile)
	if migrated.Selected == oldID || migrated.Selected != migrated.Sources[0].Nodes[0].ID {
		t.Fatalf("Selected was not migrated to renamed node: got %q, want %q", migrated.Selected, migrated.Sources[0].Nodes[0].ID)
	}
	if pol := migrated.ExitPolicies[migrated.Selected]; pol.IP != "198.51.100.77" {
		t.Fatalf("ExitPolicy did not follow migrated node: %+v", migrated.ExitPolicies)
	}
	if _, stale := migrated.ExitPolicies[oldID]; stale {
		t.Fatalf("stale ExitPolicy key remained after node rename migration: %+v", migrated.ExitPolicies)
	}
	cfgMigrated, _ := core.LoadConfig(h.configPath)
	if cfgMigrated.ExitPolicy.IP != "198.51.100.77" {
		t.Fatalf("active config ExitPolicy lost after node rename migration: %+v", cfgMigrated.ExitPolicy)
	}

	// 2. Complete endpoint removal fails by default, but succeeds cleanly with AllowDropMissing=true.
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: completely-new, type: http, server: 203.0.113.99, port: 8080}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: "source", HostDownload: true}, nil); err == nil || !strings.Contains(err.Error(), "当前出口节点") {
		t.Fatalf("expected missing active exit error without AllowDropMissing, got: %v", err)
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: "source", HostDownload: true, AllowDropMissing: true}, nil); err != nil {
		t.Fatalf("safe-degrade refresh failed: %v", err)
	}
	degraded, _ := managedproxy.Load(h.profile)
	cfgAfter, _ := core.LoadConfig(h.configPath)
	if degraded.Selected != "" || cfgAfter.ProxyRevision != "" || gate.Status().Mode != cage.GateClosed {
		t.Fatalf("safe-degrade refresh did not transition offline cleanly: selected=%q rev=%q gate=%v", degraded.Selected, cfgAfter.ProxyRevision, gate.Status().Mode)
	}
	if degraded.Sources[0].Nodes[0].Name != "completely-new" {
		t.Fatalf("safe-degrade refresh did not save new nodes: %+v", degraded.Sources[0].Nodes)
	}
}

func TestProxyPurityRequiresAppliedAndRunsConcurrentlyWithCancel(t *testing.T) {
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

	// 1. Unapplied config (ProxyRevision mismatch) must set ActiveNode=false and NEVER call exit IP probe.
	cfg, _ := core.LoadConfig(h.configPath)
	cfg.ProxyRevision = "stale-different-revision"
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	var exitCalls atomic.Int32
	probeNodeDelayFunc = func(_ context.Context, _, _, _ string) int { return 120 }
	probeExitIPFunc = func(context.Context, cage.Config) (string, error) {
		exitCalls.Add(1)
		return "198.51.100.5", nil
	}
	probeCFTraceFunc = func(context.Context, cage.Config) (string, string, bool) {
		exitCalls.Add(1)
		return "198.51.100.5", "US", false
	}
	w := h.request("POST", "/api/proxy/purity", h.origin, `{"node_id":"`+nodeID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("purity probe failed: %d %s", w.Code, w.Body.String())
	}
	var unappliedReport PurityReport
	if err := json.Unmarshal(w.Body.Bytes(), &unappliedReport); err != nil {
		t.Fatal(err)
	}
	if unappliedReport.ActiveNode || unappliedReport.ExitIP != "" || exitCalls.Load() != 0 {
		t.Fatalf("unapplied node was treated as active or leaked stale exit IP: report=%+v exitCalls=%d", unappliedReport, exitCalls.Load())
	}

	// 2. Applied config: ActiveNode=true and all 3 latency probes run CONCURRENTLY (barrier proves parallelism).
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	var arrived atomic.Int32
	allThree := make(chan struct{})
	probeNodeDelayFunc = func(ctx context.Context, _, _, _ string) int {
		if arrived.Add(1) == 3 {
			close(allThree)
		}
		select {
		case <-allThree:
			return 110
		case <-ctx.Done():
			return 0
		case <-time.After(2 * time.Second):
			t.Error("latency probes ran serially instead of concurrently")
			return 0
		}
	}
	probeExitIPFunc = func(context.Context, cage.Config) (string, error) { return "198.51.100.5", nil }
	probeCFTraceFunc = func(context.Context, cage.Config) (string, string, bool) { return "198.51.100.5", "US", false }
	probeLocationForIPFunc = func(context.Context, cage.Config, string) (core.Location, error) {
		return core.Location{IP: "198.51.100.5", CountryCode: "US", Country: "United States", ASN: "AS7922 Comcast Cable"}, nil
	}
	w = h.request("POST", "/api/proxy/purity", h.origin, `{"node_id":"`+nodeID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("applied purity probe failed: %d %s", w.Code, w.Body.String())
	}
	var appliedReport PurityReport
	if err := json.Unmarshal(w.Body.Bytes(), &appliedReport); err != nil {
		t.Fatal(err)
	}
	if !appliedReport.ActiveNode || appliedReport.ExitIP != "198.51.100.5" || appliedReport.ExitClass != "residential" || appliedReport.ConsistentExit == nil || !*appliedReport.ConsistentExit {
		t.Fatalf("applied purity report missing active fields: %+v", appliedReport)
	}

	// 3. Client cancellation interrupts in-flight probes promptly.
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{}, 3)
	probeNodeDelayFunc = func(probeCtx context.Context, _, _, _ string) int {
		started <- struct{}{}
		<-probeCtx.Done()
		return 0
	}
	probeExitIPFunc = func(probeCtx context.Context, _ cage.Config) (string, error) {
		<-probeCtx.Done()
		return "", probeCtx.Err()
	}
	probeCFTraceFunc = func(probeCtx context.Context, _ cage.Config) (string, string, bool) {
		<-probeCtx.Done()
		return "", "", false
	}
	req := httptest.NewRequest("POST", h.origin+"/api/proxy/purity", strings.NewReader(`{"node_id":"`+nodeID+`"}`)).WithContext(ctx)
	req.Header.Set("Origin", h.origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		h.router.ServeHTTP(rec, req)
		close(done)
	}()
	for range 3 {
		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("purity probes did not launch concurrently")
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("purity handler did not abort promptly on ctx cancel")
	}
	if rec.Code != http.StatusRequestTimeout {
		t.Fatalf("expected 408 on canceled purity probe, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestProxyLogsAppendsLast50RedactedCoreAndValidationEvents(t *testing.T) {
	h := newProxyHarness(t)
	store := diagnostics.New(h.profile)
	for i := 1; i <= 60; i++ {
		src := "proxy"
		if i%2 == 0 {
			src = "proxy-validation"
		}
		if err := store.Record("warn", src, fmt.Sprintf("event-%02d password=secret-val-%d", i, i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Record("info", "safety", "unrelated-safety-event"); err != nil {
		t.Fatal(err)
	}

	w := h.request("GET", "/api/proxy/logs", h.origin, "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/proxy/logs failed: %d %s", w.Code, w.Body.String())
	}
	var resp LogsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(resp.Lines, "\n")
	if strings.Contains(joined, "unrelated-safety-event") {
		t.Fatal("proxy logs included non-proxy diagnostic source")
	}
	if strings.Contains(joined, "secret-val-") {
		t.Fatalf("proxy logs leaked secret value: %s", joined)
	}
	if strings.Contains(joined, "event-10 ") {
		t.Fatalf("proxy logs returned more than 50 recent events (event-10 present)")
	}
	if !strings.Contains(joined, "[proxy/warn] event-11") || !strings.Contains(joined, "[proxy-validation/warn] event-60") {
		t.Fatalf("proxy logs missing expected recent tail events: %s", joined)
	}
	// Verify chronological order (event-11 before event-60).
	if strings.Index(joined, "event-11") >= strings.Index(joined, "event-60") {
		t.Fatalf("proxy diagnostic logs are not in chronological order: %s", joined)
	}
}

func TestProxyConnectionsTotalAndDelayErrorClassification(t *testing.T) {
	h := newProxyHarness(t)
	p, _ := managedproxy.Load(h.profile)
	nodeID := p.Selected

	// 1. Without a running unix socket, /api/proxy/delay reports core_not_running.
	w := h.request("POST", "/api/proxy/delay", h.origin, `{"node_id":"`+nodeID+`"}`, true)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"core_not_running"`) {
		t.Fatalf("expected core_not_running without socket, got %d %s", w.Code, w.Body.String())
	}

	// Start a mock Mihomo unix control socket.
	sockPath, err := managedproxy.PrepareSocket(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(sockPath)) })
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}
	var delayStatus atomic.Int32
	delayStatus.Store(http.StatusNotFound)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/connections":
			conns := make([]map[string]any, 125)
			for i := range conns {
				conns[i] = map[string]any{
					"id":       fmt.Sprintf("c-%d", i),
					"upload":   10,
					"download": 20,
					"metadata": map[string]any{"network": "tcp", "host": "claude.ai", "destinationPort": "443"},
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"uploadTotal":   1250,
				"downloadTotal": 2500,
				"connections":   conns,
			})
		case strings.HasPrefix(r.URL.Path, "/proxies/") && strings.HasSuffix(r.URL.Path, "/delay"):
			st := int(delayStatus.Load())
			if st == http.StatusOK {
				_ = json.NewEncoder(w).Encode(map[string]any{"delay": 88})
				return
			}
			w.WriteHeader(st)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })

	// 2. /api/proxy/connections truncates list to 100 while reporting Total=125.
	w = h.request("GET", "/api/proxy/connections", h.origin, "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/proxy/connections failed: %d %s", w.Code, w.Body.String())
	}
	var connResp ConnectionsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &connResp); err != nil {
		t.Fatal(err)
	}
	if len(connResp.Connections) != 100 || connResp.Total != 125 {
		t.Fatalf("expected 100 returned connections and total=125, got len=%d total=%d", len(connResp.Connections), connResp.Total)
	}

	// 3. Mihomo 404 -> node_not_loaded (without "测速失败").
	w = h.request("POST", "/api/proxy/delay", h.origin, `{"node_id":"`+nodeID+`"}`, true)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"node_not_loaded"`) || strings.Contains(w.Body.String(), "测速失败") {
		t.Fatalf("expected node_not_loaded on 404, got %d %s", w.Code, w.Body.String())
	}

	// 4. Mihomo 504 -> delay_failed.
	delayStatus.Store(http.StatusGatewayTimeout)
	w = h.request("POST", "/api/proxy/delay", h.origin, `{"node_id":"`+nodeID+`"}`, true)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"delay_failed"`) {
		t.Fatalf("expected delay_failed on 504, got %d %s", w.Code, w.Body.String())
	}
}

type orderRecordingEnv struct {
	*fakeEnv
	mu     *sync.Mutex
	events *[]string
}

func (e *orderRecordingEnv) StopEnvironment() error {
	e.mu.Lock()
	*e.events = append(*e.events, "stop")
	e.mu.Unlock()
	return e.fakeEnv.StopEnvironment()
}

func (e *orderRecordingEnv) StartEnvironment(syncTZ bool) error {
	e.mu.Lock()
	*e.events = append(*e.events, "start")
	e.mu.Unlock()
	return e.fakeEnv.StartEnvironment(syncTZ)
}

func TestSelectExitNodeWithBeforeCheckAutoTimezoneAndRollback(t *testing.T) {
	setupTwoNodes := func(t *testing.T) (*proxyHarness, string, string) {
		t.Helper()
		h, _ := interfaceMonitorHarness(t)
		p, _ := managedproxy.Load(h.profile)
		if err := p.Import("second", "", []byte(`proxies: [{name: jp-node, type: socks5, server: 198.51.100.2, port: 1080}]`), "second", 0, ""); err != nil {
			t.Fatal(err)
		}
		if err := p.Save(h.profile); err != nil {
			t.Fatal(err)
		}
		return h, p.Selected, p.Sources[1].Nodes[0].ID
	}

	t.Run("AutoTimezone restart runs beforeCheck before StopEnvironment/StartEnvironment", func(t *testing.T) {
		h, _, targetID := setupTwoNodes(t)
		h.prefs.SetPreferences(core.Preferences{AutoTimezone: true, Keyboard: "mac"})

		origValidate, origStart, origProbe := validateProxyCore, startProxyCore, probeLocationFunc
		t.Cleanup(func() { validateProxyCore, startProxyCore, probeLocationFunc = origValidate, origStart, origProbe })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		startProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		probeLocationFunc = func(context.Context, cage.Config) (core.Location, error) {
			return core.Location{IP: "198.51.100.2", CountryCode: "JP", Timezone: "Asia/Tokyo"}, nil
		}

		var mu sync.Mutex
		var events []string
		h.svc.deps.Env = &orderRecordingEnv{fakeEnv: h.env, mu: &mu, events: &events}

		err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			mu.Lock()
			events = append(events, "beforeCheck")
			mu.Unlock()
			return nil
		})
		if err != nil {
			t.Fatalf("SelectExitNodeWithBeforeCheck failed: %v", err)
		}
		if !reflect.DeepEqual(events, []string{"beforeCheck", "stop", "start"}) {
			t.Fatalf("expected beforeCheck before VM stop/start, got order: %v", events)
		}
		cfgAfter, _ := core.LoadConfig(h.configPath)
		if cfgAfter.Timezone != "Asia/Tokyo" {
			t.Fatalf("expected updated timezone Asia/Tokyo, got %q", cfgAfter.Timezone)
		}
	})

	t.Run("AutoTimezone beforeCheck failure aborts restart and rolls back proxy", func(t *testing.T) {
		h, prevID, targetID := setupTwoNodes(t)
		h.prefs.SetPreferences(core.Preferences{AutoTimezone: true, Keyboard: "mac"})
		cfgBefore, _ := core.LoadConfig(h.configPath)

		origValidate, origStart, origProbe := validateProxyCore, startProxyCore, probeLocationFunc
		t.Cleanup(func() { validateProxyCore, startProxyCore, probeLocationFunc = origValidate, origStart, origProbe })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		var startedSelected []string
		startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
			startedSelected = append(startedSelected, s.Selected)
			return nil
		}
		probeLocationFunc = func(context.Context, cage.Config) (core.Location, error) {
			return core.Location{IP: "198.51.100.2", CountryCode: "JP", Timezone: "Asia/Tokyo"}, nil
		}

		err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			return errors.New("ws-ide account switch failed")
		})
		if err == nil || !strings.Contains(err.Error(), "ws-ide account switch failed") {
			t.Fatalf("expected beforeCheck error, got: %v", err)
		}
		if h.env.stopCalls != 0 || h.env.startCalls != 0 {
			t.Fatalf("VM must not restart after beforeCheck failure: stop=%d start=%d", h.env.stopCalls, h.env.startCalls)
		}
		if h.safety.runCheckCalls != 0 {
			t.Fatalf("RunSafetyCheck must not run after beforeCheck failure: %d", h.safety.runCheckCalls)
		}
		pAfter, _ := managedproxy.Load(h.profile)
		cfgAfter, _ := core.LoadConfig(h.configPath)
		if pAfter.Selected != prevID || cfgAfter.ProxyRevision != cfgBefore.ProxyRevision || cfgAfter.Timezone != cfgBefore.Timezone {
			t.Fatalf("failed beforeCheck did not roll back proxy/config: selected=%q want=%q tz=%q wantTz=%q", pAfter.Selected, prevID, cfgAfter.Timezone, cfgBefore.Timezone)
		}
		if !reflect.DeepEqual(startedSelected, []string{targetID, prevID}) {
			t.Fatalf("expected Mihomo core rollback to previous node, got start sequence: %v", startedSelected)
		}
	})

	t.Run("non-AutoTimezone beforeCheck failure rolls back proxy and skips RunSafetyCheck", func(t *testing.T) {
		h, prevID, targetID := setupTwoNodes(t)
		cfgBefore, _ := core.LoadConfig(h.configPath)

		origValidate, origStart := validateProxyCore, startProxyCore
		t.Cleanup(func() { validateProxyCore, startProxyCore = origValidate, origStart })
		validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
		var startedSelected []string
		startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
			startedSelected = append(startedSelected, s.Selected)
			return nil
		}

		err := h.svc.SelectExitNodeWithBeforeCheck(context.Background(), targetID, func(context.Context) error {
			return errors.New("ide switch error")
		})
		if err == nil || !strings.Contains(err.Error(), "ide switch error") {
			t.Fatalf("expected beforeCheck error, got: %v", err)
		}
		if h.safety.runCheckCalls != 0 {
			t.Fatalf("RunSafetyCheck must not reopen gate after beforeCheck failure")
		}
		pAfter, _ := managedproxy.Load(h.profile)
		cfgAfter, _ := core.LoadConfig(h.configPath)
		if pAfter.Selected != prevID || cfgAfter.ProxyRevision != cfgBefore.ProxyRevision {
			t.Fatalf("proxy/config not rolled back: selected=%q want=%q", pAfter.Selected, prevID)
		}
		if !reflect.DeepEqual(startedSelected, []string{targetID, prevID}) {
			t.Fatalf("expected rollback start of previous node, got %v", startedSelected)
		}
	})
}
