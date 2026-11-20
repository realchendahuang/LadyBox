//go:build !windows

package remote

import "syscall"

const connectionRefused = syscall.ECONNREFUSED
