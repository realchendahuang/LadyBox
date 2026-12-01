package vm

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/vzengine"
)

func createStubInstance(t *testing.T, home, name string, mounts []Mount) string {
	t.Helper()
	dir := filepath.Join(home, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &vzengine.InstanceConfig{
		Name:   name,
		CPUs:   2,
		Mounts: mounts,
	}
	if err := vzengine.SaveInstanceConfig(dir, cfg); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestMoveOld(t *testing.T) {
	ctx := context.Background()
	old := filepath.Join(t.TempDir(), "old")
	proj := t.TempDir()
	mounts := []Mount{{Location: proj, MountPoint: proj, Writable: true}}
	dir := createStubInstance(t, old, "agent-vm-p-12345678", mounts)
	createStubInstance(t, old, "other", nil)

	for _, f := range []string{"ha.sock", "stale.pid", "x.tmp", "protected", "vz-identifier"} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	found, err := FindOld(old, "agent-vm-")
	if err != nil || len(found) != 1 || found[0].Name != "agent-vm-p-12345678" || found[0].Running {
		t.Fatalf("FindOld: %+v %v", found, err)
	}

	now := filepath.Join(t.TempDir(), "lima")
	if err := MoveOld(ctx, old, now, "agent-vm-p-12345678", "p-12345678"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Error("left in the old home")
	}
	moved := filepath.Join(now, "p-12345678")
	for _, f := range []string{"ha.sock", "stale.pid", "x.tmp", "protected"} {
		if _, err := os.Stat(filepath.Join(moved, f)); err == nil {
			t.Errorf("%s was moved", f)
		}
	}
	if b, err := os.ReadFile(filepath.Join(moved, "vz-identifier")); err != nil || len(b) != 0 {
		t.Errorf("vz-identifier: %q %v", b, err)
	}
	if _, err := os.Stat(filepath.Join(old, "other")); err != nil {
		t.Error("a VM that is not agent-vm's was touched")
	}

	l2, err := NewLima(now, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	inst, err := l2.Get(ctx, "p-12345678")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Status != Stopped || len(inst.Mounts) != 1 || inst.Mounts[0].Location != proj {
		t.Fatalf("moved instance unexpected: %+v", inst)
	}
}
