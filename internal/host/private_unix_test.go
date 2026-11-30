//go:build !windows

package host

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type fakeUnixFileInfo struct {
	name string
	mode os.FileMode
	sys  any
}

func (f fakeUnixFileInfo) Name() string       { return f.name }
func (f fakeUnixFileInfo) Size() int64        { return 0 }
func (f fakeUnixFileInfo) Mode() os.FileMode  { return f.mode }
func (f fakeUnixFileInfo) ModTime() time.Time { return time.Time{} }
func (f fakeUnixFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeUnixFileInfo) Sys() any           { return f.sys }

func TestCheckPrivateRejectsNonOwnerAndUnverifiableOwner(t *testing.T) {
	uid := uint32(os.Getuid())

	// Owned by current user with 0600 passes.
	okInfo := fakeUnixFileInfo{name: "secret", mode: 0o600, sys: &syscall.Stat_t{Uid: uid}}
	if err := checkPrivate("/tmp/secret", okInfo); err != nil {
		t.Fatalf("expected current-user 0600 file to pass, got: %v", err)
	}

	// Owned by another user MUST fail even when permissions are 0600.
	otherInfo := fakeUnixFileInfo{name: "secret", mode: 0o600, sys: &syscall.Stat_t{Uid: uid + 1}}
	if err := checkPrivate("/tmp/secret", otherInfo); err == nil || !strings.Contains(err.Error(), "not owned") {
		t.Fatalf("expected non-owner rejection, got: %v", err)
	}

	// Missing stat payload must fail closed.
	noSysInfo := fakeUnixFileInfo{name: "secret", mode: 0o600, sys: nil}
	if err := checkPrivate("/tmp/secret", noSysInfo); err == nil {
		t.Fatal("expected nil Sys() to fail closed")
	}

	// Group/other permissions must still be rejected for owner.
	wideInfo := fakeUnixFileInfo{name: "secret", mode: 0o640, sys: &syscall.Stat_t{Uid: uid}}
	if err := checkPrivate("/tmp/secret", wideInfo); err == nil || !strings.Contains(err.Error(), "accessible to other users") {
		t.Fatalf("expected mode rejection, got: %v", err)
	}
}

func TestPrivateFileAndDirRejectMismatchedOwnerAndSymlinks(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "priv")
	if err := EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "record.json")
	if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Symlink must be rejected by both CheckPrivateFile and ProtectFile without touching target.
	target := filepath.Join(dir, "target.json")
	if err := os.WriteFile(target, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := CheckPrivateFile(link); err == nil {
		t.Fatal("CheckPrivateFile accepted symlink")
	}
	if err := ProtectFile(link); err == nil {
		t.Fatal("ProtectFile accepted symlink")
	}
	if info, err := os.Stat(target); err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("ProtectFile followed symlink and modified target mode: perm=%o err=%v", info.Mode().Perm(), err)
	}

	// Simulate file/dir belonging to a different UID by overriding currentUID.
	origUID := currentUID
	currentUID = func() int { return origUID() + 1 }
	t.Cleanup(func() { currentUID = origUID })

	if err := CheckPrivateFile(file); err == nil || !strings.Contains(err.Error(), "not owned") {
		t.Fatalf("CheckPrivateFile did not reject mismatched UID: %v", err)
	}
	if err := ProtectFile(file); err == nil || !strings.Contains(err.Error(), "not owned") {
		t.Fatalf("ProtectFile did not reject mismatched UID: %v", err)
	}
	if err := EnsurePrivateDir(dir); err == nil || !strings.Contains(err.Error(), "not owned") {
		t.Fatalf("EnsurePrivateDir did not reject mismatched UID: %v", err)
	}
}
