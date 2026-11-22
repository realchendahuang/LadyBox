package vm

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/lima-vm/lima/v2/pkg/limatype/dirnames"
	"github.com/lima-vm/lima/v2/pkg/limatype/filenames"
	"github.com/lima-vm/lima/v2/pkg/store"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
)

func TestLimaUserDataDisk(t *testing.T) {
	l := newTestLima(t)
	profileDir := t.TempDir()
	gp, err := guestprofile.Create(profileDir, guestprofile.Options{
		Hostname:        "WORK-BOX",
		Username:        "alex",
		BrowserUsername: "web",
		WorkHome:        "/home/alex",
		BrowserHome:     "/home/web",
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = gp
	configPath := filepath.Join(profileDir, "config.json")
	cfgData, _ := json.Marshal(cage.DefaultConfig())
	if err := os.WriteFile(configPath, cfgData, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(cage.ConfigEnv, configPath)

	none := []Mount{}
	ctx := context.Background()
	if err := l.Create(ctx, "work", "template:debian-13", Settings{Mounts: &none}, io.Discard); err != nil {
		t.Fatal(err)
	}
	disk := UserDataDiskName
	if err := l.Edit(ctx, "work", Settings{UserDataDisk: &disk}); err != nil {
		t.Fatal(err)
	}
	inst, err := l.inspect(ctx, "work")
	if err != nil {
		t.Fatal(err)
	}
	if len(inst.Config.AdditionalDisks) != 1 || inst.Config.AdditionalDisks[0].Name != UserDataDiskName {
		t.Fatalf("expected additionalDisks=[%s], got %+v", UserDataDiskName, inst.Config.AdditionalDisks)
	}
	got, err := l.Get(ctx, "work")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.AdditionalDisks, []string{UserDataDiskName}) {
		t.Fatalf("fromLima AdditionalDisks=%v", got.AdditionalDisks)
	}
	var found bool
	for _, step := range inst.Config.Provision {
		if step.Mode == limatype.ProvisionModeSystem && step.Script != nil && strings.Contains(*step.Script, userDataProvisionMarker) {
			found = true
			if !strings.Contains(*step.Script, "/home/alex") || !strings.Contains(*step.Script, "/home/web") {
				t.Fatalf("userdata script missing custom homes: %s", *step.Script)
			}
			if !strings.Contains(*step.Script, "mount -t virtiofs -o rw,relatime") || !strings.Contains(*step.Script, "findmnt -rn -t virtiofs") {
				t.Fatalf("userdata script must preserve and re-mount virtiofs submounts under $WORK_HOME: %s", *step.Script)
			}
		}
	}
	if !found {
		t.Fatal("missing # LIMA_USERDATA_HOME provision script")
	}

	if err := l.ensureAdditionalDisk(ctx, inst, inst.Config.AdditionalDisks[0]); err != nil {
		t.Fatalf("ensureAdditionalDisk initial: %v", err)
	}
	diskDir, err := dirnames.LimaDisksDir()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(diskDir, UserDataDiskName, filenames.DataDisk)); err != nil {
		t.Fatalf("expected sparse userdata disk file: %v", err)
	}

	// Simulate stale lock from deleted/reset VM (e.g., A/B base upgrade).
	inspected, err := store.InspectDisk(UserDataDiskName, inst.Config.AdditionalDisks[0].FSType)
	if err != nil {
		t.Fatal(err)
	}
	staleOwner := filepath.Join(filepath.Dir(inst.Dir), "old-deleted-vm")
	if err := inspected.LockForInstance(staleOwner); err != nil {
		t.Fatal(err)
	}
	if err := l.ensureAdditionalDisk(ctx, inst, inst.Config.AdditionalDisks[0]); err != nil {
		t.Fatalf("ensureAdditionalDisk failed to clear stale lock: %v", err)
	}
	inspectedAfter, err := store.InspectDisk(UserDataDiskName, inst.Config.AdditionalDisks[0].FSType)
	if err != nil {
		t.Fatal(err)
	}
	if inspectedAfter.InstanceDir != "" {
		t.Fatalf("expected stale in_use_by cleared, still %q", inspectedAfter.InstanceDir)
	}
}
