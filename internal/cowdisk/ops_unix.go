//go:build !windows

package cowdisk

import (
	"os"
	"path/filepath"
	"syscall"
)

func setSparseFile(*os.File) error { return nil }

// SyncDir flushes directory entry mutations to durable storage.
func SyncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// AtomicReplace replaces dst with src in the same directory and syncs the
// parent directory so no window exists where dst is absent.
func AtomicReplace(src, dst string) error {
	if err := os.Rename(src, dst); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(dst))
}

// AllocatedBytes reports the actual on-disk bytes allocated to path, falling
// back to its logical size when block accounting is unavailable.
func AllocatedBytes(path string) (int64, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Blocks > 0 {
		return st.Blocks * 512, nil
	}
	return info.Size(), nil
}

// SameVolume reports whether two existing filesystem paths reside on the same
// underlying device.
func SameVolume(a, b string) (bool, error) {
	ia, err := os.Stat(a)
	if err != nil {
		return false, err
	}
	ib, err := os.Stat(b)
	if err != nil {
		return false, err
	}
	sa, okA := ia.Sys().(*syscall.Stat_t)
	sb, okB := ib.Sys().(*syscall.Stat_t)
	if !okA || !okB {
		return false, nil
	}
	return sa.Dev == sb.Dev, nil
}
