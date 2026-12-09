package managedproxy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/host"
	"go.yaml.in/yaml/v3"
)

func TestCumulativeImportsPreserveReadableStoreOnOverflow(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("proxies:\n  - name: synthetic\n    type: socks5\n    server: example.com\n    port: 1080\n    password: " + strings.Repeat("x", 7<<20) + "\n")
	for i := 0; i < 4; i++ {
		if err := s.Import(fmt.Sprintf("source-%d", i), "", data, "", 0, ""); err != nil {
			t.Fatal(err)
		}
		if err := s.Save(profile); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(Dir(profile), "sources.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Import("overflow", "", data, "", 0, ""); err != nil {
		t.Fatal("individual import should remain within its input limit", err)
	}
	if err := s.Save(profile); err == nil {
		t.Fatal("cumulative imports saved an unreadable store")
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("failed save changed the previous file", err)
	}
	loaded, err := Load(profile)
	if err != nil || len(loaded.Sources) != 4 || loaded.Auth != s.Auth {
		t.Fatal("previous sources could not be recovered after rejected import", err)
	}
	// Normal source removal must still work after the rejected import.
	loaded.Sources = loaded.Sources[:3]
	if err := loaded.Save(profile); err != nil {
		t.Fatal(err)
	}
	if loaded, err := Load(profile); err != nil || len(loaded.Sources) != 3 {
		t.Fatal("source removal failed after rejected import", err)
	}
}

func TestStoreLimitCoversSerializedBytesAndAllowsExactLimit(t *testing.T) {
	profile := t.TempDir()
	s, _ := Load(profile)
	if err := s.Import("source", "", []byte(testNodes), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	s.Sources[0].Nodes[0].Config["password"] = ""
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(Dir(profile), "sources.json")
	base, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	padding := strings.Repeat("x", maxStoreSize-int(base.Size()))
	s.Sources[0].Nodes[0].Config["password"] = padding
	if err := s.Save(profile); err != nil {
		t.Fatal("exact limit was rejected", err)
	}
	if info, err := os.Stat(path); err != nil || info.Size() != maxStoreSize {
		t.Fatal("fixture did not reach the exact serialized limit", err)
	}
	if _, err := Load(profile); err != nil {
		t.Fatal("exact-size saved store was not readable", err)
	}
	// The raw string has the same byte length, but JSON escapes '<' into six
	// bytes. Limits must cover the persisted representation, not input lengths.
	s.Sources[0].Nodes[0].Config["password"] = padding[:len(padding)-1] + "<"
	if err := s.Save(profile); err == nil {
		t.Fatal("JSON expansion bypassed the persisted-size limit")
	}
	loaded, err := Load(profile)
	if err != nil || loaded.Sources[0].Nodes[0].Config["password"] != padding {
		t.Fatal("overflow replaced the exact-size previous store", err)
	}
}

const testNodes = `mixed-port: 7890
external-controller: 0.0.0.0:9090
tun: {enable: true}
rules: [MATCH,DIRECT]
proxies:
  - {name: edge, type: socks5, server: 127.0.0.1, port: 1080, password: private-secret}
  - {name: chained, type: http, server: 127.0.0.1, port: 8080, dialer-proxy: edge}
`

func TestImportCompilesOnlyOwnedNetworkBoundary(t *testing.T) {
	s, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Import("test", "", []byte(testNodes), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	s.Selected = s.Sources[0].Nodes[1].ID
	b, err := s.Runtime("/tmp/qa")
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	if yaml.Unmarshal(b, &config) != nil {
		t.Fatal("invalid runtime")
	}
	if config["mixed-port"] != 17896 || config["allow-lan"] != false || config["ipv6"] != false || config["external-controller"] != nil {
		t.Fatalf("import changed boundary: %v", config)
	}
	if !strings.Contains(string(b), "MATCH,CAGE") || strings.Contains(string(b), "DIRECT") || strings.Contains(string(b), "enable: true\nproxies:") {
		t.Fatal("unsafe imported routing")
	}
	if config["tun"].(map[string]any)["enable"] != false {
		t.Fatal("TUN enabled")
	}
	if config["unified-delay"] != true {
		t.Fatal("node latency includes connection setup instead of an established-connection request")
	}
	if config["secret"] != s.Auth {
		t.Fatalf("controller socket missing bearer secret: %v", config["secret"])
	}
	sniffer, ok := config["sniffer"].(map[string]any)
	if !ok || sniffer["enable"] != true || sniffer["override-destination"] != true || sniffer["parse-pure-ip"] != true {
		t.Fatalf("runtime missing TLS/HTTP destination sniffer: %v", config["sniffer"])
	}
	if s.Sources[0].Nodes[1].Config["dialer-proxy"] != s.Sources[0].Nodes[0].ID {
		t.Fatal("chain not namespaced")
	}
	profile := t.TempDir()
	if err = s.Save(profile); err != nil {
		t.Fatal(err)
	}
	if err := host.CheckPrivateFile(filepath.Join(Dir(profile), "sources.json")); err != nil {
		t.Fatalf("source credentials not private: %v", err)
	}
	loaded, err := Load(profile)
	if err != nil || loaded.Endpoint() != s.Endpoint() {
		t.Fatal("credentials not stable")
	}
}
func TestImportRejectsFilesDirectAndCycles(t *testing.T) {
	for _, nodes := range []string{
		`proxies: [{name: test, type: http, server: example.com, port: 80, interface-name: en0}]`,
		`proxies: [{name: test, type: socks5, server: example.com, port: 80, dialer-proxy: DIRECT}]`,
		`proxies: [{name: test, type: socks5, server: example.com, port: 80, dialer-proxy: test}]`,
		`proxies: [{name: test, type: http, server: example.com, port: 80, ws-opts: {private-key: /etc/passwd}}]`,
		`proxies: [{name: test, type: mieru, server: example.com, port: 443, transport: TCP, username: test-user, password: test-password, interface-name: en0}]`,
		`proxies: [{name: test, type: mieru, server: example.com, port: 443, transport: TCP, username: test-user, password: test-password, tls-opts: {ca: /etc/passwd}}]`,
	} {
		if _, err := Parse([]byte(nodes), "test"); err == nil {
			t.Fatal("unsafe import accepted")
		}
	}
}

func TestAnyTLSIdleSessionOptionsRemainCompatible(t *testing.T) {
	_, err := Parse([]byte(`proxies: [{name: qa, type: anytls, server: example.com, port: 443, password: secret, idle-session-check-interval: 30, idle-session-timeout: 30, min-idle-session: 0}]`), "source")
	if err != nil {
		t.Fatal(err)
	}
}

func TestMieruMixedSubscription(t *testing.T) {
	// Match the reported subscription's mix without using account credentials.
	var data strings.Builder
	data.WriteString("proxies:\n")
	for i := 0; i < 113; i++ {
		fmt.Fprintf(&data, "  - {name: vless-%d, type: vless, server: example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001}\n", i)
	}
	for i := 0; i < 19; i++ {
		fmt.Fprintf(&data, "  - {name: mieru-%d, type: mieru, server: example.com, port: 443, username: test-user, password: test-password, transport: TCP, udp: true}\n", i)
	}
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Import("mixed", "", []byte(data.String()), "source", 24, ""); err != nil {
		t.Fatal(err)
	}
	if s.Count() != 132 {
		t.Fatalf("imported %d nodes, want 132", s.Count())
	}
	s.Selected = s.Sources[0].Nodes[113].ID
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	node, ok := loaded.Find(s.Selected)
	if !ok || node.Type != "mieru" || node.Config["transport"] != "TCP" || node.Config["username"] != "test-user" || node.Config["password"] != "test-password" || node.Config["udp"] != false {
		t.Fatal("Mieru options or Cage UDP boundary lost during persistence")
	}
	other, err := Parse([]byte(data.String()), "source")
	if err != nil || other[113].ID != node.ID {
		t.Fatal("refresh changed Mieru node identity", err)
	}
	checkMieruRuntime(t, profile, loaded)
}

func TestMieruTransportOptions(t *testing.T) {
	for _, root := range []string{"proxies", "payload"} {
		t.Run(root, func(t *testing.T) {
			s, err := Load(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			data := root + `: [{name: mieru-udp, type: mieru, server: example.com, port-range: 8000-8010, username: test-user, password: test-password, transport: UDP, multiplexing: MULTIPLEXING_LOW, handshake-mode: HANDSHAKE_STANDARD}]`
			if err := s.Import("mieru", "", []byte(data), "source", 0, ""); err != nil {
				t.Fatal(err)
			}
			s.Selected = s.Sources[0].Nodes[0].ID
			checkMieruRuntime(t, t.TempDir(), s)
		})
	}
}

func checkMieruRuntime(t *testing.T, profile string, s Store) {
	t.Helper()
	b, err := s.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Proxies []map[string]any `yaml:"proxies"`
	}
	if err := yaml.Unmarshal(b, &config); err != nil {
		t.Fatal(err)
	}
	if len(config.Proxies) != s.Count() {
		t.Fatal("runtime lost imported nodes")
	}
	for _, node := range config.Proxies {
		if node["udp"] != false || node["ip-version"] != "ipv4" {
			t.Fatalf("runtime node did not enforce ipv4 / udp=false: %v", node)
		}
		if node["type"] == "mieru" && (node["transport"] == nil || node["udp"] != false) {
			t.Fatal("runtime lost Mieru transport or enabled guest UDP")
		}
	}
	// Run the compiled test binary beside the bundled mihomo to exercise the
	// same candidate-config validation used by subscription import and refresh.
	if os.Getenv("CAGE_PROXY_INTEGRATION") == "1" {
		if err := Validate(context.Background(), profile, s); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRefreshIdentityAndInvalidUpdatePreserveNodes(t *testing.T) {
	s, _ := Load(t.TempDir())
	if err := s.Import("test", "https://example.com/sub?secret=x", []byte(testNodes), "source", 24, ""); err != nil {
		t.Fatal(err)
	}
	id := s.Sources[0].Nodes[0].ID
	if err := s.Import("test", "", []byte("not: a subscription"), "source", 24, ""); err == nil {
		t.Fatal("bad source accepted")
	}
	if s.Sources[0].Nodes[0].ID != id {
		t.Fatal("failed update lost nodes")
	}
	if err := s.Import("test", "", []byte(testNodes), "source", 24, ""); err != nil || s.Sources[0].Nodes[0].ID != id {
		t.Fatal("refresh changed node identity")
	}
	other, _ := Parse([]byte(testNodes), "other")
	if other[0].ID == id {
		t.Fatal("sources collide")
	}
}
func TestSubscriptionFetchAndMetadata(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != "clash.meta/v1.18.9" {
			t.Error("incorrect subscription user agent")
		}
		w.Header().Set("Subscription-Userinfo", "upload=2; download=3; total=100; expire=123; secret=credential")
		io.WriteString(w, testNodes)
	}))
	defer server.Close()
	data, usage, err := Fetch(context.Background(), server.Client(), server.URL)
	if err != nil || string(data) != testNodes || usage != "upload=2; download=3; total=100; expire=123" {
		t.Fatalf("fetch: %s %v", usage, err)
	}
	if _, _, err = Fetch(context.Background(), server.Client(), "http://example.com"); err == nil {
		t.Fatal("insecure subscription accepted")
	}
}
func TestBootstrapDoesNotAllowPrivateDestinations(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "::1"} {
		if publicIP(netip.MustParseAddr(ip)) {
			t.Fatal("infrastructure private destination allowed")
		}
	}
}

func TestRuntimePrependsSSRFRejectCIDRRulesBeforeMatch(t *testing.T) {
	s, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Import("test", "", []byte(testNodes), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	s.Selected = s.Sources[0].Nodes[0].ID
	raw, err := s.Runtime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	wantPrefixes := appendReservedCIDRRules(nil, false)
	if len(parsed.Rules) != len(wantPrefixes)+1 {
		t.Fatalf("unexpected rules count: got %d want %d (%v)", len(parsed.Rules), len(wantPrefixes)+1, parsed.Rules)
	}
	for i, want := range wantPrefixes {
		if parsed.Rules[i] != want {
			t.Fatalf("rule[%d] = %q, want %q", i, parsed.Rules[i], want)
		}
	}
	// Verify netguard-aligned reserved CIDRs are explicitly present (documentation, benchmarking/fake-IP, multicast, class-E, NAT64, Teredo, 6to4).
	ruleSet := make(map[string]bool, len(parsed.Rules))
	for _, r := range parsed.Rules {
		ruleSet[r] = true
	}
	for _, mustBlock := range []string{
		"IP-CIDR,192.0.0.0/24,REJECT",
		"IP-CIDR,192.0.2.0/24,REJECT",
		"IP-CIDR,198.18.0.0/15,REJECT",
		"IP-CIDR,198.51.100.0/24,REJECT",
		"IP-CIDR,203.0.113.0/24,REJECT",
		"IP-CIDR,224.0.0.0/4,REJECT",
		"IP-CIDR,240.0.0.0/4,REJECT",
		"IP-CIDR6,::/96,REJECT",
		"IP-CIDR6,64:ff9b::/96,REJECT",
		"IP-CIDR6,64:ff9b:1::/48,REJECT",
		"IP-CIDR6,100::/64,REJECT",
		"IP-CIDR6,2001::/32,REJECT",
		"IP-CIDR6,2001:db8::/32,REJECT",
		"IP-CIDR6,2002::/16,REJECT",
		"IP-CIDR6,fec0::/10,REJECT",
		"IP-CIDR6,ff00::/8,REJECT",
	} {
		if !ruleSet[mustBlock] {
			t.Fatalf("missing netguard-aligned reserved CIDR rule %q in %v", mustBlock, parsed.Rules)
		}
	}
	if parsed.Rules[len(parsed.Rules)-1] != "MATCH,"+Group {
		t.Fatalf("last rule = %q, want MATCH,%s", parsed.Rules[len(parsed.Rules)-1], Group)
	}
}

func TestRefreshFuzzyMatchesRenamedNodesAndMigratesReferences(t *testing.T) {
	s, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	initial := `proxies:
  - {name: "Entry 1x", type: socks5, server: 198.51.100.10, port: 1080}
  - {name: "Exit 1x", type: vless, server: exit.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001}
  - {name: "Ded 1x", type: trojan, server: ded.example.com, port: 8443, password: pw1}
`
	if err := s.Import("airport", "https://example.com/sub", []byte(initial), "sub1", 24, ""); err != nil {
		t.Fatal(err)
	}
	oldEntry := s.Sources[0].Nodes[0].ID
	oldExit := s.Sources[0].Nodes[1].ID
	oldDed := s.Sources[0].Nodes[2].ID
	s.Selected = oldExit
	s.Chain = []string{oldEntry, oldExit}
	s.ExitPolicies = map[string]exitpolicy.Policy{
		oldExit: {Mode: "static", Scope: "country", IP: "198.51.100.99", CountryCode: "JP"},
	}
	if _, err := s.EnsureDedicatedListener("acct-a", "Work JP", oldDed, 0); err != nil {
		t.Fatal(err)
	}

	renamed := `proxies:
  - {name: "Entry 1.5x [Fast]", type: SOCKS5, server: 198.51.100.10, port: "1080"}
  - {name: "Exit 2x [Updated]", type: VLESS, server: EXIT.EXAMPLE.COM, port: 443, uuid: 00000000-0000-4000-8000-000000000001}
  - {name: "Ded 2x [Renewed]", type: Trojan, server: ded.example.com, port: 8443, password: pw1}
`
	if err := s.Import("airport", "https://example.com/sub", []byte(renamed), "sub1", 24, ""); err != nil {
		t.Fatalf("unique fuzzy-match refresh failed: %v", err)
	}
	newEntry := s.Sources[0].Nodes[0].ID
	newExit := s.Sources[0].Nodes[1].ID
	newDed := s.Sources[0].Nodes[2].ID
	if newExit == oldExit || s.Selected != newExit {
		t.Fatalf("Selected not migrated: got %q, want %q", s.Selected, newExit)
	}
	if len(s.Chain) != 2 || s.Chain[0] != newEntry || s.Chain[1] != newExit {
		t.Fatalf("Chain not migrated: got %v, want [%s %s]", s.Chain, newEntry, newExit)
	}
	if len(s.Listeners) != 1 || s.Listeners[0].NodeID != newDed {
		t.Fatalf("Listener not migrated: got %+v, want NodeID=%q", s.Listeners, newDed)
	}
	if pol, ok := s.ExitPolicies[newExit]; !ok || pol.IP != "198.51.100.99" {
		t.Fatalf("ExitPolicy not migrated to new ID: %+v", s.ExitPolicies)
	}
	if _, stale := s.ExitPolicies[oldExit]; stale {
		t.Fatalf("old ExitPolicy key remained after migration: %+v", s.ExitPolicies)
	}

	// Ambiguous endpoint+fingerprint (2 new candidates share the same endpoint and uuid) must NOT fuzzy-match.
	ambiguous := `proxies:
  - {name: "Entry 1.5x [Fast]", type: socks5, server: 198.51.100.10, port: 1080}
  - {name: "Exit A", type: vless, server: exit.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001}
  - {name: "Exit B", type: vless, server: exit.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001}
  - {name: "Ded 2x [Renewed]", type: trojan, server: ded.example.com, port: 8443, password: pw1}
`
	if err := s.Import("airport", "https://example.com/sub", []byte(ambiguous), "sub1", 24, ""); err == nil || !strings.Contains(err.Error(), "当前出口节点") {
		t.Fatalf("expected ambiguous fuzzy match to be rejected as missing exit, got: %v", err)
	}
}

func TestRefreshFuzzyMatchRejectsSharedTransitCrossRegionMismatch(t *testing.T) {
	cases := []struct {
		name      string
		initial   string
		refreshed string
	}{
		{
			name:      "different uuid on shared relay",
			initial:   `proxies: [{name: "JP 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001}]`,
			refreshed: `proxies: [{name: "US 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000002}]`,
		},
		{
			name:      "different password on shared relay",
			initial:   `proxies: [{name: "JP 1", type: trojan, server: relay.airport.example, port: 443, password: jp-password}]`,
			refreshed: `proxies: [{name: "US 1", type: trojan, server: relay.airport.example, port: 443, password: us-password}]`,
		},
		{
			name:      "different sni on shared relay",
			initial:   `proxies: [{name: "JP 1", type: trojan, server: relay.airport.example, port: 443, password: same, sni: jp.edge.example}]`,
			refreshed: `proxies: [{name: "US 1", type: trojan, server: relay.airport.example, port: 443, password: same, sni: us.edge.example}]`,
		},
		{
			name:      "different servername on shared relay",
			initial:   `proxies: [{name: "JP 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, servername: jp.sni.example}]`,
			refreshed: `proxies: [{name: "US 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, servername: us.sni.example}]`,
		},
		{
			name:      "different ws-opts.path on shared relay",
			initial:   `proxies: [{name: "JP 1", type: vmess, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, ws-opts: {path: /jp-exit, headers: {Host: cdn.example}}}]`,
			refreshed: `proxies: [{name: "US 1", type: vmess, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, ws-opts: {path: /us-exit, headers: {Host: cdn.example}}}]`,
		},
		{
			name:      "different ws-opts.headers.Host on shared relay",
			initial:   `proxies: [{name: "JP 1", type: vmess, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, ws-opts: {path: /ws, headers: {Host: jp.cdn.example}}}]`,
			refreshed: `proxies: [{name: "US 1", type: vmess, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, ws-opts: {path: /ws, headers: {Host: us.cdn.example}}}]`,
		},
		{
			name:      "different grpc-service-name on shared relay",
			initial:   `proxies: [{name: "JP 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: grpc, grpc-opts: {grpc-service-name: jp-grpc}}]`,
			refreshed: `proxies: [{name: "US 1", type: vless, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: grpc, grpc-opts: {grpc-service-name: us-grpc}}]`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, err := Load(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			if err := s.Import("sub", "https://example.com/sub", []byte(tc.initial), "sub1", 0, ""); err != nil {
				t.Fatal(err)
			}
			s.Selected = s.Sources[0].Nodes[0].ID
			err = s.Import("sub", "https://example.com/sub", []byte(tc.refreshed), "sub1", 0, "")
			if err == nil || !strings.Contains(err.Error(), "当前出口节点") {
				t.Fatalf("shared-transit node with %s was silently cross-matched: err=%v", tc.name, err)
			}
		})
	}

	// Same credentials + transport (with case differences on server/uuid/sni/Host) still matches smoothly.
	s, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	orig := `proxies: [{name: "JP 1", type: vmess, server: relay.airport.example, port: 443, uuid: 00000000-0000-4000-8000-00000000abcd, servername: jp.sni.example, network: ws, ws-opts: {path: /jp, headers: {Host: jp.cdn.example}}}]`
	same := `proxies: [{name: "JP 1 [1.5x]", type: VMESS, server: RELAY.AIRPORT.EXAMPLE, port: "443", uuid: 00000000-0000-4000-8000-00000000ABCD, servername: JP.SNI.EXAMPLE, network: ws, ws-opts: {path: /jp, headers: {host: JP.CDN.EXAMPLE}}}]`
	if err := s.Import("sub", "https://example.com/sub", []byte(orig), "sub1", 0, ""); err != nil {
		t.Fatal(err)
	}
	oldID := s.Sources[0].Nodes[0].ID
	s.Selected = oldID
	if err := s.Import("sub", "https://example.com/sub", []byte(same), "sub1", 0, ""); err != nil {
		t.Fatalf("expected canonical rename with matching fingerprint to migrate, got: %v", err)
	}
	if s.Selected == oldID || s.Selected != s.Sources[0].Nodes[0].ID {
		t.Fatalf("expected Selected migrated to %q, got %q", s.Sources[0].Nodes[0].ID, s.Selected)
	}
}

func TestLoadQuarantinesCorruptAndEmptySourcesJSON(t *testing.T) {
	for _, tc := range []struct {
		name    string
		content []byte
	}{
		{name: "truncated syntax", content: []byte(`{"version":1,"port":17896`)},
		{name: "zero bytes", content: []byte{}},
		{name: "whitespace only", content: []byte("   \n\t ")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile := t.TempDir()
			dir := Dir(profile)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			srcPath := filepath.Join(dir, "sources.json")
			if err := os.WriteFile(srcPath, tc.content, 0o600); err != nil {
				t.Fatal(err)
			}

			loaded, err := Load(profile)
			if err != nil {
				t.Fatalf("Load(%s) should quarantine and recover, got err: %v", tc.name, err)
			}
			if loaded.Version != 1 || loaded.Port != 17896 || len(loaded.Auth) != 48 || len(loaded.Sources) != 0 {
				t.Fatalf("unexpected fallback store: %+v", loaded)
			}
			if _, statErr := os.Stat(srcPath); !os.IsNotExist(statErr) {
				t.Fatalf("corrupt sources.json should have been atomically renamed away, stat=%v", statErr)
			}
			matches, globErr := filepath.Glob(srcPath + ".corrupt.*")
			if globErr != nil || len(matches) != 1 {
				t.Fatalf("expected exactly 1 corrupt backup file, got %v (err=%v)", matches, globErr)
			}
			backupBytes, readErr := os.ReadFile(matches[0])
			if readErr != nil || !bytes.Equal(backupBytes, tc.content) {
				t.Fatalf("corrupt backup contents mismatch: got %q want %q err=%v", backupBytes, tc.content, readErr)
			}
			if err := host.CheckPrivateFile(matches[0]); err != nil {
				t.Fatalf("corrupt backup permissions not private: %v", err)
			}
			// Saving and reloading a fresh store afterwards must work cleanly.
			if err := loaded.Save(profile); err != nil {
				t.Fatalf("Save after recovery failed: %v", err)
			}
			if _, err := Load(profile); err != nil {
				t.Fatalf("Load after recovery Save failed: %v", err)
			}
		})
	}
}

func TestRefreshErrorDistinguishesRolesAndSupportsSafeDegrade(t *testing.T) {
	base := `proxies:
  - {name: entry-node, type: socks5, server: 198.51.100.1, port: 1080}
  - {name: exit-node, type: socks5, server: 198.51.100.2, port: 1080}
  - {name: listener-node, type: socks5, server: 198.51.100.3, port: 1080}
`
	setup := func(t *testing.T) Store {
		t.Helper()
		s, err := Load(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Import("sub", "https://example.com/sub", []byte(base), "sub", 0, ""); err != nil {
			t.Fatal(err)
		}
		s.Selected = s.Sources[0].Nodes[1].ID
		s.Chain = []string{s.Sources[0].Nodes[0].ID, s.Sources[0].Nodes[1].ID}
		if _, err := s.EnsureDedicatedListener("acct-beta", "Beta JP", s.Sources[0].Nodes[2].ID, 0); err != nil {
			t.Fatal(err)
		}
		return s
	}

	t.Run("missing exit reports exit role", func(t *testing.T) {
		s := setup(t)
		data := `proxies:
  - {name: entry-node, type: socks5, server: 198.51.100.1, port: 1080}
  - {name: listener-node, type: socks5, server: 198.51.100.3, port: 1080}
  - {name: replacement, type: socks5, server: 198.51.100.9, port: 1080}
`
		err := s.Import("sub", "https://example.com/sub", []byte(data), "sub", 0, "")
		if err == nil || !strings.Contains(err.Error(), "当前出口节点") || strings.Contains(err.Error(), "前置中转节点") {
			t.Fatalf("unexpected error for missing exit: %v", err)
		}
	})

	t.Run("missing transit reports transit role", func(t *testing.T) {
		s := setup(t)
		data := `proxies:
  - {name: exit-node, type: socks5, server: 198.51.100.2, port: 1080}
  - {name: listener-node, type: socks5, server: 198.51.100.3, port: 1080}
`
		err := s.Import("sub", "https://example.com/sub", []byte(data), "sub", 0, "")
		if err == nil || !strings.Contains(err.Error(), "前置中转节点") || strings.Contains(err.Error(), "当前出口节点") {
			t.Fatalf("unexpected error for missing transit: %v", err)
		}
	})

	t.Run("missing listener reports listener name and ID, not exit/transit", func(t *testing.T) {
		s := setup(t)
		data := `proxies:
  - {name: entry-node, type: socks5, server: 198.51.100.1, port: 1080}
  - {name: exit-node, type: socks5, server: 198.51.100.2, port: 1080}
`
		err := s.Import("sub", "https://example.com/sub", []byte(data), "sub", 0, "")
		if err == nil || !strings.Contains(err.Error(), "独立出口监听器") || !strings.Contains(err.Error(), "Beta JP") || !strings.Contains(err.Error(), "acct-beta") || strings.Contains(err.Error(), "当前出口或中转") {
			t.Fatalf("unexpected error for missing listener: %v", err)
		}
	})

	t.Run("AllowDropMissing breaks single-subscription deadlock cleanly", func(t *testing.T) {
		s := setup(t)
		replacement := `proxies:
  - {name: brand-new-1, type: socks5, server: 203.0.113.50, port: 2080}
  - {name: brand-new-2, type: socks5, server: 203.0.113.51, port: 2080}
`
		if err := s.ImportWithOptions("sub", "https://example.com/sub", []byte(replacement), "sub", 0, "", ImportOptions{AllowDropMissing: true}); err != nil {
			t.Fatalf("AllowDropMissing refresh failed: %v", err)
		}
		if s.Selected != "" || len(s.Chain) != 0 || len(s.Listeners) != 0 {
			t.Fatalf("AllowDropMissing did not clear disappeared references: selected=%q chain=%v listeners=%+v", s.Selected, s.Chain, s.Listeners)
		}
		if s.Count() != 2 || s.Sources[0].Nodes[0].Name != "brand-new-1" {
			t.Fatalf("new nodes were not imported: %+v", s.Sources[0].Nodes)
		}
	})
}

func TestReloadNodesHotReloadsWithoutDroppingActiveSelection(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Import("primary", "", []byte(`proxies: [{name: primary-1, type: socks5, server: 198.51.100.1, port: 1080}]`), "primary", 0, ""); err != nil {
		t.Fatal(err)
	}
	primaryNodeID := s.Sources[0].Nodes[0].ID
	s.Selected = primaryNodeID
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}
	sockPath, err := PrepareSocket(profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cleanupControlSocket(profile) })
	initialYAML, err := s.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	boundYAML, err := BindInterface(initialYAML, "en0")
	if err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(Dir(profile), "config.yaml")
	if err := Write(configPath, boundYAML); err != nil {
		t.Fatal(err)
	}

	// Without a running control socket, ReloadNodes must return error without altering config.yaml.
	if err := s.Import("backup", "", []byte(`proxies: [{name: backup-1, type: socks5, server: 198.51.100.2, port: 1080}]`), "backup", 0, ""); err != nil {
		t.Fatal(err)
	}
	backupNodeID := s.Sources[1].Nodes[0].ID
	if err := ReloadNodes(context.Background(), profile, s); err == nil {
		t.Fatal("expected ReloadNodes to fail when core socket is not running")
	}
	stillOld, _ := os.ReadFile(configPath)
	if strings.Contains(string(stillOld), backupNodeID) {
		t.Fatal("failed ReloadNodes mutated config.yaml")
	}

	// Start mock Mihomo unix control socket.
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var putForce string
	var loadedProxies = map[string]bool{primaryNodeID: true}
	var activeNow = primaryNodeID
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/configs":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"mixed-port":     s.Port,
				"interface-name": "en0",
				"unified-delay":  true,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/proxies/"+Group:
			_ = json.NewEncoder(w).Encode(map[string]any{"now": activeNow})
		case r.Method == http.MethodPut && r.URL.Path == "/configs":
			putForce = r.URL.Query().Get("force")
			var body struct {
				Payload string `json:"payload"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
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
			if err := yaml.Unmarshal([]byte(body.Payload), &parsed); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			next := map[string]bool{}
			for _, p := range parsed.Proxies {
				if name, _ := p["name"].(string); name != "" {
					next[name] = true
				}
			}
			loadedProxies = next
			for _, g := range parsed.Groups {
				if g.Name == Group && len(g.Proxies) > 0 {
					activeNow = g.Proxies[0]
				}
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })

	if err := ReloadNodes(context.Background(), profile, s); err != nil {
		t.Fatalf("ReloadNodes failed: %v", err)
	}
	mu.Lock()
	gotForce := putForce
	gotPrimary := loadedProxies[primaryNodeID]
	gotBackup := loadedProxies[backupNodeID]
	gotNow := activeNow
	mu.Unlock()
	if gotForce != "false" {
		t.Fatalf("expected PUT /configs?force=false, got force=%q", gotForce)
	}
	if !gotPrimary || !gotBackup || gotNow != primaryNodeID {
		t.Fatalf("reload state mismatch: primary=%v backup=%v activeNow=%q want=%q", gotPrimary, gotBackup, gotNow, primaryNodeID)
	}
	updatedDisk, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(updatedDisk), backupNodeID) || !strings.Contains(string(updatedDisk), "interface-name: en0") {
		t.Fatalf("config.yaml not updated atomically with backup node and bound interface: %s", updatedDisk)
	}
}
