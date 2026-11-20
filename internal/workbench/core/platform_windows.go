//go:build windows

package core

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

// LockController acquires an exclusive non-blocking file lock on f.
func LockController(f *os.File) error {
	return windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, new(windows.Overlapped))
}

// UnlockController releases the exclusive file lock held on f.
func UnlockController(f *os.File) error {
	return windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, new(windows.Overlapped))
}

// ControllerLockContended reports whether err indicates the lock is already held.
func ControllerLockContended(err error) bool {
	return errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}

// ProcessExists reports whether pid refers to a live OS process.
func ProcessExists(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return !errors.Is(err, windows.ERROR_INVALID_PARAMETER) && !errors.Is(err, windows.ERROR_ACCESS_DENIED)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	var code uint32
	return windows.GetExitCodeProcess(h, &code) != nil || code == 259
}

// TerminateLegacy rejects taking over unverified legacy controllers on Windows.
func TerminateLegacy(int) error {
	return errors.New("Windows 不支持接管未验证的旧版后台")
}

// DetachController detaches cmd into a hidden new process group on Windows.
func DetachController(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW}
}

// SSHExecutable returns the bundled or Windows-system OpenSSH binary path.
func SSHExecutable() string {
	exe, _ := os.Executable()
	bundled := filepath.Join(filepath.Dir(exe), "runtime", "openssh", "ssh.exe")
	if st, err := os.Stat(bundled); err == nil && st.Mode().IsRegular() {
		return bundled
	}
	return filepath.Join(os.Getenv("SystemRoot"), "System32", "OpenSSH", "ssh.exe")
}

// SSHEnvironment returns the minimal sanitized environment passed to SSH child processes.
func SSHEnvironment() []string {
	return []string{
		"SystemRoot=" + os.Getenv("SystemRoot"),
		"WINDIR=" + os.Getenv("WINDIR"),
		"ProgramData=" + os.Getenv("ProgramData"),
		"TEMP=" + os.TempDir(),
		"TMP=" + os.TempDir(),
		"PATH=" + filepath.Dir(SSHExecutable()),
		"LANG=C",
		"LC_ALL=C",
		"TERM=xterm-256color",
	}
}

// DefaultKeyboard returns the platform default keyboard mode.
func DefaultKeyboard() string {
	return "native"
}
