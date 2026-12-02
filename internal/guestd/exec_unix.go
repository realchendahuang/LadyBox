package guestd

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func configureExecProcessGroup(cmd *exec.Cmd) {
	configureExecProcessGroupWithCred(cmd, nil)
}

func configureExecProcessGroupWithCred(cmd *exec.Cmd, cred *syscall.Credential) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:    true,
		Credential: cred,
	}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		pid := cmd.Process.Pid
		if pid <= 0 {
			return nil
		}
		err := syscall.Kill(-pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = 2 * time.Second
}
