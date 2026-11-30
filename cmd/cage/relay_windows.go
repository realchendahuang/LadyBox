package main

import (
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func configureRelayCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

func signalRelayProcess(p *os.Process, sig os.Signal) error {
	if p == nil {
		return nil
	}
	if err := p.Signal(sig); err == nil {
		return nil
	}
	return p.Kill()
}

func forceKillRelayProcess(p *os.Process) error {
	if p == nil {
		return nil
	}
	return p.Kill()
}

func syncDirectory(string) {}
