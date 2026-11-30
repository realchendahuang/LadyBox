package vm

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

	// If datadisk is missing while a .restore-bak exists from a crashed restore,
	// ensureAdditionalDisk must refuse to create an empty replacement disk.
	dataDisk := filepath.Join(diskDir, UserDataDiskName, filenames.DataDisk)
	backupDisk := dataDisk + ".restore-bak"
	if err := os.Rename(dataDisk, backupDisk); err != nil {
		t.Fatal(err)
	}
	err = l.ensureAdditionalDisk(ctx, inst, inst.Config.AdditionalDisks[0])
	if err == nil || !strings.Contains(err.Error(), ".restore-bak") {
		t.Fatalf("expected error blocking blank disk creation when .restore-bak exists, got %v", err)
	}
	if _, statErr := os.Stat(dataDisk); !os.IsNotExist(statErr) {
		t.Fatalf("expected no blank datadisk created when .restore-bak exists, stat err=%v", statErr)
	}
}

func TestUserDataScriptLocksBackingMountAndIsolatesPropagation(t *testing.T) {
	script := userDataProvisionScript(UserDataDiskName, nil)
	start := strings.Index(script, "cat > /usr/local/sbin/ws-bind-userdata <<'BIND_SCRIPT'\n")
	if start < 0 {
		t.Fatal("ws-bind-userdata heredoc missing")
	}
	body := script[start+len("cat > /usr/local/sbin/ws-bind-userdata <<'BIND_SCRIPT'\n"):]
	end := strings.Index(body, "\nBIND_SCRIPT\n")
	if end < 0 {
		t.Fatal("ws-bind-userdata heredoc unterminated")
	}
	bindScript := body[:end]

	for _, must := range []string{
		`chown 0:0 "$USERDATA_MOUNT"`,
		`chmod 0700 "$USERDATA_MOUNT"`,
		`mount --make-rprivate "$USERDATA_MOUNT"`,
		`mount --make-rprivate "$WORK_HOME"`,
		`mount --make-rprivate "$BROWSER_HOME"`,
		`if [ -n "${BROWSER_HOME:-}" ] && mountpoint -q "$BROWSER_HOME"`,
		`'--make-private'`,
		`/usr/bin/python3`,
	} {
		if !strings.Contains(bindScript, must) {
			t.Fatalf("ws-bind-userdata missing required hardening %q", must)
		}
	}
	if strings.Contains(bindScript, "printf '%b'") {
		t.Fatalf("ws-bind-userdata must not decode mount paths with %s", "printf '%b'")
	}
	if runtime.GOOS != "windows" {
		if sh, err := exec.LookPath("sh"); err == nil {
			cmd := exec.Command(sh, "-n")
			cmd.Stdin = strings.NewReader(bindScript)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("ws-bind-userdata POSIX sh syntax invalid: %v\n%s", err, out)
			}
		}
		if _, err := exec.LookPath("python3"); err == nil {
			t.Run("py_remount_mounts_nested_and_marks_private", func(t *testing.T) {
				head := "<<'PY_REMOUNT'\n"
				s := strings.Index(bindScript, head)
				if s < 0 {
					t.Fatal("PY_REMOUNT heredoc missing")
				}
				rest := bindScript[s+len(head):]
				e := strings.Index(rest, "\nPY_REMOUNT")
				if e < 0 {
					t.Fatal("PY_REMOUNT heredoc unterminated")
				}
				remountPy := rest[:e]

				td := t.TempDir()
				workHome := filepath.Join(td, "home", "alex")
				alreadyMounted := filepath.Join(workHome, "Workspace")
				parentProj := filepath.Join(workHome, "Projects", "My Code")
				nestedProj := filepath.Join(parentProj, "Sub Repo")
				if err := os.MkdirAll(alreadyMounted, 0o700); err != nil {
					t.Fatal(err)
				}
				vfsList := filepath.Join(td, "vfs.json")
				if err := os.WriteFile(vfsList, []byte("[]"), 0o600); err != nil {
					t.Fatal(err)
				}
				fakeFstab := filepath.Join(td, "fstab")
				fstabContent := strings.Join([]string{
					"tag-ws " + alreadyMounted + " virtiofs rw,nofail 0 0",
					"tag-sub " + strings.ReplaceAll(nestedProj, " ", `\040`) + " virtiofs rw,nofail 0 0",
					"tag-parent " + strings.ReplaceAll(parentProj, " ", `\040`) + " virtiofs rw,nofail 0 0",
				}, "\n") + "\n"
				if err := os.WriteFile(fakeFstab, []byte(fstabContent), 0o600); err != nil {
					t.Fatal(err)
				}
				fakeMI := filepath.Join(td, "mountinfo")
				miContent := "10 1 0:40 / " + alreadyMounted + " rw,relatime - virtiofs tag-ws rw\n"
				if err := os.WriteFile(fakeMI, []byte(miContent), 0o600); err != nil {
					t.Fatal(err)
				}
				logPath := filepath.Join(td, "mount.log")
				mountStub := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + logPath + "\n"
				if err := os.WriteFile(filepath.Join(td, "mount"), []byte(mountStub), 0o755); err != nil {
					t.Fatal(err)
				}

				patched := strings.ReplaceAll(remountPy, "/etc/fstab", fakeFstab)
				patched = strings.ReplaceAll(patched, "/proc/self/mountinfo", fakeMI)
				cmd := exec.Command("python3", "-c", patched, workHome, vfsList, "0", "0")
				cmd.Env = append(os.Environ(), "PATH="+td+":"+os.Getenv("PATH"))
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("PY_REMOUNT failed: %v\n%s", err, out)
				}
				raw, err := os.ReadFile(logPath)
				if err != nil {
					t.Fatal(err)
				}
				got := strings.Split(strings.TrimSpace(string(raw)), "\n")
				want := []string{
					"-t virtiofs -o rw,relatime tag-parent " + parentProj,
					"--make-private " + parentProj,
					"-t virtiofs -o rw,relatime tag-sub " + nestedProj,
					"--make-private " + nestedProj,
				}
				if !slices.Equal(got, want) {
					t.Fatalf("PY_REMOUNT mount ops mismatch:\ngot =%q\nwant=%q", got, want)
				}
			})
		}
	}
}
