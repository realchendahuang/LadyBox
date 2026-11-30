//go:build windows

package cli

import "io/fs"

func fileAllocatedBytes(info fs.FileInfo) int64 {
	return info.Size()
}
