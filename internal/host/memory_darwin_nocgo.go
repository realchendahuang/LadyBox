//go:build darwin && !cgo

package host

import (
	"context"

	"golang.org/x/sys/unix"
)

func platformMemoryPressureLevel() int {
	level, err := unix.SysctlUint32("kern.memorystatus_vm_pressure_level")
	if err != nil {
		return MemoryPressureNormal
	}
	return normalizeMemoryPressureLevel(uint64(level))
}

func platformSubscribeMemoryPressure(ctx context.Context) <-chan int {
	out := make(chan int)
	go func() {
		<-ctx.Done()
		close(out)
	}()
	return out
}
