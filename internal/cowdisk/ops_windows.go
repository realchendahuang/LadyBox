//go:build windows

package cowdisk

import (
	"os"
	"strings"

	"golang.org/x/sys/windows"
)

func setSparseFile(f *os.File) error {
	var n uint32
	return windows.DeviceIoControl(windows.Handle(f.Fd()), windows.FSCTL_SET_SPARSE, nil, 0, nil, 0, &n, nil)
}

// SyncDir is a no-op on Windows where AtomicReplace uses MOVEFILE_WRITE_THROUGH.
func SyncDir(string) error { return nil }

// AtomicReplace atomically replaces dst with src on Windows using MoveFileExW
// with MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH.
func AtomicReplace(src, dst string) error {
	s, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	d, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(s, d, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

// AllocatedBytes reports the logical file size on Windows (safe upper bound for
// space preflight when compressed/sparse block accounting is unavailable).
func AllocatedBytes(path string) (int64, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// SameVolume reports whether two existing paths reside on the same Windows volume.
func SameVolume(a, b string) (bool, error) {
	pa, err := windows.UTF16PtrFromString(a)
	if err != nil {
		return false, err
	}
	pb, err := windows.UTF16PtrFromString(b)
	if err != nil {
		return false, err
	}
	var va, vb [32768]uint16
	if err := windows.GetVolumePathName(pa, &va[0], uint32(len(va))); err != nil {
		return false, err
	}
	if err := windows.GetVolumePathName(pb, &vb[0], uint32(len(vb))); err != nil {
		return false, err
	}
	return strings.EqualFold(windows.UTF16ToString(va[:]), windows.UTF16ToString(vb[:])), nil
}
