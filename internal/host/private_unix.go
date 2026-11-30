//go:build !windows

package host

import (
	"errors"
	"os"
	"syscall"
)

var currentUID = os.Getuid

func checkStatOwner(info os.FileInfo) error {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return errors.New("private record ownership cannot be verified")
	}
	if st.Uid != uint32(currentUID()) {
		return errors.New("private record is not owned by the current user")
	}
	return nil
}

func protectPrivate(path string, dir bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("private record must not be a symbolic link")
	}
	if err := checkStatOwner(info); err != nil {
		return err
	}
	mode := os.FileMode(0600)
	if dir {
		if !info.IsDir() {
			return errors.New("private storage must be a real directory")
		}
		mode = 0700
	} else if !info.Mode().IsRegular() && info.Mode()&os.ModeSocket == 0 {
		return errors.New("private record must be a regular file or local socket")
	}
	return os.Chmod(path, mode)
}

func checkPrivate(_ string, info os.FileInfo) error {
	if err := checkStatOwner(info); err != nil {
		return err
	}
	if info.Mode().Perm()&0077 != 0 {
		return errors.New("private record is accessible to other users")
	}
	return nil
}
