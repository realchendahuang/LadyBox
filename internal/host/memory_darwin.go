//go:build darwin && cgo

package host

/*
typedef struct cage_mp_watcher cage_mp_watcher;
cage_mp_watcher *cageMemoryPressureStart(void);
void cageMemoryPressureStop(cage_mp_watcher *w);
*/
import "C"

import (
	"context"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

var mpHub struct {
	mu        sync.Mutex
	nextID    uint64
	subs      map[uint64]chan int
	watcher   *C.cage_mp_watcher
	lastLevel atomic.Int32
}

func sysctlMemoryPressureLevel() int {
	level, err := unix.SysctlUint32("kern.memorystatus_vm_pressure_level")
	if err != nil {
		return MemoryPressureNormal
	}
	return normalizeMemoryPressureLevel(uint64(level))
}

func platformMemoryPressureLevel() int {
	sysLevel := sysctlMemoryPressureLevel()
	if ev := int(mpHub.lastLevel.Load()); ev > sysLevel {
		return ev
	}
	return sysLevel
}

//export goHostOnMemoryPressure
func goHostOnMemoryPressure(flags C.ulong) {
	dispatchMemoryPressureEvent(normalizeMemoryPressureLevel(uint64(flags)))
}

func dispatchMemoryPressureEvent(level int) {
	mpHub.mu.Lock()
	if mpHub.watcher != nil || len(mpHub.subs) > 0 {
		mpHub.lastLevel.Store(int32(level))
	}
	for _, ch := range mpHub.subs {
		deliverLatestPressure(ch, level)
	}
	mpHub.mu.Unlock()
}

func deliverLatestPressure(ch chan int, level int) {
	select {
	case ch <- level:
	default:
		select {
		case <-ch:
		default:
		}
		select {
		case ch <- level:
		default:
		}
	}
}

func platformSubscribeMemoryPressure(ctx context.Context) <-chan int {
	out := make(chan int, 1)
	if ctx.Err() != nil {
		close(out)
		return out
	}

	mpHub.mu.Lock()
	if mpHub.subs == nil {
		mpHub.subs = make(map[uint64]chan int)
	}
	if mpHub.watcher == nil {
		mpHub.lastLevel.Store(int32(sysctlMemoryPressureLevel()))
		mpHub.watcher = C.cageMemoryPressureStart()
		if mpHub.watcher == nil {
			mpHub.lastLevel.Store(0)
		}
	}
	mpHub.nextID++
	id := mpHub.nextID
	mpHub.subs[id] = out
	mpHub.mu.Unlock()

	go func() {
		<-ctx.Done()
		var toStop *C.cage_mp_watcher
		mpHub.mu.Lock()
		if ch, ok := mpHub.subs[id]; ok {
			delete(mpHub.subs, id)
			close(ch)
		}
		if len(mpHub.subs) == 0 && mpHub.watcher != nil {
			toStop = mpHub.watcher
			mpHub.watcher = nil
			mpHub.lastLevel.Store(0)
		}
		mpHub.mu.Unlock()
		if toStop != nil {
			C.cageMemoryPressureStop(toStop)
		}
	}()

	return out
}
