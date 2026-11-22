package managedproxy

import (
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
	}
	if err := yaml.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Listeners) != 2 {
		t.Fatalf("expected 2 dedicated listeners in Mihomo YAML, got %d", len(parsed.Listeners))
	}
	for _, l := range parsed.Listeners {
		if l.Listen != "127.0.0.1" || l.UDP || l.Type != "mixed" || len(l.Users) != 1 || l.Users[0].Username != "cage" {
			t.Fatalf("listener violated isolation contract: %+v", l)
		}
	}

	// If local bundled mihomo binary exists, run `mihomo -t` against the generated YAML!
	mihomoBin := filepath.Join("..", "..", "_output", "proxy-core", "mihomo")
	if st, err := os.Stat(mihomoBin); err == nil && !st.IsDir() {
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
