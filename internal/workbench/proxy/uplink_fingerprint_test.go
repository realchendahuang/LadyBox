package proxy

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

func TestMonitorProxyInterfaceDetectsSameInterfaceIPAndGatewayChange(t *testing.T) {
	h, gate := interfaceMonitorHarness(t)
	prevUplink := physicalProxyUplink
	prevClose := closeAllProxyConnections
	t.Cleanup(func() {
		physicalProxyUplink = prevUplink
		closeAllProxyConnections = prevClose
	})

	var closedConns atomic.Int32
	closeAllProxyConnections = func(context.Context, string) error {
		closedConns.Add(1)
		return nil
	}

	// First tick seeds home Wi-Fi baseline on en0 without triggering rebind.
	current := managedproxy.UplinkSnapshot{Name: "en0", IPv4: "192.168.1.24", Gateway: "192.168.1.1"}
	physicalProxyUplink = func(context.Context) (managedproxy.UplinkSnapshot, error) {
		return current, nil
	}
	h.svc.MonitorProxyInterface()
	if gate.Status().Mode == cage.GateClosed {
		t.Fatal("initial baseline tick unexpectedly closed gate")
	}
	if closedConns.Load() != 0 {
		t.Fatalf("initial baseline tick unexpectedly closed proxy conns: %d", closedConns.Load())
	}

	// Switch Wi-Fi -> hotspot on the EXACT SAME BSD interface en0 (IPv4 & Gateway change).
	current = managedproxy.UplinkSnapshot{Name: "en0", IPv4: "172.20.10.3", Gateway: "172.20.10.1"}
	h.rt.OpLocker().Lock()
	h.svc.MonitorProxyInterface()
	snap := h.jobs.Snapshot()
	queued := snap.Kind == "proxy-network" && snap.Running
	gateClosed := gate.Status().Mode == cage.GateClosed
	gateReason := gate.Status().Reason
	flushed := closedConns.Load()

	finished := make(chan struct{})
	if _, err := h.jobs.SubmitJob("stop", func() error { close(finished); return nil }); err != nil {
		h.rt.OpLocker().Unlock()
		t.Fatal(err)
	}
	h.rt.OpLocker().Unlock()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("stop did not cancel queued proxy-network recovery")
	}
	h.jobs.wait()

	if !queued || !gateClosed || flushed < 1 {
		t.Fatalf("same-en0 uplink change did not revoke+flush+rebind: queued=%v closed=%v flushed=%d reason=%q", queued, gateClosed, flushed, gateReason)
	}
	if !strings.Contains(gateReason, "IP/网关") {
		t.Fatalf("unexpected gate close reason for same-interface uplink change: %q", gateReason)
	}
}

func TestPurityProbesNeutralCloudflareTraceByDefault(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := newProxyHarness(t)

	p, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Import("sub", "", []byte("proxies:\n  - {name: us-res, type: socks5, server: 127.0.0.1, port: 1081}\n"), "sub", 0, ""); err != nil {
		t.Fatal(err)
	}
	nodeID := p.Sources[0].Nodes[0].ID
	p.Selected = nodeID
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}

	origDelay := probeNodeDelayFunc
	t.Cleanup(func() { probeNodeDelayFunc = origDelay })
	var mu sync.Mutex
	var probedURLs []string
	probeNodeDelayFunc = func(_ context.Context, _, _, targetURL string) int {
		mu.Lock()
		probedURLs = append(probedURLs, targetURL)
		mu.Unlock()
		return 120
	}

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/proxy/purity", strings.NewReader(`{"node_id":"`+nodeID+`"}`))
	c.Request.Header.Set("Content-Type", "application/json")
	h.svc.proxyPurity(c)
	if w.Code != http.StatusOK {
		t.Fatalf("proxyPurity status=%d body=%s", w.Code, w.Body.String())
	}
	sawNeutralCF := false
	for _, u := range probedURLs {
		if strings.Contains(u, "claude.ai/cdn-cgi/trace") {
			t.Fatalf("proxyPurity still probed claude.ai/cdn-cgi/trace: %v", probedURLs)
		}
		if u == "https://www.cloudflare.com/cdn-cgi/trace" {
			sawNeutralCF = true
		}
	}
	if !sawNeutralCF {
		t.Fatalf("expected neutral https://www.cloudflare.com/cdn-cgi/trace probe, got %v", probedURLs)
	}
}
