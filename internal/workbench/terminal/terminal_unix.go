//go:build !windows

package terminal

import (
	"os/exec"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func startTerminal(cmd *exec.Cmd, cols, rows uint16) (core.TerminalPTY, error) {
	return core.StartTerminalPTY(cmd, cols, rows)
}
