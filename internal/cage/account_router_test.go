package cage

import (
	"context"
	"net/netip"
	"testing"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
)

func TestAccountEgressRouterValidationAndLifecycle(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ProxyURL = "socks5://127.0.0.1:17890"
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	defer router.Close()

	// Reject non-loopback proxy endpoints (SSRF protection)
	if err := router.SetRoutes([]AccountRouteSpec{{
		AccountID: "acct-1",
		GuestIP:   "192.168.105.101",
		ProxyURL:  "socks5://10.0.0.5:1080",
	}}); err == nil {
		t.Fatalf("expected non-loopback proxy to be rejected")
	}

	// Reject non-private guest IP
	if err := router.SetRoutes([]AccountRouteSpec{{
		AccountID: "acct-1",
		GuestIP:   "1.1.1.1",
		ProxyURL:  "socks5://127.0.0.1:17901",
	}}); err == nil {
		t.Fatalf("expected public guest IP to be rejected")
	}

	// Accept valid concurrent account routes
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: "192.168.105.101", ProxyURL: "socks5://cage:tokA@127.0.0.1:17901"},
		{AccountID: "acct-b", GuestIP: "192.168.105.102", ProxyURL: "socks5://cage:tokB@127.0.0.1:17902"},
	}); err != nil {
		t.Fatalf("SetRoutes valid: %v", err)
	}

	routes := router.Routes()
	if len(routes) != 2 {
		t.Fatalf("expected 2 routes, got %d", len(routes))
	}

	// Lookup matches exact source IP
	ctxA := types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.101"))
	if entry := router.lookup(ctxA); entry == nil || entry.accountID != "acct-a" || entry.proxyPort != 17901 {
		t.Fatalf("unexpected lookup for acct-a: %+v", entry)
	}
	ctxDefault := types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.2"))
	if entry := router.lookup(ctxDefault); entry != nil {
		t.Fatalf("expected nil lookup for default VM IP, got %+v", entry)
	}

	// Updating routes preserves unchanged account-a and revokes removed account-b
	oldB := router.lookup(types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.102")))
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: "192.168.105.101", ProxyURL: "socks5://cage:tokA@127.0.0.1:17901"},
	}); err != nil {
		t.Fatalf("SetRoutes shrink: %v", err)
	}
	if oldB.ctx.Err() == nil {
		t.Fatalf("expected removed account-b route context to be canceled")
	}
}
