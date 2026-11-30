//go:build darwin

package clipboardfiles

import (
	"archive/tar"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestApplyQuarantineAndArchiveReadTagFilesOnDarwin(t *testing.T) {
	var wire bytes.Buffer
	tw := tar.NewWriter(&wire)
	body := []byte("#!/bin/sh\necho hi\n")
	if err := tw.WriteHeader(&tar.Header{Name: "script.sh", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}

	paths, err := read(bytes.NewReader(wire.Bytes()), func() (string, error) { return t.TempDir(), nil })
	if err != nil || len(paths) != 1 {
		t.Fatalf("read failed: paths=%v err=%v", paths, err)
	}

	info, err := os.Lstat(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected stripped mode 0600, got %#o", info.Mode().Perm())
	}

	buf := make([]byte, 256)
	n, err := unix.Getxattr(paths[0], quarantineAttrName, buf)
	if err != nil {
		t.Fatalf("expected %s xattr on extracted file: %v", quarantineAttrName, err)
	}
	val := string(buf[:n])
	if !strings.HasPrefix(val, "0081;") || !strings.Contains(val, ";LadyBox;") {
		t.Fatalf("unexpected quarantine value: %q", val)
	}

	// Symlinks must be refused by ApplyQuarantine.
	link := filepath.Join(t.TempDir(), "link.txt")
	if err := os.Symlink(paths[0], link); err != nil {
		t.Fatal(err)
	}
	if err := ApplyQuarantine(link); err == nil {
		t.Fatal("ApplyQuarantine accepted symlink")
	}
}
