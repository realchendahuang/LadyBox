package cowdisk

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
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
	if res.Method != "apfs-clonefile" && res.Method != "sparse-copy" {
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

func TestCloneDiskSparsePreservesHolesAndSize(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "sparse.raw")
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	const logicalSize = 64 << 20 // 64 MiB logical (exceeds APFS sparse threshold), <128 KiB real data
	if _, err := f.Write([]byte("HEAD")); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("MIDDLE"), 32<<20); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Truncate(logicalSize); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	dst := filepath.Join(dir, "clone.raw")
	res, err := CloneDiskSparseContext(context.Background(), src, dst)
	if err != nil {
		t.Fatalf("CloneDiskSparseContext: %v", err)
	}
	if res.Method != "sparse-copy" || res.Bytes != logicalSize {
		t.Fatalf("unexpected sparse result: %+v", res)
	}
	info, err := os.Stat(dst)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() != logicalSize {
		t.Fatalf("logical size = %d, want %d", info.Size(), logicalSize)
	}
	// Verify actual content at head, middle, and trailing zero hole.
	out, err := os.Open(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	buf := make([]byte, 6)
	if _, err := out.ReadAt(buf[:4], 0); err != nil || string(buf[:4]) != "HEAD" {
		t.Fatalf("head = %q err=%v", buf[:4], err)
	}
	if _, err := out.ReadAt(buf, 32<<20); err != nil || string(buf) != "MIDDLE" {
		t.Fatalf("middle = %q err=%v", buf, err)
	}
	tail := make([]byte, 64)
	if _, err := out.ReadAt(tail, logicalSize-64); err != nil || !bytes.Equal(tail, make([]byte, 64)) {
		t.Fatalf("tail not zeroed: err=%v", err)
	}
	// On APFS sparse-capable filesystems, allocated blocks must stay far smaller than 64 MiB.
	alloc, err := AllocatedBytes(dst)
	if err != nil {
		t.Fatal(err)
	}
	if alloc >= 4<<20 {
		t.Fatalf("expected sparse allocation << 64 MiB, got %d bytes", alloc)
	}
}

func TestCloneDiskSparseRespectsCancel(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.raw")
	if err := os.WriteFile(src, bytes.Repeat([]byte("a"), 4096), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dst := filepath.Join(dir, "dst.raw")
	if _, err := CloneDiskSparseContext(ctx, src, dst); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled clone must not leave dst file, stat err=%v", err)
	}
}

func TestIsQCOW2AndAtomicReplace(t *testing.T) {
	dir := t.TempDir()
	qcow := filepath.Join(dir, "disk.qcow2")
	if err := os.WriteFile(qcow, append([]byte{'Q', 'F', 'I', 0xfb}, make([]byte, 64)...), 0o600); err != nil {
		t.Fatal(err)
	}
	raw := filepath.Join(dir, "disk.raw")
	if err := os.WriteFile(raw, []byte("plain-ext4-image"), 0o600); err != nil {
		t.Fatal(err)
	}
	if ok, err := IsQCOW2(qcow); err != nil || !ok {
		t.Fatalf("IsQCOW2(qcow) = (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := IsQCOW2(raw); err != nil || ok {
		t.Fatalf("IsQCOW2(raw) = (%v, %v), want (false, nil)", ok, err)
	}

	staging := filepath.Join(dir, "disk.raw.tmp")
	if err := os.WriteFile(staging, []byte("restored-image"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := AtomicReplace(staging, raw); err != nil {
		t.Fatalf("AtomicReplace: %v", err)
	}
	got, err := os.ReadFile(raw)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "restored-image" {
		t.Fatalf("replaced content = %q", string(got))
	}
}

func TestCloneFilesBatchContext(t *testing.T) {
	dir := t.TempDir()
	srcDir := filepath.Join(dir, "src")
	dstDir := filepath.Join(dir, "dst")
	_ = os.MkdirAll(filepath.Join(srcDir, "kernel"), 0o700)

	files := map[string][]byte{
		"disk":              bytes.Repeat([]byte("D"), 8192),
		"vz-efi":            []byte("EFI-VARS-PAYLOAD"),
		"kernel/vmlinuz":    bytes.Repeat([]byte("K"), 4096),
		"kernel/initrd.img": bytes.Repeat([]byte("I"), 2048),
		"kernel/boot.json":  []byte(`{"kernel_version":"6.12"}`),
	}
	var pairs [][2]string
	for rel, content := range files {
		sp := filepath.Join(srcDir, rel)
		dp := filepath.Join(dstDir, rel)
		if err := os.WriteFile(sp, content, 0o600); err != nil {
			t.Fatal(err)
		}
		pairs = append(pairs, [2]string{sp, dp})
	}

	if err := CloneFilesBatchContext(context.Background(), pairs); err != nil {
		t.Fatalf("CloneFilesBatchContext: %v", err)
	}
	for rel, want := range files {
		got, err := os.ReadFile(filepath.Join(dstDir, rel))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("cloned %s mismatch: err=%v", rel, err)
		}
	}
}
