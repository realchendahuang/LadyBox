package limaembed

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lima-vm/lima/v2/pkg/hostagent/dns"
	"github.com/lima-vm/lima/v2/pkg/networks/usernet"
	miekgdns "github.com/miekg/dns"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

func saveAndRestoreNetworkHooks(t *testing.T) {
	t.Helper()
	prevOutbound := usernet.Outbound
	prevDial := usernet.GuestDial
	prevUsernetDNS := usernet.DNSExchange
	prevDroppedIPv6 := usernet.DroppedIPv6
	prevUsernetNames, prevUsernetAnswered := usernet.Names, usernet.Answered
	prevDNSExchange := dns.Exchange
	prevDNSNames, prevDNSAnswered := dns.Names, dns.Answered
	t.Cleanup(func() {
		usernet.Outbound = prevOutbound
		usernet.GuestDial = prevDial
		usernet.DNSExchange = prevUsernetDNS
		usernet.DroppedIPv6 = prevDroppedIPv6
		usernet.Names, usernet.Answered = prevUsernetNames, prevUsernetAnswered
		dns.Exchange = prevDNSExchange
		dns.Names, dns.Answered = prevDNSNames, prevDNSAnswered
	})
}

func writeOfflineCageConfig(t *testing.T, profile string) string {
	t.Helper()
	path := filepath.Join(profile, "config.json")
	data, err := json.Marshal(cage.DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestConfigureCageNetworkOfflineProductionVMStaysGateClosed(t *testing.T) {
	saveAndRestoreNetworkHooks(t)
	profile := t.TempDir()
	cfgPath := writeOfflineCageConfig(t, profile)
	stateDir := filepath.Join(profile, "state")
	instanceName := "ws-offline-test"
	instanceDir := filepath.Join(stateDir, "lima", instanceName)
	if err := os.MkdirAll(instanceDir, 0o700); err != nil {
		t.Fatal(err)
	}

	policy := &netguard.Policy{}
	usernet.Outbound = policy.Allows
	usernet.GuestDial = nil
	usernet.DNSExchange = nil
	dns.Exchange = nil

	stopGate, msg, err := configureCageNetwork(cfgPath, stateDir, instanceName, policy, nil)
	if err != nil {
		t.Fatalf("configureCageNetwork failed (%s): %v", msg, err)
	}
	if stopGate == nil {
		t.Fatal("expected gate control stop function for production VM")
	}
	defer stopGate()

	if usernet.Names != nil || usernet.Answered != nil || dns.Names != nil || dns.Answered != nil {
		t.Fatal("production VM kept netguard domain hooks instead of clearing them")
	}
	if usernet.Outbound == nil || usernet.GuestDial == nil || usernet.DNSExchange == nil || dns.Exchange == nil || usernet.DroppedIPv6 == nil {
		t.Fatal("production VM did not mount full EgressGate hooks")
	}
	for _, tc := range []struct {
		network string
		dst     string
	}{
		{"tcp", "1.1.1.1:443"},
		{"tcp", "198.18.11.33:80"},
		{"tcp", "198.18.11.34:443"},
		{"tcp", "[fc00::1]:443"},
		{"udp", "1.1.1.1:53"},
		{"tcp", "[2606:4700:4700::1111]:443"},
		{"tcp", "127.0.0.1:80"},
	} {
		if usernet.Outbound(tc.network, netip.MustParseAddrPort(tc.dst)) {
			t.Fatalf("offline production gate unexpectedly allowed %s %s", tc.network, tc.dst)
		}
	}
	if _, err := usernet.GuestDial(context.Background(), "tcp", "1.1.1.1:443"); !errors.Is(err, cage.ErrGateClosed) {
		t.Fatalf("GuestDial error = %v, want ErrGateClosed", err)
	}
	q := new(miekgdns.Msg)
	q.SetQuestion("claude.ai.", miekgdns.TypeA)
	if _, err := usernet.DNSExchange(context.Background(), q); !errors.Is(err, cage.ErrGateClosed) {
		t.Fatalf("DNSExchange error = %v, want ErrGateClosed", err)
	}

	client, err := cage.OpenGateClient(instanceDir)
	if err != nil {
		t.Fatalf("OpenGateClient: %v", err)
	}
	st, err := client.Status(context.Background())
	if err != nil {
		t.Fatalf("GateClient.Status: %v", err)
	}
	if st.Mode != cage.GateClosed || !st.PolicyVerified || st.Reason != offlineGateInitialReason {
		t.Fatalf("unexpected initial offline gate status: %+v", st)
	}

	// Wait past the 1-second config watcher tick and confirm the offline reason is preserved.
	time.Sleep(1250 * time.Millisecond)
	stAfterTick, err := client.Status(context.Background())
	if err != nil {
		t.Fatalf("GateClient.Status after tick: %v", err)
	}
	if stAfterTick.Mode != cage.GateClosed || stAfterTick.Reason != offlineGateInitialReason {
		t.Fatalf("offline gate status mutated after ticker: %+v", stAfterTick)
	}

	// Without a managed proxy, opening or syncing the gate must remain strictly forbidden.
	if _, err := client.BeginCheck(context.Background()); err == nil {
		t.Fatal("BeginCheck succeeded without a managed proxy")
	}
	if _, err := client.Grant(context.Background(), cage.SafetyReport{}); err == nil {
		t.Fatal("Grant succeeded without a managed proxy")
	}
	if _, err := client.Renew(context.Background(), "fake-report"); err == nil {
		t.Fatal("Renew succeeded without a managed proxy")
	}
	if _, err := client.SyncProxyRevision(context.Background()); err == nil {
		t.Fatal("SyncProxyRevision succeeded without a managed proxy")
	}
	finalSt, err := client.Status(context.Background())
	if err != nil {
		t.Fatalf("final GateClient.Status: %v", err)
	}
	if finalSt.Mode != cage.GateClosed {
		t.Fatalf("gate left closed mode without managed proxy: %+v", finalSt)
	}
}

func TestConfigureCageNetworkBaseBuildingWithoutProxyKeepsNetguard(t *testing.T) {
	saveAndRestoreNetworkHooks(t)
	profile := t.TempDir()
	cfgPath := writeOfflineCageConfig(t, profile)
	stateDir := filepath.Join(profile, "state")
	builderName := vmname.Template + "-building"
	if err := os.MkdirAll(filepath.Join(stateDir, "lima", builderName), 0o700); err != nil {
		t.Fatal(err)
	}

	policy := &netguard.Policy{}
	usernet.Outbound = nil
	usernet.GuestDial = nil
	usernet.DNSExchange = nil
	dns.Exchange = nil

	stopGate, msg, err := configureCageNetwork(cfgPath, stateDir, builderName, policy, nil)
	if err != nil {
		t.Fatalf("configureCageNetwork for base-building failed (%s): %v", msg, err)
	}
	if stopGate != nil {
		stopGate()
		t.Fatal("base-building should not start a production gate control server")
	}
	if usernet.GuestDial != nil || usernet.DNSExchange != nil || dns.Exchange != nil {
		t.Fatal("base-building without proxy unexpectedly overrode GuestDial or DNSExchange")
	}
	if usernet.Outbound == nil {
		t.Fatal("base-building without proxy lost netguard Outbound policy")
	}
	for _, allowed := range []string{
		"1.1.1.1:443",
		"198.18.11.33:80",
		"198.18.11.34:443",
		"[fc00::1]:443",
	} {
		if !usernet.Outbound("tcp", netip.MustParseAddrPort(allowed)) {
			t.Fatalf("base-building without proxy blocked allowed builder target %s", allowed)
		}
	}
	for _, denied := range []string{
		"127.0.0.1:80",
		"127.0.0.1:17777",
		"10.0.0.1:80",
		"172.16.0.1:80",
		"192.168.1.1:80",
		"169.254.169.254:80",
		"100.64.0.1:80",
		"[fd00::1]:80",
		"[fe80::1]:80",
		"[::1]:80",
	} {
		if usernet.Outbound("tcp", netip.MustParseAddrPort(denied)) {
			t.Fatalf("base-building without proxy unexpectedly allowed private/host target %s", denied)
		}
	}
	// Original caller policy must remain untouched (Fake-IP still denied by default netguard policy).
	if policy.Allows("tcp", netip.MustParseAddrPort("198.18.11.33:80")) {
		t.Fatal("base-building mutated caller netguard policy to allow 198.18.0.0/15")
	}
	if policy.Allows("tcp", netip.MustParseAddrPort("[fc00::1]:443")) {
		t.Fatal("base-building mutated caller netguard policy to allow fc00::/18")
	}
}
