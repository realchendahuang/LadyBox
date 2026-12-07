//go:build linux

package guestd

import (
	"os"
	"syscall"
)

func handlePrepareSuspend() (PrepareSuspendResult, error) {
	return prepareSuspendWith(syscall.Sync, "/proc/sys/vm/drop_caches", "/proc", os.Getpagesize())
}
