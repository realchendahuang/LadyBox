//go:build linux

package guestd

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"
)

func platformSlewClock(ctx context.Context, deltaMs int64) error {
	// Try direct Linux adjtimex(ADJ_OFFSET_SINGLESHOT = 0x8001) first when privileged.
	tx := syscall.Timex{
		Modes:  0x8001, // ADJ_OFFSET_SINGLESHOT (equivalent to POSIX adjtime)
		Offset: deltaMs * 1000,
	}
	if _, err := syscall.Adjtimex(&tx); err == nil {
		return nil
	}
	// When guestd runs unprivileged, delegate the single adjtime() syscall via sudo python3.
	sec := deltaMs / 1000
	usec := (deltaMs % 1000) * 1000
	if usec < 0 {
		sec--
		usec += 1000000
	}
	py := fmt.Sprintf(`import ctypes, sys
class Timeval(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_usec", ctypes.c_long)]
libc = ctypes.CDLL("libc.so.6", use_errno=True)
delta = Timeval(%d, %d)
if libc.adjtime(ctypes.byref(delta), None) != 0:
    sys.exit(ctypes.get_errno() or 1)
`, sec, usec)
	cmd := exec.CommandContext(ctx, "sudo", "-n", "python3", "-c", py)
	return cmd.Run()
}
