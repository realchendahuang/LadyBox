//go:build !windows

package env

import "github.com/sylvinus/agent-vm/internal/workbench/core"

func defaultKeyboard() string { return core.DefaultKeyboard() }
