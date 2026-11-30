//go:build linux

package vm

import (
	"context"
	"runtime"
	"sync"
	"time"

	"github.com/lima-vm/lima/v2/pkg/driver/qemu"
	"github.com/lima-vm/lima/v2/pkg/limatype"
)

var linuxVirtiofsdCache struct {
	mu       sync.Mutex
	checked  bool
	found    bool
	checkedAt time.Time
}

const linuxVirtiofsdNegativeTTL = 60 * time.Second

func hasLinuxVirtiofsd(ctx context.Context) bool {
	now := time.Now()
	linuxVirtiofsdCache.mu.Lock()
	if linuxVirtiofsdCache.checked {
		if linuxVirtiofsdCache.found || now.Sub(linuxVirtiofsdCache.checkedAt) < linuxVirtiofsdNegativeTTL {
			found := linuxVirtiofsdCache.found
			linuxVirtiofsdCache.mu.Unlock()
			return found
		}
	}
	linuxVirtiofsdCache.mu.Unlock()

	found := probeLinuxVirtiofsd(ctx)

	linuxVirtiofsdCache.mu.Lock()
	linuxVirtiofsdCache.checked = true
	linuxVirtiofsdCache.found = found
	linuxVirtiofsdCache.checkedAt = time.Now()
	linuxVirtiofsdCache.mu.Unlock()
	return found
}

func probeLinuxVirtiofsd(ctx context.Context) bool {
	qExe, _, err := qemu.Exe(limatype.NewArch(runtime.GOARCH))
	if err != nil {
		return false
	}
	_, err = qemu.FindVirtiofsd(ctx, qExe)
	return err == nil
}
