//go:build !windows

package core

import (
	"errors"
	"os"
	"os/exec"
	"runtime"
	"syscall"
)

// LockController acquires an exclusive non-blocking flock on f.
func LockController(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}

// UnlockController releases the flock held on f.
func UnlockController(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
}

// ControllerLockContended reports whether err indicates the lock is already held.
func ControllerLockContended(err error) bool {
	return errors.Is(err, syscall.EWOULDBLOCK)
}

// ProcessExists reports whether pid refers to a live OS process.
func ProcessExists(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || err != syscall.ESRCH
}

// TerminateLegacy sends SIGTERM to a legacy controller process.
func TerminateLegacy(pid int) error {
	return syscall.Kill(pid, syscall.SIGTERM)
}

// DetachController detaches cmd into its own session so it survives launcher exit.
func DetachController(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

// SSHExecutable returns the platform OpenSSH binary path.
func SSHExecutable() string {
	return "/usr/bin/ssh"
}

// SSHEnvironment returns the minimal sanitized environment passed to SSH child processes.
func SSHEnvironment() []string {
	return []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=C", "LC_ALL=C", "TERM=xterm-256color"}
}

// DefaultKeyboard returns the platform default keyboard mode.
func DefaultKeyboard() string {
	if runtime.GOOS == "darwin" {
		return "mac"
	}
	return "native"
}
