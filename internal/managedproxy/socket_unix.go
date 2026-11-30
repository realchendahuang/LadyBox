//go:build !windows

package managedproxy

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

var currentUID = os.Getuid

// macOS's per-user TMPDIR often exceeds AF_UNIX's 104-byte sun_path limit.
func socketTempDir() string { return "/tmp" }

func verifyUnixOwner(info os.FileInfo) error {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return errors.New("proxy control socket ownership cannot be verified")
	}
	if st.Uid != uint32(currentUID()) {
		return errors.New("proxy control socket is not owned by the current user")
	}
	return nil
}

func verifyPrivateSocketDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("proxy control socket directory must be a real directory")
	}
	if err := verifyUnixOwner(info); err != nil {
		return err
	}
	if info.Mode().Perm() != 0o700 {
		return errors.New("proxy control socket directory permissions must be 0700")
	}
	return nil
}

func verifySocketOwnerAndType(sockPath string) error {
	info, err := os.Lstat(sockPath)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("proxy control socket must not be a symbolic link")
	}
	if info.Mode()&os.ModeSocket == 0 {
		return errors.New("proxy control endpoint must be a unix domain socket")
	}
	return verifyUnixOwner(info)
}

func verifyControlSocket(sockPath string) error {
	if err := verifyPrivateSocketDir(filepath.Dir(sockPath)); err != nil {
		return err
	}
	info, err := os.Lstat(sockPath)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("proxy control socket must not be a symbolic link")
	}
	if info.Mode()&os.ModeSocket == 0 {
		return errors.New("proxy control endpoint must be a unix domain socket")
	}
	if err := verifyUnixOwner(info); err != nil {
		return err
	}
	if info.Mode().Perm() != 0o600 {
		return errors.New("proxy control socket permissions must be 0600")
	}
	return nil
}
