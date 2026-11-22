//go:build darwin

package cowdisk

import (
	"errors"
	"syscall"

	"golang.org/x/sys/unix"
)

func cloneDiskPlatform(src, dst string) (string, bool, error) {
	err := unix.Clonefile(src, dst, 0)
	if err == nil {
		return "apfs-clonefile", true, nil
	}
	if errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) {
		return "", false, nil
	}
	return "apfs-clonefile", true, err
}
