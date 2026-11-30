package proxy

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestEnsureProxyActiveAndActivateProxyAvoidStaleSnapshotTOCTOU(t *testing.T) {
	h, _ := interfaceMonitorHarness(t)
	origValidate, origStart, origStop, origRunning, origIface := validateProxyCore, startProxyCore, stopProxyCore, proxyCoreRunning, physicalProxyInterface
	t.Cleanup(func() {
		validateProxyCore, startProxyCore, stopProxyCore, proxyCoreRunning, physicalProxyInterface = origValidate, origStart, origStop, origRunning, origIface
	})
	validateProxyCore = func(context.Context, string, managedproxy.Store) error { return nil }
	stopProxyCore = func(string) error { return nil }
	physicalProxyInterface = func(context.Context) (string, error) { return "en0", nil }

	// Seed two nodes in sources.json and apply node1.
	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Import("extra", "", []byte("proxies:\n  - {name: node-two, type: socks5, server: 198.51.100.22, port: 1080}\n"), "extra", 0, ""); err != nil {
		t.Fatal(err)
	}
	node1 := p.Selected
	node2 := p.Sources[len(p.Sources)-1].Nodes[0].ID
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	staleCfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	staleStore := p

	// 1. ActivateProxy called with stale (node1) snapshots AFTER a concurrent update
	// switched sources.json + config.json to node2 and JP ExitPolicy must NOT clobber node2/JP.
	updatedStore := p
	updatedStore.Selected = node2
	updatedStore.Revision = managedproxy.Token()
	if err := updatedStore.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	updatedCfg := staleCfg
	updatedCfg.ProxyURL = updatedStore.Endpoint()
	updatedCfg.ProxyRevision = updatedStore.Revision
	updatedCfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "JP"}.Normalized()
	if err := core.WritePrivate(h.configPath, updatedCfg); err != nil {
		t.Fatal(err)
	}

	var startedNode string
	startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
		startedNode = s.Selected
		return nil
	}
	if err := h.svc.ActivateProxy(staleStore, staleCfg); err != nil {
		t.Fatalf("ActivateProxy failed: %v", err)
	}
	if startedNode != node2 {
		t.Fatalf("ActivateProxy started stale node %q instead of latest %q", startedNode, node2)
	}
	afterCfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if afterCfg.ExitPolicy.CountryCode != "JP" {
		t.Fatalf("ActivateProxy overwrote concurrent config.json ExitPolicy with stale snapshot: got %+v", afterCfg.ExitPolicy)
	}
	afterStore, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if afterStore.Selected != node2 || afterStore.Revision != afterCfg.ProxyRevision {
		t.Fatalf("ActivateProxy overwrote concurrent store selection: selected=%q rev=%q cfgRev=%q", afterStore.Selected, afterStore.Revision, afterCfg.ProxyRevision)
	}

	// 2. EnsureProxyActive holds mutateMu across !running check and applyProxyLocked so a
	// concurrent SelectExitNode cannot interleave between checking !running and applying.
	inRunningCheck := make(chan struct{})
	releaseRunningCheck := make(chan struct{})
	proxyCoreRunning = func(_ context.Context, _ string, _ managedproxy.Store) bool {
		select {
		case <-inRunningCheck:
		default:
			close(inRunningCheck)
		}
		<-releaseRunningCheck
		return false
	}
	startProxyCore = func(_ context.Context, _ string, s managedproxy.Store) error {
		startedNode = s.Selected
		return nil
	}
	// Ensure BoundInterface does not match "en0" or proxyCoreRunning returns false.
	_ = managedproxy.Write(filepath.Join(managedproxy.Dir(h.profile), "config.yaml"), []byte("interface-name: en0\n"))

	var ensureErr error
	var ensureCfg cage.Config
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ensureCfg, ensureErr = h.svc.EnsureProxyActive(context.Background(), afterCfg)
	}()

	<-inRunningCheck
	// Launch concurrent SelectExitNode back to node1 while EnsureProxyActive is in progress.
	selectDone := make(chan error, 1)
	go func() {
		selectDone <- h.svc.SelectExitNode(context.Background(), node1)
	}()

	// Verify SelectExitNode blocks on mutateMu while EnsureProxyActive holds the lock.
	select {
	case err := <-selectDone:
		t.Fatalf("SelectExitNode completed before EnsureProxyActive released mutateMu: err=%v", err)
	case <-time.After(40 * time.Millisecond):
	}

	close(releaseRunningCheck)
	wg.Wait()
	if ensureErr != nil {
		t.Fatalf("EnsureProxyActive failed: %v", ensureErr)
	}
	if ensureCfg.ProxyRevision == "" {
		t.Fatalf("EnsureProxyActive returned empty revision: %+v", ensureCfg)
	}
	if err := <-selectDone; err != nil {
		t.Fatalf("SelectExitNode after EnsureProxyActive failed: %v", err)
	}
	finalStore, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if finalStore.Selected != node1 {
		t.Fatalf("concurrent SelectExitNode update was lost! selected=%q want=%q", finalStore.Selected, node1)
	}
}
