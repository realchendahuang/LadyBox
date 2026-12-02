package host

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestNormalizeMemoryPressureLevel(t *testing.T) {
	cases := []struct {
		raw  uint64
		want int
	}{
		{0, MemoryPressureNormal},
		{1, MemoryPressureNormal},
		{2, MemoryPressureWarn},
		{3, MemoryPressureWarn},
		{4, MemoryPressureCritical},
		{6, MemoryPressureCritical},
		{8, MemoryPressureCritical},
	}
	for _, tc := range cases {
		if got := normalizeMemoryPressureLevel(tc.raw); got != tc.want {
			t.Fatalf("normalizeMemoryPressureLevel(%d) = %d, want %d", tc.raw, got, tc.want)
		}
	}
}

func TestMemoryPressureSubscriptionLifecycleAndRaceSafety(t *testing.T) {
	lvl := MemoryPressureLevel()
	if lvl != MemoryPressureNormal && lvl != MemoryPressureWarn && lvl != MemoryPressureCritical {
		t.Fatalf("unexpected MemoryPressureLevel: %d", lvl)
	}
	if got, want := MemoryPressure(), (lvl >= MemoryPressureWarn); got != want {
		t.Fatalf("MemoryPressure() = %v, want %v (level=%d)", got, want, lvl)
	}

	// Pre-canceled context returns an immediately closed channel without leaking resources.
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	closedCh := SubscribeMemoryPressure(canceledCtx)
	select {
	case _, ok := <-closedCh:
		if ok {
			t.Fatal("expected closed channel for already-canceled context")
		}
	case <-time.After(time.Second):
		t.Fatal("pre-canceled SubscribeMemoryPressure channel did not close")
	}

	// Stress concurrent subscribe/unsubscribe cycles to verify zero C pointer / channel races.
	var wg sync.WaitGroup
	for i := range 24 {
		wg.Add(1)
		go func(iter int) {
			defer wg.Done()
			ctx, cancel := context.WithCancel(context.Background())
			ch := SubscribeMemoryPressure(ctx)
			if iter%3 == 0 {
				time.Sleep(2 * time.Millisecond)
			}
			cancel()
			select {
			case <-ch:
			case <-time.After(2 * time.Second):
				t.Errorf("subscription %d channel did not close after cancel", iter)
			}
		}(i)
	}
	wg.Wait()
}
