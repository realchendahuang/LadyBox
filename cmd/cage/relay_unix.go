//go:build !windows

package main

import (
	"os"
	"os/exec"
	"syscall"
)

func configureRelayCommand(cmd *exec.Cmd) {}

func signalRelayProcess(p *os.Process, sig os.Signal) error {
	if p == nil {
		return nil
	}
	return p.Signal(sig)
}

func forceKillRelayProcess(p *os.Process) error {
	if p == nil {
		return nil
	}
	return p.Signal(syscall.SIGKILL)
}

func syncDirectory(dir string) {
	if f, err := os.Open(dir); err == nil {
		_ = f.Sync()
		_ = f.Close()
	}
}
