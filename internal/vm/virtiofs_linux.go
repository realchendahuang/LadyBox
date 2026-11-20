//go:build linux

package vm

import (
	"context"
	"runtime"

	"github.com/lima-vm/lima/v2/pkg/driver/qemu"
	"github.com/lima-vm/lima/v2/pkg/limatype"
)

func hasLinuxVirtiofsd(ctx context.Context) bool {
	qExe, _, err := qemu.Exe(limatype.NewArch(runtime.GOARCH))
	if err != nil {
		return false
	}
	_, err = qemu.FindVirtiofsd(ctx, qExe)
	return err == nil
}
