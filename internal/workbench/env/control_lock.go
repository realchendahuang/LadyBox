package env

import (
	"os"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// OpenControllerLock opens and validates control.lock under profile.
func OpenControllerLock(profile string, flags int) (*os.File, error) {
	return core.OpenControllerLock(profile, flags)
}

// LockControllerForStart acquires control.lock, waiting briefly for transient probes.
func LockControllerForStart(f *os.File) error {
	return core.LockControllerForStart(f)
}

// ControllerLockStatus reports whether control.lock is currently unheld and valid.
func ControllerLockStatus(profile string) (bool, error) {
	return core.ControllerLockStatus(profile)
}

// ControllerLockFree reports whether no active controller currently owns profile.
func ControllerLockFree(profile string) bool {
	return core.ControllerLockFree(profile)
}
