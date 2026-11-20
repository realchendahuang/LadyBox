package vm

import (
	"context"
	"runtime"
)

// SupportsVirtioFS reports whether this host supports virtiofs mounts for a
// VM configuration whose shares have the given allWritable property.
//
// macOS Apple Virtualization supports both writable and read-only virtiofs
// mounts natively. Linux QEMU supports virtiofs only when Rust virtiofsd is
// installed and every share is writable. Windows QEMU+WHPX only supports
// reverse-sshfs.
func SupportsVirtioFS(ctx context.Context, allWritable bool) bool {
	return supportsVirtioFS(runtime.GOOS, allWritable, func() bool {
		return hasLinuxVirtiofsd(ctx)
	})
}

func supportsVirtioFS(goos string, allWritable bool, linuxVirtiofsd func() bool) bool {
	switch goos {
	case "darwin":
		return true
	case "linux":
		return allWritable && linuxVirtiofsd != nil && linuxVirtiofsd()
	default:
		return false
	}
}

// AllWritable returns true when ms has at least one mount and every mount is writable.
func AllWritable(ms []Mount) bool {
	for _, m := range ms {
		if !m.Writable {
			return false
		}
	}
	return len(ms) > 0
}
