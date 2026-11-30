//go:build !windows

package cli

import (
	"io/fs"
	"syscall"
)

// fileAllocatedBytes returns the actual on-disk allocation for a file so sparse
// VM disk images are measured by real usage rather than virtual capacity.
func fileAllocatedBytes(info fs.FileInfo) int64 {
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil && st.Blocks > 0 {
		return st.Blocks * 512
	}
	return info.Size()
}
