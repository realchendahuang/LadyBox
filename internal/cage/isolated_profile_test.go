package cage

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

func TestProvisionIsolatedProfileAllocatesIndependentIdentityPortAndCoWImage(t *testing.T) {
	primary := t.TempDir()
	store, err := managedproxy.Load(primary)
	if err != nil {
		t.Fatal(err)
	}
	yamlSrc := `proxies:
  - {name: us-home-1, type: socks5, server: 198.51.100.10, port: 1080, password: p1}
  - {name: uk-home-2, type: socks5, server: 198.51.100.20, port: 1080, password: p2}
`
	if err := store.Import("home", "", []byte(yamlSrc), "home", 0, ""); err != nil {
		t.Fatal(err)
	}
	node1 := store.Sources[0].Nodes[0].ID
	node2 := store.Sources[0].Nodes[1].ID
	store.Selected = node1
	if err := store.Save(primary); err != nil {
		t.Fatal(err)
	}

	// Create a synthetic base image file to exercise real CoW cloning.
	baseImg := filepath.Join(t.TempDir(), "debian-13-prebaked.qcow2")
	if err := os.WriteFile(baseImg, make([]byte, 64<<10), 0o600); err != nil {
		t.Fatal(err)
	}

	target1 := filepath.Join(t.TempDir(), "acct-1")
	target2 := filepath.Join(t.TempDir(), "acct-2")

	res1, err := ProvisionIsolatedProfile(IsolatedProfileOptions{
		PrimaryProfileDir: primary,
		TargetProfileDir:  target1,
		ListenerID:        "acct-us",
		Label:             "US Work",
		NodeID:            node1,
		Timezone:          "America/New_York",
		Locale:            "en_US.UTF-8",
		BrowserLanguage:   "en-US",
		BaseImageSrc:      baseImg,
	})
	if err != nil {
		t.Fatal(err)
	}
	res2, err := ProvisionIsolatedProfile(IsolatedProfileOptions{
		PrimaryProfileDir: primary,
		TargetProfileDir:  target2,
		ListenerID:        "acct-uk",
		Label:             "UK Work",
		NodeID:            node2,
		Timezone:          "Europe/London",
		Locale:            "en_GB.UTF-8",
		BrowserLanguage:   "en-GB",
		BaseImageSrc:      baseImg,
	})
	if err != nil {
		t.Fatal(err)
	}

	if res1.Listener.Port == res2.Listener.Port {
		t.Fatalf("expected distinct dedicated ports, both got %d", res1.Listener.Port)
	}
	if res1.GuestProfile.Hostname == res2.GuestProfile.Hostname && res1.GuestProfile.ExtensionSuffix == res2.GuestProfile.ExtensionSuffix {
		t.Fatalf("expected independent guest identities across isolated profiles")
	}
	if res1.BaseImage == nil || res1.BaseImage.Bytes != 64<<10 {
		t.Fatalf("unexpected CoW clone result: %+v", res1.BaseImage)
	}
	if runtime.GOOS == "darwin" && res1.BaseImage.Method != "apfs-clonefile" && res1.BaseImage.Method != "copy" {
		t.Fatalf("unexpected clone method on darwin: %q", res1.BaseImage.Method)
	}

	loadedCfg, err := Load(res2.ConfigPath)
	if err != nil {
		t.Fatalf("isolated profile config failed validation: %v", err)
	}
	if loadedCfg.FakeIP || loadedCfg.ProxyURL != res2.Listener.Endpoint() || loadedCfg.Timezone != "Europe/London" {
		t.Fatalf("unexpected isolated config: %+v", loadedCfg)
	}
	if err := host.CheckPrivateFile(res2.ConfigPath); err != nil {
		t.Fatalf("isolated profile config.json is not private: %v", err)
	}
	if tmps, _ := filepath.Glob(filepath.Join(target2, ".config-*")); len(tmps) != 0 {
		t.Fatalf("leftover atomic write temp files: %v", tmps)
	}
}
