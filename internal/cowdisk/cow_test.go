package cowdisk

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCloneDiskCoW(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "base.raw")
	payload := bytes.Repeat([]byte("ladybox-cow-disk-block-"), 1024)
	if err := os.WriteFile(src, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	dst := filepath.Join(dir, "nested", "clone.raw")
	res, err := CloneDiskCoW(src, dst)
	if err != nil {
		t.Fatalf("CloneDiskCoW: %v", err)
	}
	if res.Bytes != int64(len(payload)) {
		t.Fatalf("bytes = %d, want %d", res.Bytes, len(payload))
	}
	if runtime.GOOS == "darwin" && res.Method != "apfs-clonefile" && res.Method != "copy" {
		t.Fatalf("unexpected darwin clone method %q", res.Method)
	}

	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("cloned content does not match source")
	}

	// Mutating the clone must never mutate the base image.
	if err := os.WriteFile(dst, []byte("mutated-clone"), 0o600); err != nil {
		t.Fatal(err)
	}
	orig, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(orig, payload) {
		t.Fatal("modifying cloned disk mutated source base disk")
	}

	// Cloning onto an existing destination must fail rather than overwrite.
	if _, err := CloneDiskCoW(src, dst); err == nil {
		t.Fatal("expected error when destination already exists")
	}

	// Cloning a symlink must be rejected.
	link := filepath.Join(dir, "base-link.raw")
	if err := os.Symlink(src, link); err != nil {
		t.Fatal(err)
	}
	if _, err := CloneDiskCoW(link, filepath.Join(dir, "from-link.raw")); err == nil {
		t.Fatal("expected error when cloning symlink source")
	}
}
