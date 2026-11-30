//go:build windows

package guestd

import (
	"os/exec"
	"time"
)

func configureExecProcessGroup(cmd *exec.Cmd) {
	cmd.WaitDelay = 2 * time.Second
}
