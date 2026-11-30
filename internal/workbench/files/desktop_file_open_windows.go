//go:build windows

package files

import (
	"os/exec"
	"syscall"
)

func applyWindowsRevealCmdLine(cmd *exec.Cmd, cmdLine string) {
	if cmd == nil || cmdLine == "" {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CmdLine = cmdLine
}
