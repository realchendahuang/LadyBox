//go:build linux

package cowdisk

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

func cloneDiskPlatform(src, dst string) (string, bool, error) {
	in, err := os.Open(src)
	if err != nil {
		return "reflink", true, err
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".reflink-*")
	if err != nil {
		return "reflink", true, err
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
		return "reflink", true, err
	}
	err = unix.IoctlFileClone(int(tmp.Fd()), int(in.Fd()))
	if err != nil {
		_ = tmp.Close()
		if errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOSYS) {
			return "", false, nil
		}
		return "reflink", true, err
	}
	if err := tmp.Close(); err != nil {
		return "reflink", true, err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return "reflink", true, err
	}
	cleanup = false
	return "reflink", true, nil
}
