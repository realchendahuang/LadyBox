package cage

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
)

type syntheticClock struct {
	mu   sync.Mutex
	wall time.Time
	mono time.Duration
}

func newSyntheticClock() *syntheticClock {
	return &syntheticClock{
		wall: time.Date(2026, 11, 18, 12, 0, 0, 0, time.UTC),
		mono: time.Second,
	}
}

func (c *syntheticClock) sample() (time.Time, time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.wall, c.mono
}

func (c *syntheticClock) advanceAwake(d time.Duration) {
	c.mu.Lock()
	c.wall = c.wall.Add(d)
	c.mono += d
	c.mu.Unlock()
}

func (c *syntheticClock) advanceSleep(wallDelta, monoDelta time.Duration) {
	c.mu.Lock()
	c.wall = c.wall.Add(wallDelta)
	c.mono += monoDelta
	c.mu.Unlock()
}

func TestGateRevokesSynchronouslyOnHostSleepWithinLease(t *testing.T) {
	var upstreamBytes atomic.Int64
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, reader, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = reader.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = reader.Flush()
		buf := make([]byte, 64)
		for {
			n, readErr := reader.Read(buf)
			if n > 0 {
				upstreamBytes.Add(int64(n))
				_, _ = conn.Write(buf[:n])
			}
			if readErr != nil {
				return
			}
		}
	}))
	defer proxy.Close()

	cfg := DefaultConfig()
	cfg.ProxyURL = proxy.URL
	g, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close("test complete")

	clk := newSyntheticClock()
	g.clock = clk.sample

	if err := g.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	s := g.Status()
	report := fixtureSafetyReport(g)
	report.CreatedAt = s.CheckStartedAt
	for i := range report.Checks {
		report.Checks[i].CheckedAt = report.CreatedAt
	}
	if err := g.Grant(report); err != nil {
		t.Fatal(err)
	}

	conn, err := g.DialContext(context.Background(), "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	var pong [4]byte
	if _, err := io.ReadFull(conn, pong[:]); err != nil || string(pong[:]) != "ping" {
		t.Fatalf("tunnel pre-sleep failed: %q %v", pong, err)
	}
	beforeBytes := upstreamBytes.Load()

	// Normal 20s awake advance keeps tunnel alive.
	clk.advanceAwake(20 * time.Second)
	if !g.Allows("tcp", netip.MustParseAddrPort("8.8.8.8:443")) {
		t.Fatal("awake progress inside lease unexpectedly closed gate")
	}

	// Simulate a 15-second laptop sleep (total wall elapsed = 35s < 90s GateLease,
	// monotonic clock paused during sleep). Must synchronously revoke before sending a byte!
	clk.advanceSleep(15*time.Second, 10*time.Millisecond)
	if n, err := conn.Write([]byte("secret-after-sleep")); !errors.Is(err, ErrGateClosed) || n != 0 {
		t.Fatalf("write after sleep = (%d, %v), want (0, ErrGateClosed)", n, err)
	}
	if upstreamBytes.Load() != beforeBytes {
		t.Fatalf("bytes leaked to upstream after sleep: before=%d after=%d", beforeBytes, upstreamBytes.Load())
	}
	var leak [8]byte
	if _, err := conn.Read(leak[:]); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("read after sleep = %v, want ErrGateClosed", err)
	}
	if _, err := g.DialContext(context.Background(), "tcp", "1.1.1.1:443"); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("new dial after sleep = %v, want ErrGateClosed", err)
	}
	q := new(dns.Msg).SetQuestion("claude.ai.", dns.TypeA)
	if _, err := g.ExchangeDNS(context.Background(), q); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("DNS after sleep = %v, want ErrGateClosed", err)
	}
	status := g.Status()
	if status.Mode != GateClosed || !strings.Contains(status.Reason, "休眠或时钟跳变") {
		t.Fatalf("unexpected gate status after sleep: %+v", status)
	}
}

func TestGateRevokesOnLongSleepAndBackwardClockJump(t *testing.T) {
	for _, tc := range []struct {
		name      string
		wallDelta time.Duration
		monoDelta time.Duration
	}{
		{"two-hour-sleep-without-timer", 2 * time.Hour, 25 * time.Millisecond},
		{"backward-ntp-jump", -10 * time.Second, 10 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := fixtureGate(t)
			clk := newSyntheticClock()
			g.clock = clk.sample
			if err := g.BeginCheck(); err != nil {
				t.Fatal(err)
			}
			s := g.Status()
			report := fixtureSafetyReport(g)
			report.CreatedAt = s.CheckStartedAt
			for i := range report.Checks {
				report.Checks[i].CheckedAt = report.CreatedAt
			}
			if err := g.Grant(report); err != nil {
				t.Fatal(err)
			}
			clk.advanceSleep(tc.wallDelta, tc.monoDelta)
			if g.Allows("tcp", netip.MustParseAddrPort("8.8.8.8:443")) {
				t.Fatal("gate remained open across clock discontinuity")
			}
			if g.Status().Mode != GateClosed {
				t.Fatalf("gate mode = %q, want closed", g.Status().Mode)
			}
		})
	}
}

type closeIdleTrackingTransport struct {
	base   http.RoundTripper
	closed atomic.Int32
}

func (tr *closeIdleTrackingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return tr.base.RoundTrip(req)
}

func (tr *closeIdleTrackingTransport) CloseIdleConnections() {
	tr.closed.Add(1)
}

func TestGateDrainConnectionsOnDriftFlushesActiveConnsAndIdleDoH(t *testing.T) {
	proxy := startFakeConnectProxy(t)
	cfg := DefaultConfig()
	cfg.ProxyURL = proxy.URL("tok")
	g, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close("test complete")
	fixtureGrant(t, g)

	tracker := &closeIdleTrackingTransport{base: g.raw.client.Transport}
	g.raw.client.Transport = tracker

	// Populate DNS cache entries to confirm ClearDNSCache flushes them.
	q := new(dns.Msg).SetQuestion("example.com.", dns.TypeA)
	ans := new(dns.Msg)
	ans.SetReply(q)
	rr, err := dns.NewRR("example.com. 120 IN A 93.184.216.34")
	if err != nil {
		t.Fatal(err)
	}
	ans.Answer = append(ans.Answer, rr)
	g.raw.recordDNSHost("example.com", ans.Answer)
	g.raw.storeDNSCache(q, ans)

	// Open a live tunnel through the open gate.
	conn, err := g.DialContext(context.Background(), "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("initial dial failed: %v", err)
	}
	defer conn.Close()
	assertConnEcho(t, conn, "before-drift")

	closed := g.DrainConnectionsOnDrift("exit_ip_drifted")
	if closed != 1 {
		t.Fatalf("DrainConnectionsOnDrift closed=%d, want 1", closed)
	}
	if tracker.closed.Load() < 1 {
		t.Fatalf("expected ClearDNSCache to call CloseIdleConnections on DoH client, got %d", tracker.closed.Load())
	}
	if _, cached := g.raw.lookupDNSCache(q); cached {
		t.Fatal("forward DNS cache was not cleared on drift drain")
	}

	// Old connection must fail closed immediately with ErrGateClosed.
	if _, err := conn.Write([]byte("stale-session")); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("write on drained conn = %v, want ErrGateClosed", err)
	}

	// Gate stays GateOpen so fresh connections dial over the updated path.
	if st := g.Status(); st.Mode != GateOpen {
		t.Fatalf("expected gate to stay GateOpen after drift drain, got %+v", st)
	}
	fresh, err := g.DialContext(context.Background(), "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("fresh dial after drift drain failed: %v", err)
	}
	defer fresh.Close()
	assertConnEcho(t, fresh, "after-drift")
}
