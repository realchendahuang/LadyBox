package cage

import (
	"context"
	"errors"
	"net/netip"
	"testing"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/miekg/dns"
)

func TestAccountRouterPerAccountIsolationCircuitBreaker(t *testing.T) {
	proxyPrimary := startFakeConnectProxy(t)
	proxyA := startFakeConnectProxy(t)
	proxyB := startFakeConnectProxy(t)

	cfg := DefaultConfig()
	cfg.ProxyURL = proxyPrimary.URL("primary")
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Close("test complete")
	fixtureGrant(t, gate)

	router := NewAccountEgressRouter(gate, cfg.DNSURL)
	defer router.Close()

	ipA := netip.MustParseAddr("192.168.105.101")
	ipB := netip.MustParseAddr("192.168.105.102")
	if err := router.SetRoutes([]AccountRouteSpec{
		{
			AccountID: "acct-alpha",
			Aliases:   []string{"guest-alpha"},
			GuestIP:   ipA.String(),
			ProxyURL:  proxyA.URL("tok-a"),
		},
		{
			AccountID: "acct-beta",
			Aliases:   []string{"guest-beta"},
			GuestIP:   ipB.String(),
			ProxyURL:  proxyB.URL("tok-b"),
		},
	}); err != nil {
		t.Fatalf("SetRoutes failed: %v", err)
	}

	// Track idle DoH connection flushes on both accounts' Egress clients.
	router.mu.RLock()
	entryA := router.routes[ipA]
	entryB := router.routes[ipB]
	router.mu.RUnlock()
	dohTrackA := &closeIdleTrackingTransport{base: entryA.egress.client.Transport}
	dohTrackB := &closeIdleTrackingTransport{base: entryB.egress.client.Transport}
	entryA.egress.client.Transport = dohTrackA
	entryB.egress.client.Transport = dohTrackB

	// Seed forward DNS cache on both accounts.
	qA := new(dns.Msg).SetQuestion("alpha.example.com.", dns.TypeA)
	ansA := new(dns.Msg)
	ansA.SetReply(qA)
	rrA, _ := dns.NewRR("alpha.example.com. 120 IN A 93.184.216.34")
	ansA.Answer = append(ansA.Answer, rrA)
	entryA.egress.storeDNSCache(qA, ansA)

	qB := new(dns.Msg).SetQuestion("beta.example.com.", dns.TypeA)
	ansB := new(dns.Msg)
	ansB.SetReply(qB)
	rrB, _ := dns.NewRR("beta.example.com. 120 IN A 93.184.216.35")
	ansB.Answer = append(ansB.Answer, rrB)
	entryB.egress.storeDNSCache(qB, ansB)

	// Open live connections for both accounts.
	ctxA := types.WithSourceIP(context.Background(), ipA)
	ctxB := types.WithSourceIP(context.Background(), ipB)
	connA, err := router.DialContext(ctxA, "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("dial acct-alpha failed: %v", err)
	}
	defer connA.Close()
	assertConnEcho(t, connA, "alpha-1")

	connB, err := router.DialContext(ctxB, "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("dial acct-beta failed: %v", err)
	}
	defer connB.Close()
	assertConnEcho(t, connB, "beta-1")

	// Revoke ONLY acct-alpha via its alias ("guest-alpha").
	closedCount, found := router.RevokeAccount("guest-alpha", "exit_country_flipped")
	if !found || closedCount != 1 {
		t.Fatalf("RevokeAccount(guest-alpha) = (%d, %v), want (1, true)", closedCount, found)
	}

	// acct-alpha's live connection, new guest dials, host dials, and DNS must ALL fail closed.
	if _, err := connA.Write([]byte("alpha-after-revoke")); !errors.Is(err, ErrAccountQuarantined) {
		t.Fatalf("connA write after revoke = %v, want ErrAccountQuarantined", err)
	}
	if _, err := router.DialContext(ctxA, "tcp", "1.1.1.1:443"); !errors.Is(err, ErrAccountQuarantined) {
		t.Fatalf("new dial acct-alpha after revoke = %v, want ErrAccountQuarantined", err)
	}
	if _, err := router.DialAccountHostContext(context.Background(), "acct-alpha", "tcp", "api.anthropic.com:443"); !errors.Is(err, ErrAccountQuarantined) {
		t.Fatalf("host dial acct-alpha after revoke = %v, want ErrAccountQuarantined", err)
	}
	if _, err := router.ExchangeDNS(ctxA, qA); !errors.Is(err, ErrAccountQuarantined) {
		t.Fatalf("DNS acct-alpha after revoke = %v, want ErrAccountQuarantined", err)
	}
	if dohTrackA.closed.Load() < 1 {
		t.Fatalf("expected acct-alpha idle DoH connections to be closed, got %d", dohTrackA.closed.Load())
	}
	if _, cached := entryA.egress.lookupDNSCache(qA); cached {
		t.Fatal("acct-alpha DNS cache was not flushed on RevokeAccount")
	}

	// acct-beta MUST remain 100% healthy: existing socket, new dial, DNS cache, and idle DoH untouched!
	assertConnEcho(t, connB, "beta-still-alive")
	if dohTrackB.closed.Load() != 0 {
		t.Fatalf("healthy acct-beta idle DoH unexpectedly closed (%d)", dohTrackB.closed.Load())
	}
	if _, cached := entryB.egress.lookupDNSCache(qB); !cached {
		t.Fatal("healthy acct-beta DNS cache unexpectedly flushed")
	}
	connB2, err := router.DialContext(ctxB, "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("healthy acct-beta new dial failed: %v", err)
	}
	defer connB2.Close()
	assertConnEcho(t, connB2, "beta-2")

	// AccountHealth reports sorted per-account isolation state.
	health := router.AccountHealth()
	if len(health) != 2 {
		t.Fatalf("AccountHealth len=%d, want 2: %+v", len(health), health)
	}
	if health[0].AccountID != "acct-alpha" || !health[0].Revoked || health[0].Reason != "exit_country_flipped" || health[0].ActiveConns != 0 {
		t.Fatalf("unexpected acct-alpha health: %+v", health[0])
	}
	if health[1].AccountID != "acct-beta" || health[1].Revoked || health[1].ActiveConns != 2 {
		t.Fatalf("unexpected acct-beta health: %+v", health[1])
	}

	// ClearAccountRevoke restores acct-alpha while leaving acct-beta intact.
	if !router.ClearAccountRevoke("acct-alpha") {
		t.Fatal("ClearAccountRevoke(acct-alpha) returned false")
	}
	connA2, err := router.DialContext(ctxA, "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("dial acct-alpha after ClearAccountRevoke failed: %v", err)
	}
	defer connA2.Close()
	assertConnEcho(t, connA2, "alpha-restored")

	hostConnA, err := router.DialAccountHostContext(context.Background(), "acct-alpha", "tcp", "api.anthropic.com:443")
	if err != nil {
		t.Fatalf("host dial acct-alpha after ClearAccountRevoke failed: %v", err)
	}
	defer hostConnA.Close()
	assertConnEcho(t, hostConnA, "alpha-host-restored")

	// DrainAll tears down all active connections across all accounts and flushes all DoH pools.
	drained := router.DrainAll("system_will_sleep")
	if drained < 4 {
		t.Fatalf("DrainAll closed=%d, want >= 4", drained)
	}
	if dohTrackB.closed.Load() < 1 {
		t.Fatalf("DrainAll did not close acct-beta idle DoH connections")
	}
	if router.TotalActiveConns() != 0 {
		t.Fatalf("TotalActiveConns after DrainAll = %d, want 0", router.TotalActiveConns())
	}

	// Unknown account returns false safely.
	if n, ok := router.RevokeAccount("nonexistent", "test"); ok || n != 0 {
		t.Fatalf("RevokeAccount(nonexistent) = (%d, %v), want (0, false)", n, ok)
	}
	if router.ClearAccountRevoke("nonexistent") {
		t.Fatal("ClearAccountRevoke(nonexistent) returned true")
	}
}
