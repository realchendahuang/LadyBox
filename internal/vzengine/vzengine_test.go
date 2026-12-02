//go:build darwin

package vzengine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLegacyLimaYAMLMigrationPreservesExistingInstance(t *testing.T) {
	dir := t.TempDir()
	instDir := filepath.Join(dir, "ladybox-test")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacyYAML := `arch: aarch64
cpus: 6
memory: 8GiB
disk: 100GiB
mountType: virtiofs
timezone: America/Los_Angeles
ssh:
  localPort: 54321
user:
  name: devuser
  home: /home/devuser
mounts:
  - location: /tmp/project-a
    mountPoint: /home/devuser/Projects/project-a
    writable: true
additionalDisks:
  - name: userdata-1234abcd
guestIdentity:
  hostname: LAT5450-A7K2M9
  uuid: 11111111-2222-3333-4444-555555555555
  macAddress: 02:11:22:33:44:55
  gatewayMacAddress: 02:aa:bb:cc:dd:ee
`
	if err := os.WriteFile(filepath.Join(instDir, LegacyLimaYAML), []byte(legacyYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := LoadInstanceConfig(instDir)
	if err != nil {
		t.Fatalf("LoadInstanceConfig legacy migration failed: %v", err)
	}
	if cfg.CPUs != 6 || cfg.MemoryBytes != 8<<30 || cfg.DiskBytes != 100<<30 {
		t.Fatalf("unexpected migrated resources: cpus=%d mem=%d disk=%d", cfg.CPUs, cfg.MemoryBytes, cfg.DiskBytes)
	}
	if cfg.WorkUser != "devuser" || cfg.WorkHome != "/home/devuser" || cfg.Timezone != "America/Los_Angeles" {
		t.Fatalf("unexpected migrated user/tz: %+v", cfg)
	}
	if len(cfg.Mounts) != 1 || cfg.Mounts[0].Location != "/tmp/project-a" || !cfg.Mounts[0].Writable {
		t.Fatalf("unexpected migrated mounts: %+v", cfg.Mounts)
	}
	if len(cfg.AdditionalDisks) != 1 || cfg.AdditionalDisks[0] != "userdata-1234abcd" {
		t.Fatalf("unexpected migrated additionalDisks: %+v", cfg.AdditionalDisks)
	}
	if cfg.GuestIdentity == nil || cfg.GuestIdentity.Hostname != "LAT5450-A7K2M9" || cfg.GuestIdentity.MACAddress != "02:11:22:33:44:55" {
		t.Fatalf("unexpected migrated guest identity: %+v", cfg.GuestIdentity)
	}
	if !cfg.Rosetta || !cfg.FastSuspend || !cfg.DirectKernel {
		t.Fatalf("expected macOS native optimizations enabled by default after migration")
	}
	// Verify vz.json was written cleanly.
	if _, err := os.Stat(filepath.Join(instDir, ConfigFile)); err != nil {
		t.Fatalf("expected vz.json created during migration: %v", err)
	}
}

func TestCIDataISOAndSSHKeyGeneration(t *testing.T) {
	home := t.TempDir()
	instDir := filepath.Join(home, "inst1")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &InstanceConfig{
		Name:            "inst1",
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		Timezone:        "America/New_York",
		AdditionalDisks: []string{"userdata-deadbeef"},
		Rosetta:         true,
		FastSuspend:     true,
		DirectKernel:    true,
	}
	cfg.normalize("inst1")

	if err := BuildCIDataISO(instDir, home, cfg, ""); err != nil {
		t.Fatalf("BuildCIDataISO failed: %v", err)
	}
	isoInfo, err := os.Stat(filepath.Join(instDir, CIDataISO))
	if err != nil || isoInfo.Size() == 0 {
		t.Fatalf("expected non-empty cidata.iso, got err=%v", err)
	}
	sshCfg, err := WriteSSHConfig(instDir, home, "dev", 22222)
	if err != nil {
		t.Fatalf("WriteSSHConfig failed: %v", err)
	}
	raw, err := os.ReadFile(sshCfg)
	if err != nil || !strings.Contains(string(raw), "Port 22222") {
		t.Fatalf("unexpected ssh.config: %s", string(raw))
	}
}

func TestMountTagCompatibility(t *testing.T) {
	tag := MountTag("/Users/test/project", "/home/dev/Projects/project")
	if !strings.HasPrefix(tag, "lima-") || len(tag) != len("lima-")+16 {
		t.Fatalf("unexpected mount tag %q", tag)
	}
}

func TestAccountGuestIPAllocation(t *testing.T) {
	ip0, err := AccountGuestIP(0)
	if err != nil || ip0.String() != "192.168.105.100" {
		t.Fatalf("slot 0: %v %v", ip0, err)
	}
	ip5, err := AccountGuestIP(5)
	if err != nil || ip5.String() != "192.168.105.105" {
		t.Fatalf("slot 5: %v %v", ip5, err)
	}
	if _, err := AccountGuestIP(200); err == nil {
		t.Fatalf("expected out-of-range slot error")
	}
}

func TestEngineListAndInspect(t *testing.T) {
	home := t.TempDir()
	eng := NewEngine(home, home)
	instDir := filepath.Join(home, "vm-a")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SaveInstanceConfig(instDir, &InstanceConfig{Name: "vm-a", CPUs: 4, MemoryBytes: 4 << 30}); err != nil {
		t.Fatal(err)
	}
	list, err := eng.List(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "vm-a" || list[0].Status != "Stopped" {
		t.Fatalf("unexpected List result: %+v err=%v", list, err)
	}
}

func TestResolveImageCacheDir(t *testing.T) {
	home := filepath.Join(t.TempDir(), "lima")

	t.Run("default_ignores_legacy_lima_cache_home", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", "")
		t.Setenv("CAGE_LIMA_CACHE_DIR", "")
		t.Setenv("LIMA_CACHE_HOME", "/should/not/be/used")
		if got, want := resolveImageCacheDir(home), filepath.Join(home, "_cache"); got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})

	t.Run("falls_back_to_cage_lima_cache_dir", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", "")
		t.Setenv("CAGE_LIMA_CACHE_DIR", " /custom/legacy-cache ")
		if got, want := resolveImageCacheDir(home), "/custom/legacy-cache"; got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})

	t.Run("ladybox_image_cache_dir_takes_precedence", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", " /custom/ladybox-cache ")
		t.Setenv("CAGE_LIMA_CACHE_DIR", "/custom/legacy-cache")
		if got, want := resolveImageCacheDir(home), "/custom/ladybox-cache"; got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})
}
