//go:build darwin && cgo

package host

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestDarwinDispatchMemoryPressureConflationAndBroadcast(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ch := SubscribeMemoryPressure(ctx)
	// Rapidly emit Normal -> Warn -> Critical before draining; conflating 1-buf channel keeps latest Critical.
	dispatchMemoryPressureEvent(MemoryPressureNormal)
	dispatchMemoryPressureEvent(MemoryPressureWarn)
	dispatchMemoryPressureEvent(MemoryPressureCritical)

	select {
	case got := <-ch:
		if got != MemoryPressureCritical {
			t.Fatalf("conflated pressure event = %d, want %d", got, MemoryPressureCritical)
		}
	case <-time.After(time.Second):
		t.Fatal("did not receive dispatched memory pressure event")
	}
	if !MemoryPressure() || MemoryPressureLevel() != MemoryPressureCritical {
		t.Fatalf("expected active critical pressure, got level=%d pressure=%v", MemoryPressureLevel(), MemoryPressure())
	}

	// Concurrent event dispatch while subscribers churn must be race-free.
	var wg sync.WaitGroup
	stopPump := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		levels := []int{MemoryPressureNormal, MemoryPressureWarn, MemoryPressureCritical}
		for i := 0; ; i++ {
			select {
			case <-stopPump:
				return
			default:
				dispatchMemoryPressureEvent(levels[i%len(levels)])
			}
		}
	}()

	for range 16 {
		subCtx, subCancel := context.WithCancel(context.Background())
		subCh := SubscribeMemoryPressure(subCtx)
		select {
		case <-subCh:
		case <-time.After(50 * time.Millisecond):
		}
		subCancel()
	}
	close(stopPump)
	wg.Wait()
	cancel()

	// Wait for teardown goroutine to clear lastLevel.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mpHub.mu.Lock()
		empty := mpHub.watcher == nil && len(mpHub.subs) == 0
		mpHub.mu.Unlock()
		if empty {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
}
