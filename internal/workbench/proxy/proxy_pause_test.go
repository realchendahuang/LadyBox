package proxy

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

// Keep the real request, job, source persistence and gate-control paths. Only
// external subscription traffic and the installed proxy process are replaced.
func pendingProxyApply(t *testing.T) (*proxyHarness, *cage.EgressGate, <-chan struct{}, func()) {
	t.Helper()
	h, gate := interfaceMonitorHarness(t)
	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	p.Sources[0].URL = "https://subscription.example/nodes"
	p.Sources[0].Interval = 1
	p.Sources[0].Updated = time.Now().Add(-2 * time.Hour)
	p.Sources[0].Attempted = p.Sources[0].Updated
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	validate, start, fetch := validateProxyCore, startProxyCore, fetchProxySource
	t.Cleanup(func() { validateProxyCore, startProxyCore, fetchProxySource = validate, start, fetch })
	validateProxyCore = func(_ context.Context, profile string, candidate managedproxy.Store) error {
		_, err := candidate.Runtime(profile)
		return err
	}
	fetchProxySource = func(_ context.Context, _ *http.Client, _ string) ([]byte, string, error) {
		return []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1, password: updated-test-value}]`), "", nil
	}
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	startProxyCore = func(ctx context.Context, _ string, _ managedproxy.Store) error {
		close(started)
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	t.Cleanup(func() {
		finish()
		h.jobs.wait()
	})
	return h, gate, started, finish
}

func awaitProxyStart(t *testing.T, started <-chan struct{}) {
	t.Helper()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("proxy application did not reach core startup")
	}
}

func pauseProxyNetwork(t *testing.T, h *proxyHarness) {
	t.Helper()
	if err := h.safety.PauseNetworkNow("网络已被手动暂停"); err != nil {
		t.Fatalf("pause rejected: %v", err)
	}
}

func assertProxyStayedPaused(t *testing.T, h *proxyHarness, gate *cage.EgressGate) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		job := h.jobs.Snapshot()
		if !job.Running {
			if job.Error != "" {
				t.Fatalf("proxy update did not complete: %+v", job)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("proxy update timed out")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !h.safety.NetworkPaused() || gate.Status().Mode != cage.GateClosed {
		t.Fatal("proxy update revoked manual pause")
	}
	p, err := managedproxy.Load(h.profile)
	if err != nil || p.Revision == "test-revision" {
		t.Fatal("proxy update did not persist a new revision", err)
	}
	cfg, err := cage.Load(h.configPath)
	if err != nil || gate.Status().Configuration != cfg.Fingerprint() {
		t.Fatal("paused gate was not synchronized to the applied proxy", err)
	}
}

func readPersistedIntentPaused(t *testing.T, profile string) bool {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(profile, "network-intent.json"))
	if err != nil {
		t.Fatal(err)
	}
	var intent struct {
		Paused bool `json:"paused"`
	}
	if err := json.Unmarshal(data, &intent); err != nil {
		t.Fatal(err)
	}
	return intent.Paused
}

func TestAutomaticSubscriptionUpdatePreservesManualPause(t *testing.T) {
	for _, pauseBefore := range []bool{true, false} {
		name := "paused before automatic refresh"
		if !pauseBefore {
			name = "paused while automatic refresh applies"
		}
		t.Run(name, func(t *testing.T) {
			h, gate, started, finish := pendingProxyApply(t)
			if pauseBefore {
				pauseProxyNetwork(t, h)
			}
			h.rt.OpLocker().Lock()
			h.svc.RefreshProxySubscriptions(context.Background())
			h.rt.OpLocker().Unlock()
			awaitProxyStart(t, started)
			if !pauseBefore {
				pauseProxyNetwork(t, h)
			}
			finish()
			assertProxyStayedPaused(t, h, gate)
			p, _ := managedproxy.Load(h.profile)
			if p.Sources[0].Nodes[0].Config["password"] != "updated-test-value" {
				t.Fatal("automatic refresh did not consume the new subscription")
			}
			h.safety.mu.Lock()
			resumedCount := len(h.safety.resumedVersions)
			h.safety.mu.Unlock()
			if resumedCount != 0 {
				t.Fatal("automatic refresh attempted to resume network intent")
			}
		})
	}
}

func TestManualProxySelectionHonorsLaterPause(t *testing.T) {
	h, gate, started, finish := pendingProxyApply(t)
	pauseProxyNetwork(t, h)
	p, _ := managedproxy.Load(h.profile)
	if w := h.request("POST", "/api/proxy/select", h.origin, `{"node_id":"`+p.Selected+`"}`, true); w.Code != http.StatusOK {
		t.Fatalf("selection rejected: %d %s", w.Code, w.Body.String())
	}
	awaitProxyStart(t, started)
	pauseProxyNetwork(t, h)
	finish()
	assertProxyStayedPaused(t, h, gate)
	if err := h.safety.SaveNetworkIntent(true); err != nil {
		t.Fatal(err)
	}
	if !readPersistedIntentPaused(t, h.profile) {
		t.Fatal("later manual pause did not leave paused intent")
	}
}

func TestManualProxySelectionMayResumeExistingPause(t *testing.T) {
	h, _, started, finish := pendingProxyApply(t)
	pauseProxyNetwork(t, h)
	h.rt.vmRunning.Store(false)
	// No VM is running in this case, so selecting a node may prepare networking
	// without trying to start a real guest as part of this unit test.
	path := filepath.Join(h.profile, "state", "lima", cage.InstanceName(h.profile, h.envDir), "cage-running.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	p, _ := managedproxy.Load(h.profile)
	if w := h.request("POST", "/api/proxy/select", h.origin, `{"node_id":"`+p.Selected+`"}`, true); w.Code != http.StatusOK {
		t.Fatalf("selection rejected: %d %s", w.Code, w.Body.String())
	}
	awaitProxyStart(t, started)
	finish()
	deadline := time.Now().Add(3 * time.Second)
	for {
		job := h.jobs.Snapshot()
		if !job.Running {
			if job.Error != "" || h.safety.NetworkPaused() {
				t.Fatalf("explicit selection failed to resume the existing pause: %+v", job)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("selection job did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if readPersistedIntentPaused(t, h.profile) {
		t.Fatal("explicit node resume was not persisted as unpaused")
	}
}
