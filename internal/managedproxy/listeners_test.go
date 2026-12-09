package managedproxy

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestDedicatedListenersMultiPortSingleCoreAndMihomoValidation(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	yamlSrc := `proxies:
  - {name: us-res-1, type: socks5, server: 198.51.100.1, port: 1080, password: p1}
  - {name: jp-res-2, type: socks5, server: 198.51.100.2, port: 1080, password: p2}
`
	if err := s.Import("res", "", []byte(yamlSrc), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	nodeA := s.Sources[0].Nodes[0].ID
	nodeB := s.Sources[0].Nodes[1].ID
	s.Selected = nodeA

	l1, err := s.EnsureDedicatedListener("acct-alpha", "Alpha US", nodeA, 0)
	if err != nil {
		t.Fatal(err)
	}
	l2, err := s.EnsureDedicatedListener("acct-beta", "Beta JP", nodeB, 0)
	if err != nil {
		t.Fatal(err)
	}
	if l1.Port == l2.Port || l1.Port == s.Port || l2.Port == s.Port {
		t.Fatalf("ports collided: main=%d l1=%d l2=%d", s.Port, l1.Port, l2.Port)
	}
	if l1.Auth == l2.Auth || len(l1.Auth) != 48 {
		t.Fatalf("dedicated listeners must have independent 48-char tokens")
	}
	if !strings.HasPrefix(l2.Endpoint(), "socks5://cage:") {
		t.Fatalf("unexpected endpoint format: %q", l2.Endpoint())
	}

	// Subscription refresh dropping nodeB must be refused while acct-beta listener references it.
	partial := `proxies:
  - {name: us-res-1, type: socks5, server: 198.51.100.1, port: 1080, password: p1}
`
	if err := s.Import("res", "", []byte(partial), "res", 0, ""); err == nil {
		t.Fatal("expected subscription refresh to protect node referenced by dedicated listener")
	}

	raw, err := s.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Listeners []struct {
			Name   string `yaml:"name"`
			Type   string `yaml:"type"`
			Port   int    `yaml:"port"`
			Listen string `yaml:"listen"`
			UDP    bool   `yaml:"udp"`
			Proxy  string `yaml:"proxy"`
			Users  []struct {
				Username string `yaml:"username"`
				Password string `yaml:"password"`
			} `yaml:"users"`
		} `yaml:"listeners"`
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Listeners) != 2 {
		t.Fatalf("expected 2 dedicated listeners in Mihomo YAML, got %d", len(parsed.Listeners))
	}
	for _, l := range parsed.Listeners {
		if l.Listen != "127.0.0.1" || l.UDP || l.Type != "mixed" || l.Proxy != "" || len(l.Users) != 1 || l.Users[0].Username != "cage" {
			t.Fatalf("listener violated isolation contract (proxy must be empty so REJECT rules apply): %+v", l)
		}
	}
	// Verify rule ordering for dedicated listeners:
	// 1. All no-resolve reserved CIDR REJECT rules appear BEFORE IN-NAME (blocking literal
	//    private/reserved IPs on every listener without triggering primary-group #CAGE DoH).
	// 2. All IN-NAME listener rules appear BEFORE all resolving IP-CIDR/IP-CIDR6 REJECT rules
	//    so dedicated account domain lookups are never routed via the primary CAGE DoH group.
	// 3. Resolving IP-CIDR/IP-CIDR6 REJECT rules appear AFTER IN-NAME and BEFORE MATCH,CAGE.
	cidrCount := len(reservedIPv4CIDRs) + len(reservedIPv6CIDRs)
	noResolveCount := 0
	resolvingCount := 0
	firstInNameIdx := -1
	lastInNameIdx := -1
	firstResolvingIdx := -1
	for idx, r := range parsed.Rules {
		switch {
		case strings.HasSuffix(r, ",REJECT,no-resolve"):
			if firstInNameIdx >= 0 {
				t.Fatalf("no-resolve REJECT rule %q appeared after IN-NAME rule: %v", r, parsed.Rules)
			}
			noResolveCount++
		case strings.HasPrefix(r, "IN-NAME,"):
			if firstResolvingIdx >= 0 {
				t.Fatalf("IN-NAME rule %q appeared after resolving IP-CIDR rule: %v", r, parsed.Rules)
			}
			if firstInNameIdx < 0 {
				firstInNameIdx = idx
			}
			lastInNameIdx = idx
		case strings.HasSuffix(r, ",REJECT"):
			if firstInNameIdx < 0 {
				t.Fatalf("resolving IP-CIDR REJECT rule %q appeared BEFORE IN-NAME rule (would trigger primary-group DoH): %v", r, parsed.Rules)
			}
			if firstResolvingIdx < 0 {
				firstResolvingIdx = idx
			}
			resolvingCount++
		}
	}
	if noResolveCount != cidrCount || resolvingCount != cidrCount {
		t.Fatalf("expected %d no-resolve and %d resolving REJECT rules, got noResolve=%d resolving=%d (%v)",
			cidrCount, cidrCount, noResolveCount, resolvingCount, parsed.Rules)
	}
	wantRuleA := "IN-NAME,cage-dedicated-acct-alpha," + nodeA
	wantRuleB := "IN-NAME,cage-dedicated-acct-beta," + nodeB
	if parsed.Rules[cidrCount] != wantRuleA || parsed.Rules[cidrCount+1] != wantRuleB {
		t.Fatalf("unexpected IN-NAME rules at [%d:%d]: %v", cidrCount, cidrCount+2, parsed.Rules[cidrCount:cidrCount+2])
	}
	if lastInNameIdx >= firstResolvingIdx {
		t.Fatalf("expected all IN-NAME rules (last=%d) before first resolving IP-CIDR rule (%d)", lastInNameIdx, firstResolvingIdx)
	}
	if parsed.Rules[len(parsed.Rules)-1] != "MATCH,"+Group {
		t.Fatalf("last rule = %q, want MATCH,%s", parsed.Rules[len(parsed.Rules)-1], Group)
	}

	// If local mihomo binary exists (bundled or PATH), run `mihomo -t` against the generated YAML!
	mihomoBin := filepath.Join("..", "..", "_output", "proxy-core", "mihomo")
	if st, err := os.Stat(mihomoBin); err != nil || st.IsDir() {
		if found, lookErr := exec.LookPath("mihomo"); lookErr == nil {
			mihomoBin = found
		} else {
			mihomoBin = ""
		}
	}
	if mihomoBin != "" {
		cfgPath := filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(mihomoBin, "-t", "-d", filepath.Dir(cfgPath), "-f", cfgPath).CombinedOutput()
		if err != nil {
			t.Fatalf("real mihomo -t rejected generated multi-listener config: %v\n%s", err, string(out))
		}
	}
}

func TestEnsureDedicatedListenerSkipsHostOccupiedPorts(t *testing.T) {
	s, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Import("src", "", []byte(`proxies: [{name: n1, type: socks5, server: 198.51.100.1, port: 1080}]`), "src", 0, ""); err != nil {
		t.Fatal(err)
	}
	nodeID := s.Sources[0].Nodes[0].ID

	// 1. Explicit preferredPort held by an external host process must be rejected.
	busyLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busyLn.Close()
	busyPort := busyLn.Addr().(*net.TCPAddr).Port
	if _, err := s.EnsureDedicatedListener("acct-busy", "Busy", nodeID, busyPort); err == nil || !strings.Contains(err.Error(), "占用") {
		t.Fatalf("expected busy preferredPort rejection, got: %v", err)
	}

	// 2. Auto-allocated ports skip host-occupied ports (e.g. 17900 occupied -> gets 17901).
	origCheck := checkPortAvailable
	t.Cleanup(func() { checkPortAvailable = origCheck })
	busySet := map[int]bool{dedicatedPortMin: true}
	checkPortAvailable = func(port int) bool { return !busySet[port] }

	l1, err := s.EnsureDedicatedListener("acct-1", "One", nodeID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if l1.Port != dedicatedPortMin+1 {
		t.Fatalf("expected auto-allocator to skip busy port %d and pick %d, got %d", dedicatedPortMin, dedicatedPortMin+1, l1.Port)
	}

	// 3. Updating an existing listener keeps its own already-bound port even when Mihomo holds it.
	busySet[l1.Port] = true
	l1Updated, err := s.EnsureDedicatedListener("acct-1", "One Renamed", nodeID, 0)
	if err != nil {
		t.Fatalf("updating existing listener failed when its own port is active: %v", err)
	}
	if l1Updated.Port != l1.Port || l1Updated.Label != "One Renamed" {
		t.Fatalf("unexpected updated listener: %+v", l1Updated)
	}
}

func TestCheckRunningDetectsListenerChainRuleDriftAndAllowsBackupSources(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	data := `proxies:
  - {name: entry, type: socks5, server: 198.51.100.1, port: 1080}
  - {name: exit, type: socks5, server: 198.51.100.2, port: 1080}
  - {name: alt-entry, type: socks5, server: 198.51.100.3, port: 1080}
`
	if err := s.Import("primary", "", []byte(data), "primary", 0, ""); err != nil {
		t.Fatal(err)
	}
	entryID := s.Sources[0].Nodes[0].ID
	exitID := s.Sources[0].Nodes[1].ID
	altEntryID := s.Sources[0].Nodes[2].ID
	s.Selected = exitID
	s.Chain = []string{entryID, exitID}

	sockPath, err := PrepareSocket(profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cleanupControlSocket(profile) })

	// Write matching config.yaml bound to en0.
	runtimeYAML, err := s.Runtime(profile)
	if err != nil {
		t.Fatal(err)
	}
	boundYAML, err := BindInterface(runtimeYAML, "en0")
	if err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(Dir(profile), "config.yaml")
	if err := Write(cfgPath, boundYAML); err != nil {
		t.Fatal(err)
	}

	// Start a mock Mihomo unix-socket control API matching the running config.
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := protectControlSocket(sockPath); err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/configs":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"mixed-port":     s.Port,
				"interface-name": "en0",
				"unified-delay":  true,
			})
		case "/proxies/" + Group:
			_ = json.NewEncoder(w).Encode(map[string]any{"now": s.Selected})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })

	ctx := context.Background()
	if err := checkRunning(ctx, profile, s); err != nil {
		t.Fatalf("matching running config rejected: %v", err)
	}

	// 1. Adding a dedicated listener must invalidate checkRunning so Start does not skip restart.
	withListener := s
	withListener.Listeners = append([]DedicatedListener(nil), s.Listeners...)
	if _, err := withListener.EnsureDedicatedListener("acct-a", "A", entryID, 0); err != nil {
		t.Fatal(err)
	}
	if err := checkRunning(ctx, profile, withListener); err == nil {
		t.Fatal("checkRunning short-circuited despite Listeners change")
	}

	// 2. Changing Chain while keeping Selected identical must invalidate checkRunning.
	withChangedChain := s
	withChangedChain.Chain = []string{altEntryID, exitID}
	if err := checkRunning(ctx, profile, withChangedChain); err == nil {
		t.Fatal("checkRunning short-circuited despite Chain change")
	}

	// 3. Adding an unused backup source must NOT falsely invalidate a healthy running core.
	withBackup := s
	withBackup.Sources = append([]Source(nil), s.Sources...)
	if err := withBackup.Import("backup", "", []byte(`proxies: [{name: spare, type: socks5, server: 203.0.113.1, port: 1080}]`), "backup", 0, ""); err != nil {
		t.Fatal(err)
	}
	if err := checkRunning(ctx, profile, withBackup); err != nil {
		t.Fatalf("unused backup source falsely invalidated healthy running core: %v", err)
	}

	// 4. Stale on-disk rules (e.g. missing 0.0.0.0/8 REJECT) must invalidate checkRunning.
	staleYAML := strings.Replace(string(boundYAML), "    - IP-CIDR,0.0.0.0/8,REJECT\n", "", 1)
	if staleYAML == string(boundYAML) {
		staleYAML = strings.Replace(string(boundYAML), "- IP-CIDR,0.0.0.0/8,REJECT\n", "", 1)
	}
	if err := Write(cfgPath, []byte(staleYAML)); err != nil {
		t.Fatal(err)
	}
	if err := checkRunning(ctx, profile, s); err == nil {
		t.Fatal("checkRunning accepted stale config.yaml with missing REJECT rule")
	}
}
