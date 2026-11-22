package cowdisk

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// CloneResult reports how a disk image was cloned onto the target path.
type CloneResult struct {
	Method string
	Bytes  int64
}

// CloneDiskCoW clones a regular disk image from src to dst using the host
// filesystem's copy-on-write primitive when available (APFS clonefile on macOS,
// FICLONE reflink on Linux Btrfs/XFS), falling back atomically to a bounded
// regular file copy across filesystems or unsupported OSes.
// Both src and dst must be regular non-symlink paths; dst must not already exist.
func CloneDiskCoW(src, dst string) (CloneResult, error) {
	if src == "" || dst == "" {
		return CloneResult{}, errors.New("source and destination disk paths are required")
	}
	info, err := os.Lstat(src)
	if err != nil {
		return CloneResult{}, err
	}
	if !info.Mode().IsRegular() {
		return CloneResult{}, fmt.Errorf("source disk %q is not a regular file", src)
	}
	if _, err := os.Lstat(dst); err == nil {
		return CloneResult{}, fmt.Errorf("destination disk %q already exists", dst)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return CloneResult{}, err
	}

	if method, ok, err := cloneDiskPlatform(src, dst); ok {
		if err != nil {
			return CloneResult{}, err
		}
		_ = os.Chmod(dst, 0o600)
		return CloneResult{Method: method, Bytes: info.Size()}, nil
	}

	// Atomic fallback copy when CoW is unsupported (e.g. cross-device or NTFS).
	in, err := os.Open(src)
	if err != nil {
		return CloneResult{}, err
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".cow-disk-*")
	if err != nil {
		return CloneResult{}, err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return CloneResult{}, err
	}
	n, err := io.Copy(tmp, in)
	if err != nil {
		_ = tmp.Close()
		return CloneResult{}, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return CloneResult{}, err
	}
	if err := tmp.Close(); err != nil {
		return CloneResult{}, err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return CloneResult{}, err
	}
	cleanup = false
	return CloneResult{Method: "copy", Bytes: n}, nil
}
