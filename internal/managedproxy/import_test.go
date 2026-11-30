package managedproxy

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestHysteria2SubscriptionAliasesPreserveTransportAndPin(t *testing.T) {
	profile := t.TempDir()
	s, _ := Load(profile)
	pin := strings.Repeat("ab", 32)
	data := `proxies:
 - {name: ordinary, type: socks5, server: 127.0.0.1, port: 1080}
 - {name: hopping, type: hysteria2, server: example.com, port: 35000, password: test-password, mport: 35000-39000, pinSHA256: "` + pin + `"}
`
	if err := s.Import("feedback", "", []byte(data), "feedback", 0, ""); err != nil {
		t.Fatal(err)
	}
	if s.Count() != 2 {
		t.Fatalf("imported %d nodes, want 2", s.Count())
	}
	s.Selected = s.Sources[0].Nodes[1].ID
	runtime, err := s.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	var config struct{ Proxies []map[string]any }
	if err := yaml.Unmarshal(runtime, &config); err != nil {
		t.Fatal(err)
	}
	hy2 := config.Proxies[1]
	if hy2["ports"] != "35000-39000" || hy2["fingerprint"] != pin || hy2["mport"] != nil || hy2["pinSHA256"] != nil {
		t.Fatalf("aliases did not preserve transport and certificate pin: %v", hy2)
	}
	if os.Getenv("CAGE_PROXY_INTEGRATION") == "1" {
		if err := Validate(context.Background(), profile, s); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPartialSubscriptionImportReportsSkippedNodesAndDependencies(t *testing.T) {
	profile := t.TempDir()
	s, _ := Load(profile)
	data := `proxies:
 - {name: good, type: socks5, server: 127.0.0.1, port: 1080}
 - {name: unsupported, type: hysteria2, server: example.com, port: 443, password: secret-password, mport: secret-value}
 - {name: dependent, type: socks5, server: example.com, port: 1080, dialer-proxy: unsupported}
 - {name: unsafe, type: http, server: example.com, port: 80, ws-opts: {private-key: /private/secret-key}}
 - {name: cycle-a, type: http, server: example.com, port: 80, dialer-proxy: cycle-b}
 - {name: cycle-b, type: http, server: example.com, port: 80, dialer-proxy: cycle-a}
`
	if err := s.Import("partial", "", []byte(data), "partial", 0, ""); err != nil {
		t.Fatal(err)
	}
	if s.Count() != 1 || s.Sources[0].Nodes[0].Name != "good" {
		t.Fatal("failed nodes or broken chains survived the import")
	}
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(loaded.Sources[0])
	var report struct {
		Skipped []struct{ Name, Reason string }
	}
	if err := json.Unmarshal(b, &report); err != nil || len(report.Skipped) != 5 {
		t.Fatalf("missing durable import report: %s, %v", b, err)
	}
	issues, _ := json.Marshal(report.Skipped)
	if !strings.Contains(string(issues), "mport") || !strings.Contains(string(issues), "dependent") {
		t.Fatal("skipped nodes have no useful diagnosis", string(issues))
	}
	for _, secret := range []string{"secret-password", "secret-value", "/private/secret-key"} {
		if strings.Contains(string(issues), secret) {
			t.Fatal("import diagnosis leaked a field value")
		}
	}
}

func TestHysteria2InvalidOrConflictingAliasesSkipOnlyThatNode(t *testing.T) {
	pin := strings.Repeat("ab", 32)
	for _, fields := range []string{
		`mport: 35000-39000, ports: 45000-49000`,
		`MPORT: 35000-39000, PORTS: 45000-49000`,
		`mport: 35000-39000, MPORT: 35000-39000`,
		`pinSHA256: "` + pin + `", fingerprint: "` + strings.Repeat("cd", 32) + `"`,
		`PINSHA256: "` + pin + `", FINGERPRINT: "` + strings.Repeat("cd", 32) + `"`,
		`pinSHA256: invalid-private-pin`,
		`pinSHA256: ""`,
		`mport: ""`,
		`mport: 0-65536`,
		`mport: {nested: secret}`,
	} {
		s, _ := Load(t.TempDir())
		data := `proxies:
 - {name: good, type: http, server: 127.0.0.1, port: 8080}
 - {name: bad, type: hysteria2, server: example.com, port: 443, password: secret, ` + fields + `}
`
		if err := s.Import("test", "", []byte(data), "test", 0, ""); err != nil || s.Count() != 1 {
			t.Fatalf("fields %s: count=%d err=%v", fields, s.Count(), err)
		}
	}
}

func TestHysteria2EquivalentAliasesAndExplicitHopInterval(t *testing.T) {
	s, _ := Load(t.TempDir())
	upper := strings.TrimSuffix(strings.Repeat("AB:", 32), ":")
	data := `payload:
 - {name: hopping, type: hysteria2, server: example.com, password: secret, mport: "443/5000-6000", ports: "443,5000-6000", hop-interval: 45, pinSHA256: "` + upper + `", fingerprint: "` + strings.Repeat("ab", 32) + `"}
 - {name: single, type: hysteria2, server: example.com, password: secret, MPORT: 35000, PINSHA256: "` + upper + `"}
`
	if err := s.Import("equivalent", "", []byte(data), "test", 0, ""); err != nil || s.Count() != 2 {
		t.Fatalf("equivalent aliases were rejected: count=%d err=%v", s.Count(), err)
	}
	first, second := s.Sources[0].Nodes[0].Config, s.Sources[0].Nodes[1].Config
	if first["ports"] != "443,5000-6000" || first["hop-interval"] != 45 || second["ports"] != "35000" || second["fingerprint"] != strings.Repeat("ab", 32) {
		t.Fatal("normalization changed port hopping semantics")
	}
}

func TestAllSkippedImportPreservesLastGoodSourceAndReportsWithoutValues(t *testing.T) {
	s, _ := Load(t.TempDir())
	if err := s.Import("test", "", []byte(testNodes), "test", 0, ""); err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(s)
	data := `proxies:
 - {name: first, type: hysteria2, server: example.com, password: private-password, pinSHA256: private-pin}
 - {name: second, type: http, server: example.com, port: 80, INTERFACE_NAME: private-field}
`
	err := s.Import("test", "", []byte(data), "test", 0, "")
	if err == nil || !strings.Contains(err.Error(), "2 个") || !strings.Contains(err.Error(), "first") || !strings.Contains(err.Error(), "pinSHA256") || !strings.Contains(err.Error(), "网络接口") {
		t.Fatal("all-skipped import did not identify the failed nodes", err)
	}
	if strings.Contains(err.Error(), "private-") {
		t.Fatal("all-skipped error leaked credentials or field values")
	}
	after, _ := json.Marshal(s)
	if !reflect.DeepEqual(before, after) {
		t.Fatal("all-skipped import replaced the last good source")
	}
}

func TestRefreshRetainsSelectedExitAndTransitWhenSkipped(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		for _, bad := range []string{"entry", "exit"} {
			s, _ := Load(t.TempDir())
			data := `proxies:
 - {name: entry, type: http, server: 127.0.0.1, port: 8080}
 - {name: exit, type: http, server: 127.0.0.1, port: 8081, dialer-proxy: entry}
 - {name: spare, type: http, server: 127.0.0.1, port: 8082}
`
			if err := s.Import("test", "https://example.com/sub", []byte(data), "test", 24, ""); err != nil {
				t.Fatal(err)
			}
			s.Selected = s.Sources[0].Nodes[1].ID
			if explicit {
				s.Chain = []string{s.Sources[0].Nodes[0].ID, s.Selected}
			}
			before, _ := json.Marshal(s)
			broken := strings.Replace(data, "name: "+bad+",", "name: "+bad+", INTERFACE_NAME: secret,", 1)
			if err := s.Import("test", "https://example.com/sub", []byte(broken), "test", 24, ""); err == nil {
				t.Fatal("refresh accepted a missing active exit or transit")
			}
			after, _ := json.Marshal(s)
			if !reflect.DeepEqual(before, after) {
				t.Fatal("failed refresh changed saved nodes, metadata or route")
			}
		}
	}
}

func TestBadPortAndMissingProtocolFieldsSkipOnlyBrokenNodes(t *testing.T) {
	s, _ := Load(t.TempDir())
	data := `proxies:
 - {name: good-socks, type: socks5, server: 127.0.0.1, port: "1080"}
 - {name: good-vless, type: vless, server: example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000000}
 - {name: zero-port, type: socks5, server: example.com, port: 0}
 - {name: overflow-port, type: http, server: example.com, port: 70000}
 - {name: text-port, type: http, server: example.com, port: notaport}
 - {name: missing-port, type: trojan, server: example.com, password: secret}
 - {name: missing-uuid, type: vless, server: example.com, port: 443}
 - {name: missing-trojan-pw, type: trojan, server: example.com, port: 443}
 - {name: missing-ss-cipher, type: ss, server: example.com, port: 8388, password: secret}
 - {name: missing-ssh-auth, type: ssh, server: example.com, port: 22, username: root}
`
	if err := s.Import("mixed", "", []byte(data), "mixed", 0, ""); err != nil {
		t.Fatalf("subscription with bad nodes should skip only bad nodes, got err: %v", err)
	}
	if s.Count() != 2 {
		t.Fatalf("expected 2 valid nodes kept, got %d (skipped=%+v)", s.Count(), s.Sources[0].Skipped)
	}
	if len(s.Sources[0].Skipped) != 8 {
		t.Fatalf("expected 8 skipped bad nodes, got %d: %+v", len(s.Sources[0].Skipped), s.Sources[0].Skipped)
	}
	if gotPort, ok := s.Sources[0].Nodes[0].Config["port"].(int); !ok || gotPort != 1080 {
		t.Fatalf("string port was not normalized to int 1080: %#v", s.Sources[0].Nodes[0].Config["port"])
	}
}

func TestWaitPortsAvailableWaitsForReleaseAndChecksDedicatedListeners(t *testing.T) {
	mainLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	mainPort := mainLn.Addr().(*net.TCPAddr).Port
	dedLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		_ = mainLn.Close()
		t.Fatal(err)
	}
	dedPort := dedLn.Addr().(*net.TCPAddr).Port

	// Releasing mainPort asynchronously within the grace window succeeds once dedPort is also free.
	go func() {
		time.Sleep(120 * time.Millisecond)
		_ = mainLn.Close()
		_ = dedLn.Close()
	}()
	if err := waitPortsAvailable(context.Background(), mainPort, []int{dedPort}, 1500*time.Millisecond); err != nil {
		t.Fatalf("waitPortsAvailable failed despite timely port release: %v", err)
	}

	// Persistent occupancy on a dedicated listener port must be detected and rejected.
	busyDed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busyDed.Close()
	busyPort := busyDed.Addr().(*net.TCPAddr).Port
	if err := waitPortsAvailable(context.Background(), mainPort, []int{busyPort}, 150*time.Millisecond); err == nil || !strings.Contains(err.Error(), "独立出口端口") {
		t.Fatalf("expected dedicated listener port conflict error, got: %v", err)
	}
}

func TestImportRealWorldAirportCompatibility(t *testing.T) {
	t.Run("scalar numeric and bool names plus uppercase types", func(t *testing.T) {
		data := `proxies:
  - {name: 1001, type: HTTP, server: entry.example.com, port: 8080}
  - {name: true, type: SOCKS5, server: exit.example.com, port: 1080, dialer-proxy: 1001}
  - {name: vmess-upper, type: VMess, server: vm.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001}
`
		nodes, err := Parse([]byte(data), "src")
		if err != nil {
			t.Fatalf("unexpected parse error: %v", err)
		}
		if len(nodes) != 3 {
			t.Fatalf("got %d nodes, want 3", len(nodes))
		}
		if nodes[0].Name != "1001" || nodes[0].Type != "http" || nodes[0].Config["type"] != "http" {
			t.Fatalf("numeric name / uppercase HTTP not normalized: %+v", nodes[0])
		}
		if nodes[1].Name != "true" || nodes[1].Type != "socks5" || nodes[1].Config["dialer-proxy"] != nodes[0].ID {
			t.Fatalf("bool name / numeric dialer-proxy failed: %+v", nodes[1])
		}
		if nodes[2].Type != "vmess" || nodes[2].Config["type"] != "vmess" {
			t.Fatalf("mixed-case VMess not lowercased: %+v", nodes[2])
		}
	})

	t.Run("duplicate names kept and stably suffixed while ambiguous dialer rejected", func(t *testing.T) {
		data := `proxies:
  - {name: HK, type: http, server: a.example.com, port: 80}
  - {name: HK, type: http, server: b.example.com, port: 80}
  - {name: "HK #2", type: http, server: c.example.com, port: 80}
  - {name: HK, type: http, server: d.example.com, port: 80}
  - {name: ambiguous-child, type: http, server: e.example.com, port: 80, dialer-proxy: HK}
`
		s, _ := Load(t.TempDir())
		if err := s.Import("dup", "", []byte(data), "dup", 0, ""); err != nil {
			t.Fatalf("duplicate import failed: %v", err)
		}
		if s.Count() != 4 {
			t.Fatalf("expected 4 deduplicated nodes kept, got %d (skipped=%+v)", s.Count(), s.Sources[0].Skipped)
		}
		gotNames := []string{
			s.Sources[0].Nodes[0].Name,
			s.Sources[0].Nodes[1].Name,
			s.Sources[0].Nodes[2].Name,
			s.Sources[0].Nodes[3].Name,
		}
		wantNames := []string{"HK", "HK #3", "HK #2", "HK #4"}
		if !reflect.DeepEqual(gotNames, wantNames) {
			t.Fatalf("got deduped names %v, want %v", gotNames, wantNames)
		}
		if len(s.Sources[0].Skipped) != 1 || s.Sources[0].Skipped[0].Name != "ambiguous-child" {
			t.Fatalf("expected ambiguous-child skipped, got %+v", s.Sources[0].Skipped)
		}

		// Simple consecutive duplicates without pre-existing "#2" get " #2" and " #3".
		simple := `proxies:
  - {name: SG, type: http, server: s1.example.com, port: 80}
  - {name: SG, type: http, server: s2.example.com, port: 80}
  - {name: SG, type: http, server: s3.example.com, port: 80}
`
		nodes, err := Parse([]byte(simple), "simple")
		if err != nil || len(nodes) != 3 {
			t.Fatalf("simple duplicate parse failed: len=%d err=%v", len(nodes), err)
		}
		if nodes[0].Name != "SG" || nodes[1].Name != "SG #2" || nodes[2].Name != "SG #3" {
			t.Fatalf("unexpected simple dedup names: %q, %q, %q", nodes[0].Name, nodes[1].Name, nodes[2].Name)
		}
	})

	t.Run("non-ws ignores empty ws-path and ws-headers", func(t *testing.T) {
		data := `proxies:
  - {name: ss-empty, type: ss, server: ss.example.com, port: 8388, cipher: aes-128-gcm, password: pw, ws-path: "", ws-headers: {}}
  - {name: trojan-empty, type: trojan, server: tr.example.com, port: 443, password: pw, ws-path: "", ws-headers: {}}
  - {name: vmess-tcp-empty, type: vmess, server: vm.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: tcp, ws-path: "", ws-headers: {}}
  - {name: vless-grpc-empty, type: vless, server: vl.example.com, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: grpc, ws-path: "", ws-headers: {}}
`
		nodes, err := Parse([]byte(data), "ws-empty")
		if err != nil || len(nodes) != 4 {
			t.Fatalf("non-ws empty ws-path/ws-headers should be ignored: len=%d err=%v", len(nodes), err)
		}
		for _, n := range nodes {
			if _, exists := n.Config["ws-path"]; exists {
				t.Fatalf("node %s retained ws-path", n.Name)
			}
			if _, exists := n.Config["ws-headers"]; exists {
				t.Fatalf("node %s retained ws-headers", n.Name)
			}
		}
	})

	t.Run("hysteria2 ports slash normalization without mport", func(t *testing.T) {
		data := `proxies:
  - {name: hy2-slash, type: hysteria2, server: hy.example.com, password: pw, ports: "20000-30000/40000/45000-46000"}
`
		nodes, err := Parse([]byte(data), "hy2")
		if err != nil || len(nodes) != 1 {
			t.Fatalf("hysteria2 slash ports failed: len=%d err=%v", len(nodes), err)
		}
		if nodes[0].Config["ports"] != "20000-30000,40000,45000-46000" {
			t.Fatalf("hysteria2 ports not normalized: %#v", nodes[0].Config["ports"])
		}
	})

	t.Run("pure IPv6 literal servers are skipped with clear reason", func(t *testing.T) {
		data := `proxies:
  - {name: ipv4-ok, type: socks5, server: 198.51.100.1, port: 1080}
  - {name: domain-ok, type: socks5, server: ipv6-dual.example.com, port: 1080}
  - {name: ipv6-raw, type: socks5, server: "2001:db8::1", port: 1080}
  - {name: ipv6-bracket, type: socks5, server: "[2001:db8::2]", port: 1080}
  - {name: ipv6-mapped, type: socks5, server: "::ffff:198.51.100.1", port: 1080}
`
		s, _ := Load(t.TempDir())
		if err := s.Import("ipv6-mix", "", []byte(data), "ipv6-mix", 0, ""); err != nil {
			t.Fatalf("mixed IPv4+IPv6 import failed: %v", err)
		}
		if s.Count() != 2 {
			t.Fatalf("expected 2 valid nodes, got %d", s.Count())
		}
		if len(s.Sources[0].Skipped) != 3 {
			t.Fatalf("expected 3 IPv6 skipped nodes, got %+v", s.Sources[0].Skipped)
		}
		for _, issue := range s.Sources[0].Skipped {
			if !strings.Contains(issue.Reason, "IPv6") || !strings.Contains(issue.Reason, "IPv4") {
				t.Fatalf("IPv6 skip reason unclear: %+v", issue)
			}
		}
	})
}
