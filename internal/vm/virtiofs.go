package vm

import (
	"context"
	"runtime"
)

// SupportsVirtioFS reports whether the host supports native VirtioFS shares.
// On Apple Silicon macOS with vzengine, native VirtioFS + 16-slot hotplug is always enabled.
func SupportsVirtioFS(_ context.Context, _ bool) bool {
	return runtime.GOOS == "darwin"
}

// AllWritable reports whether every mount in ms is writable.
func AllWritable(ms []Mount) bool {
	for _, m := range ms {
		if !m.Writable {
			return false
		}
	}
	return true
}
