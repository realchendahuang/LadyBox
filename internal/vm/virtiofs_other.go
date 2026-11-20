//go:build !linux

package vm

import "context"

func hasLinuxVirtiofsd(context.Context) bool {
	return false
}
