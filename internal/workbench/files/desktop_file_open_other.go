//go:build !windows

package files

import "os/exec"

func applyWindowsRevealCmdLine(*exec.Cmd, string) {}
