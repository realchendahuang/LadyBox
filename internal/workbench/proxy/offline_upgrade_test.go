package proxy

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestApplyProxyFromOfflineRunningVMCallsStartEnvironmentWithTimezoneSync(t *testing.T) {
	h := newProxyHarness(t)
	_ = os.RemoveAll(filepath.Join(h.profile, "proxy"))
	if err := core.WritePrivate(h.configPath, cage.DefaultConfig()); err != nil {
		t.Fatal(err)
	}
	h.rt.vmRunning.Store(true)

	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Import("first", "", []byte(`proxies: [{name: jp-node, type: socks5, server: 127.0.0.1, port: 1}]`), "src1", 0, ""); err != nil {
		t.Fatal(err)
	}
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}

	origValidate, origStart := validateProxyCore, startProxyCore
	t.Cleanup(func() { validateProxyCore, startProxyCore = origValidate, origStart })
	validateProxyCore = func(_ context.Context, profile string, candidate managedproxy.Store) error {
		_, err := candidate.Runtime(profile)
		return err
	}
	startProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }

	stoppedEnv := &toggleStopFakeEnv{fakeEnv: h.env, onStop: func() { h.rt.vmRunning.Store(false) }}
	h.svc.deps.Env = stoppedEnv

	w := h.request("POST", "/api/proxy/select", h.origin, `{"node_id":"`+p.Sources[0].Nodes[0].ID+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("select first proxy failed: %d %s", w.Code, w.Body.String())
	}
	h.jobs.wait()
	job := h.jobs.Snapshot()
	if job.Error != "" {
		t.Fatalf("first proxy apply failed: %+v", job)
	}
	if h.env.stopCalls != 1 || h.env.startCalls != 1 || !h.env.lastStartSyncTZ {
		t.Fatalf("expected restart with syncTimezone=true: stop=%d start=%d syncTZ=%v", h.env.stopCalls, h.env.startCalls, h.env.lastStartSyncTZ)
	}
	updatedCfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := updatedCfg.RequireManagedProxy(h.profile); err != nil {
		t.Fatalf("applied proxy did not satisfy RequireManagedProxy: %v", err)
	}
}

type toggleStopFakeEnv struct {
	*fakeEnv
	onStop func()
}

func (e *toggleStopFakeEnv) StopEnvironment() error {
	if e.onStop != nil {
		e.onStop()
	}
	return e.fakeEnv.StopEnvironment()
}

func TestCheckProxyHealthSilentInIntentionalOfflineMode(t *testing.T) {
	h := newProxyHarness(t)
	_ = os.RemoveAll(filepath.Join(h.profile, "proxy"))
	if err := core.WritePrivate(h.configPath, cage.DefaultConfig()); err != nil {
		t.Fatal(err)
	}
	h.rt.vmRunning.Store(true)

	if err := h.svc.CheckProxyHealth(context.Background()); err != nil {
		t.Fatalf("CheckProxyHealth offline returned error: %v", err)
	}
	h.safety.mu.Lock()
	monErr := h.safety.monitorErr
	netErr := h.safety.networkErr
	h.safety.mu.Unlock()
	if monErr != "" || netErr != "" {
		t.Fatalf("CheckProxyHealth polluted offline state: monitorErr=%q networkErr=%q", monErr, netErr)
	}

	// Once a proxy revision was previously applied, missing proxy core must still close gate and set monitor error.
	cfg := cage.DefaultConfig()
	cfg.ProxyRevision = "stale-applied-rev"
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.CheckProxyHealth(context.Background()); err != nil {
		t.Fatalf("CheckProxyHealth with crashed proxy returned unexpected error: %v", err)
	}
	h.safety.mu.Lock()
	monErr = h.safety.monitorErr
	h.safety.mu.Unlock()
	if monErr == "" {
		t.Fatal("expected monitor error when applied proxy is not running")
	}
}

func TestDeleteLastProxySourceClearsRevisionAndStopsCrashLoop(t *testing.T) {
	h := newProxyHarness(t)
	_ = os.RemoveAll(filepath.Join(h.profile, "proxy"))
	h.rt.vmRunning.Store(true)
	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Import("only", "", []byte(`proxies: [{name: jp-1, type: socks5, server: 127.0.0.1, port: 1080}]`), "src-only", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "applied-rev"
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	w := h.request("POST", "/api/proxy/delete", h.origin, `{"id":"src-only"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("delete last source failed: %d %s", w.Code, w.Body.String())
	}
	h.jobs.wait()
	if job := h.jobs.Snapshot(); job.Error != "" {
		t.Fatalf("delete last source job failed: %+v", job)
	}

	updatedCfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if updatedCfg.ProxyRevision != "" {
		t.Fatalf("expected ProxyRevision cleared after deleting last source, got %q", updatedCfg.ProxyRevision)
	}
	// CheckProxyHealth must now treat environment as intentional offline with zero monitor errors.
	if err := h.svc.CheckProxyHealth(context.Background()); err != nil {
		t.Fatalf("CheckProxyHealth returned error: %v", err)
	}
	h.safety.mu.Lock()
	monErr := h.safety.monitorErr
	h.safety.mu.Unlock()
	if monErr != "" {
		t.Fatalf("CheckProxyHealth raised false crash alert after deleting last source: %q", monErr)
	}
}

func TestManualStopCorePausesNetworkAndPreventsFalseCrashAlert(t *testing.T) {
	h := newProxyHarness(t)
	h.rt.vmRunning.Store(true)
	p, _ := managedproxy.Load(h.profile)
	_ = p.Import("s1", "", []byte(`proxies: [{name: n1, type: socks5, server: 127.0.0.1, port: 1080}]`), "s1", 0, "")
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "rev-stop"
	_ = p.Save(h.profile)
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	_ = core.WritePrivate(h.configPath, cfg)

	w := h.request("POST", "/api/proxy/stop", h.origin, `{}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/proxy/stop failed: %d %s", w.Code, w.Body.String())
	}
	h.jobs.wait()
	if job := h.jobs.Snapshot(); job.Error != "" {
		t.Fatalf("stop core job failed: %+v", job)
	}
	if !h.safety.NetworkPaused() {
		t.Fatal("manual stop core did not pause network intent")
	}
	if err := h.svc.CheckProxyHealth(context.Background()); err != nil {
		t.Fatalf("CheckProxyHealth after manual stop returned error: %v", err)
	}
	h.safety.mu.Lock()
	monErr := h.safety.monitorErr
	h.safety.mu.Unlock()
	if monErr != "" {
		t.Fatalf("CheckProxyHealth raised false crash alert after manual stop: %q", monErr)
	}
}

func TestProxyLogsOmitsTrailingSeparatorWhenSourceErrorEmpty(t *testing.T) {
	h := newProxyHarness(t)
	p, _ := managedproxy.Load(h.profile)
	_ = p.Import("clean-sub", "", []byte(`proxies: [{name: n1, type: socks5, server: 127.0.0.1, port: 1080}]`), "s1", 0, "")
	_ = p.Save(h.profile)

	w := h.request("GET", "/api/proxy/logs", h.origin, "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/proxy/logs failed: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "clean-sub · \"") {
		t.Fatalf("proxy logs emitted trailing dangling separator: %s", w.Body.String())
	}
}

func TestRebindProxyInterfaceSkipsDuplicateSafetyCheck(t *testing.T) {
	h, _ := interfaceMonitorHarness(t)
	origValidate, origStart := validateProxyCore, startProxyCore
	t.Cleanup(func() { validateProxyCore, startProxyCore = origValidate, origStart })
	validateProxyCore = func(_ context.Context, profile string, candidate managedproxy.Store) error {
		_, err := candidate.Runtime(profile)
		return err
	}
	startProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }

	h.safety.mu.Lock()
	beforeChecks := h.safety.runCheckCalls
	h.safety.mu.Unlock()

	h.svc.RebindProxyInterface()

	h.safety.mu.Lock()
	afterChecks := h.safety.runCheckCalls
	h.safety.mu.Unlock()
	if afterChecks != beforeChecks {
		t.Fatalf("RebindProxyInterface invoked RunSafetyCheck (%d -> %d); RecoverNetwork runs the single check", beforeChecks, afterChecks)
	}
}
