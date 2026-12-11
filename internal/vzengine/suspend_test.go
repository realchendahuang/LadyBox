//go:build darwin

package vzengine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Code-Hex/vz/v3"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestd"
)

func TestSqueezeBalloonBeforeSuspendEarlyConvergence(t *testing.T) {
	t.Run("converges_after_two_stable_deltas", func(t *testing.T) {
		var prepCalled, targetCalled atomic.Bool
		var gotTarget atomic.Uint64
		var sampleIdx atomic.Int32

		// Balloon grows rapidly then stabilizes (< 32 MiB delta twice in a row).
		samples := []*guestd.ResourcesSampleResult{
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 2200 << 20, BalloonBytes: 512 << 20},
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 1500 << 20, BalloonBytes: 1200 << 20},
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 1000 << 20, BalloonBytes: 1700 << 20},
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 980 << 20, BalloonBytes: 1712 << 20}, // delta 12 MiB (#1)
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 975 << 20, BalloonBytes: 1718 << 20}, // delta 6 MiB (#2 -> converge)
			{MemTotalBytes: 4 << 30, MemAvailableBytes: 975 << 20, BalloonBytes: 1718 << 20},
		}

		start := time.Now()
		err := squeezeBalloonBeforeSuspend(context.Background(), 4<<30, suspendPrepDeps{
			prepareSuspend: func(ctx context.Context) (*guestd.PrepareSuspendResult, error) {
				prepCalled.Store(true)
				return &guestd.PrepareSuspendResult{
					Synced:            true,
					CachesDropped:     true,
					MemTotalBytes:     4 << 30,
					MemAvailableBytes: 2800 << 20,
					BalloonBytes:      0,
				}, nil
			},
			setMemoryTarget: func(ctx context.Context, target uint64) error {
				targetCalled.Store(true)
				gotTarget.Store(target)
				return nil
			},
			sampleResources: func(ctx context.Context) (*guestd.ResourcesSampleResult, error) {
				i := int(sampleIdx.Add(1)) - 1
				if i >= len(samples) {
					i = len(samples) - 1
				}
				return samples[i], nil
			},
			maxWait:      2500 * time.Millisecond,
			pollInterval: 15 * time.Millisecond,
			legacyWait:   60 * time.Millisecond,
		}, nil)
		elapsed := time.Since(start)

		if err != nil {
			t.Fatalf("squeezeBalloonBeforeSuspend failed: %v", err)
		}
		if !prepCalled.Load() || !targetCalled.Load() {
			t.Fatalf("expected prepareSuspend and setMemoryTarget to be called")
		}
		if gotTarget.Load() != suspendMinTargetBytes {
			t.Fatalf("target=%d want %d", gotTarget.Load(), suspendMinTargetBytes)
		}
		if got := sampleIdx.Load(); got != 5 {
			t.Fatalf("expected convergence on sample #5, got %d samples", got)
		}
		if elapsed >= 1200*time.Millisecond {
			t.Fatalf("expected early exit well below maxWait, took %v", elapsed)
		}
	})

	t.Run("converges_immediately_when_available_memory_exhausted", func(t *testing.T) {
		var sampleIdx atomic.Int32
		err := squeezeBalloonBeforeSuspend(context.Background(), 4<<30, suspendPrepDeps{
			prepareSuspend: func(ctx context.Context) (*guestd.PrepareSuspendResult, error) {
				return &guestd.PrepareSuspendResult{
					Synced:            true,
					CachesDropped:     true,
					MemTotalBytes:     4 << 30,
					MemAvailableBytes: 160 << 20,
					BalloonBytes:      800 << 20,
				}, nil
			},
			setMemoryTarget: func(ctx context.Context, target uint64) error { return nil },
			sampleResources: func(ctx context.Context) (*guestd.ResourcesSampleResult, error) {
				sampleIdx.Add(1)
				return &guestd.ResourcesSampleResult{
					MemTotalBytes:     4 << 30,
					MemAvailableBytes: 150 << 20,
					BalloonBytes:      810 << 20,
				}, nil
			},
			maxWait:      2500 * time.Millisecond,
			pollInterval: 15 * time.Millisecond,
			legacyWait:   60 * time.Millisecond,
		}, nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if sampleIdx.Load() != 1 {
			t.Fatalf("expected immediate convergence on 1st sample, got %d", sampleIdx.Load())
		}
	})

	t.Run("legacy_guestd_falls_back_to_bounded_wait", func(t *testing.T) {
		start := time.Now()
		err := squeezeBalloonBeforeSuspend(context.Background(), 4<<30, suspendPrepDeps{
			prepareSuspend: func(ctx context.Context) (*guestd.PrepareSuspendResult, error) {
				return nil, errors.New(`unknown method "system.prepare_suspend"`)
			},
			setMemoryTarget: func(ctx context.Context, target uint64) error { return nil },
			sampleResources: func(ctx context.Context) (*guestd.ResourcesSampleResult, error) {
				return nil, errors.New(`unknown method "resources.sample"`)
			},
			maxWait:      2500 * time.Millisecond,
			pollInterval: 15 * time.Millisecond,
			legacyWait:   50 * time.Millisecond,
		}, nil)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if elapsed > 400*time.Millisecond {
			t.Fatalf("legacy fallback should stop near legacyWait (50ms), took %v", elapsed)
		}
	})
}

func TestSqueezeBalloonOrRestoreRestoresTargetOnCancelAndTimeout(t *testing.T) {
	const (
		memBytes         uint64 = 4 << 30
		preSuspendTarget uint64 = 3 << 30
	)

	t.Run("restores_target_when_cancelled_during_polling", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		var mu sync.Mutex
		var targets []uint64
		var sampleCalls atomic.Int32

		err := squeezeBalloonOrRestore(ctx, memBytes, preSuspendTarget, suspendPrepDeps{
			setMemoryTarget: func(callCtx context.Context, target uint64) error {
				if callCtx.Err() != nil {
					t.Errorf("setMemoryTarget called with cancelled ctx for target=%d", target)
					return callCtx.Err()
				}
				mu.Lock()
				targets = append(targets, target)
				mu.Unlock()
				return nil
			},
			sampleResources: func(callCtx context.Context) (*guestd.ResourcesSampleResult, error) {
				if sampleCalls.Add(1) == 1 {
					cancel()
					return nil, context.Canceled
				}
				return &guestd.ResourcesSampleResult{MemTotalBytes: memBytes, MemAvailableBytes: 2 << 30, BalloonBytes: 256 << 20}, nil
			},
			maxWait:      2 * time.Second,
			pollInterval: 10 * time.Millisecond,
			legacyWait:   50 * time.Millisecond,
		}, nil)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		mu.Lock()
		got := append([]uint64(nil), targets...)
		mu.Unlock()
		if len(got) != 2 || got[0] != suspendMinTargetBytes || got[1] != preSuspendTarget {
			t.Fatalf("expected squeeze then restore [%d %d], got %v", suspendMinTargetBytes, preSuspendTarget, got)
		}
	})

	t.Run("restores_target_when_timed_out_in_legacy_wait", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()
		var mu sync.Mutex
		var targets []uint64

		err := squeezeBalloonOrRestore(ctx, memBytes, preSuspendTarget, suspendPrepDeps{
			setMemoryTarget: func(callCtx context.Context, target uint64) error {
				if callCtx.Err() != nil {
					t.Errorf("setMemoryTarget called with cancelled ctx for target=%d", target)
					return callCtx.Err()
				}
				mu.Lock()
				targets = append(targets, target)
				mu.Unlock()
				return nil
			},
			legacyWait: 500 * time.Millisecond,
		}, nil)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded, got %v", err)
		}
		mu.Lock()
		got := append([]uint64(nil), targets...)
		mu.Unlock()
		if len(got) != 2 || got[0] != suspendMinTargetBytes || got[1] != preSuspendTarget {
			t.Fatalf("expected squeeze then restore [%d %d], got %v", suspendMinTargetBytes, preSuspendTarget, got)
		}
	})

	t.Run("skips_restore_when_cancelled_before_squeeze", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var calls atomic.Int32
		err := squeezeBalloonOrRestore(ctx, memBytes, preSuspendTarget, suspendPrepDeps{
			setMemoryTarget: func(context.Context, uint64) error {
				calls.Add(1)
				return nil
			},
		}, nil)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if calls.Load() != 0 {
			t.Fatalf("expected 0 setMemoryTarget calls when cancelled pre-squeeze, got %d", calls.Load())
		}
	})
}

func TestValidateSuspendStateCoversAllAdditionalDisks(t *testing.T) {
	home := t.TempDir()
	instDir := filepath.Join(home, "vm-multi")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}

	rootDisk := filepath.Join(instDir, DiskFile)
	if err := os.WriteFile(rootDisk, []byte("root-disk-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	diskNames := []string{"userdata-a", "userdata-b", "userdata-c"}
	diskPaths := make(map[string]string, len(diskNames))
	for _, name := range diskNames {
		dir := UserDataDiskDir(home, name)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dir, DataDiskFile)
		if err := os.WriteFile(p, []byte("disk-"+name), 0o600); err != nil {
			t.Fatal(err)
		}
		diskPaths[name] = p
	}

	cfg := &InstanceConfig{
		Name:            "vm-multi",
		CPUs:            4,
		MemoryBytes:     4 << 30,
		DiskBytes:       50 << 30,
		AdditionalDisks: diskNames,
		FastSuspend:     true,
		DirectKernel:    true,
		Rosetta:         true,
	}
	cfg.normalize("vm-multi")

	statePath := filepath.Join(instDir, SuspendStateFile)
	metaPath := filepath.Join(instDir, SuspendMetaFile)
	if err := os.WriteFile(statePath, []byte("fake-vzmstate"), 0o600); err != nil {
		t.Fatal(err)
	}

	meta := captureSuspendStateMeta(home, instDir, cfg, 22222, "direct-kernel", true, false, 16, 3<<30)
	if len(meta.AdditionalDisks) != 3 {
		t.Fatalf("expected 3 captured additional disks, got %d", len(meta.AdditionalDisks))
	}
	if meta.HotplugSlots != 16 || meta.CIDataAttached || meta.PreSuspendMemoryTarget != 3<<30 {
		t.Fatalf("unexpected topology/balloon metadata: %+v", meta)
	}
	rawMeta, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, rawMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	// All 3 additional disks and PCI topology match -> valid.
	if !validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == true when all disks and topology unchanged")
	}

	// PCI topology drift (hotplug slot count or cidata attachment) must invalidate state!
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 15, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false when hotplug slot count changed")
	}
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, true, 16, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false when cidata attachment changed")
	}

	// Mutating the 2nd additional disk (index 1) must invalidate suspend state!
	origB, _ := os.ReadFile(diskPaths["userdata-b"])
	origBStat, _ := os.Stat(diskPaths["userdata-b"])
	if err := os.WriteFile(diskPaths["userdata-b"], append(origB, []byte("-rolled-back")...), 0o600); err != nil {
		t.Fatal(err)
	}
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false after 2nd additional disk size changed")
	}
	// Restore 2nd disk size and mtime, then mutate only mtime of 3rd disk (index 2).
	if err := os.WriteFile(diskPaths["userdata-b"], origB, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(diskPaths["userdata-b"], origBStat.ModTime(), origBStat.ModTime()); err != nil {
		t.Fatal(err)
	}
	if !validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == true after restoring 2nd disk")
	}

	future := time.Now().Add(10 * time.Second)
	if err := os.Chtimes(diskPaths["userdata-c"], future, future); err != nil {
		t.Fatal(err)
	}
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false after 3rd additional disk mtime changed")
	}

	// Legacy single-disk metadata (AdditionalDisks omitted) must still work for 1-disk VMs
	// and be rejected for multi-disk VMs; legacy HotplugSlots==0 must be rejected when VM has >0 slots.
	legacyMeta := meta
	legacyMeta.AdditionalDisks = nil
	rawLegacy, _ := json.Marshal(legacyMeta)
	_ = os.WriteFile(metaPath, rawLegacy, 0o600)
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected legacy metadata without AdditionalDisks list rejected for 3-disk VM")
	}

	singleCfg := *cfg
	singleCfg.AdditionalDisks = []string{"userdata-a"}
	legacyMeta.ConfigHash = singleCfg.ConfigFingerprint()
	rawLegacySingle, _ := json.Marshal(legacyMeta)
	_ = os.WriteFile(metaPath, rawLegacySingle, 0o600)
	if !validateSuspendState(home, instDir, &singleCfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected legacy single-disk metadata accepted for 1-disk VM when PCI topology matches")
	}

	// Pre-28-slot metadata without HotplugSlots (0) must invalidate when current VM allocates 16 slots.
	legacyZeroHotplug := legacyMeta
	legacyZeroHotplug.HotplugSlots = 0
	rawZeroHotplug, _ := json.Marshal(legacyZeroHotplug)
	_ = os.WriteFile(metaPath, rawZeroHotplug, 0o600)
	if validateSuspendState(home, instDir, &singleCfg, "direct-kernel", true, false, 16, statePath, metaPath, nil) {
		t.Fatalf("expected legacy HotplugSlots==0 rejected when VM has 16 hotplug slots")
	}
	if !validateSuspendState(home, instDir, &singleCfg, "direct-kernel", true, false, 0, statePath, metaPath, nil) {
		t.Fatalf("expected HotplugSlots==0 accepted when VM also allocates 0 hotplug slots")
	}
}

func TestPreSuspendAndPostResumeMemoryTargetResolution(t *testing.T) {
	instDir := t.TempDir()
	const maxMem int64 = 8 << 30 // 8 GiB

	// 1. Missing cage-resources.json -> falls back to full MemoryBytes.
	if got := resolvePreSuspendMemoryTarget(instDir, maxMem); got != uint64(maxMem) {
		t.Fatalf("missing status: got %d want %d", got, maxMem)
	}

	writeStatus := func(st cage.ResourceStatus) {
		t.Helper()
		raw, err := json.Marshal(st)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(instDir, "cage-resources.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Fresh valid working target (3 GiB + unaligned 512 KiB) -> aligned down to 3 GiB.
	writeStatus(cage.ResourceStatus{
		Version:   1,
		UpdatedAt: time.Now(),
		Maximum:   uint64(maxMem),
		Target:    (3 << 30) + (512 << 10),
	})
	if got := resolvePreSuspendMemoryTarget(instDir, maxMem); got != 3<<30 {
		t.Fatalf("fresh valid status: got %d want %d", got, uint64(3<<30))
	}

	// 3. Expired cage-resources.json (>10s old) -> falls back to full MemoryBytes.
	writeStatus(cage.ResourceStatus{
		Version:   1,
		UpdatedAt: time.Now().Add(-30 * time.Second),
		Maximum:   uint64(maxMem),
		Target:    2 << 30,
	})
	if got := resolvePreSuspendMemoryTarget(instDir, maxMem); got != uint64(maxMem) {
		t.Fatalf("expired status: got %d want %d", got, maxMem)
	}

	// 4. Out-of-bounds target (< 1 GiB or > MemoryBytes) -> falls back to full MemoryBytes.
	writeStatus(cage.ResourceStatus{
		Version:   1,
		UpdatedAt: time.Now(),
		Maximum:   uint64(maxMem),
		Target:    512 << 20,
	})
	if got := resolvePreSuspendMemoryTarget(instDir, maxMem); got != uint64(maxMem) {
		t.Fatalf("below-min target: got %d want %d", got, maxMem)
	}
	writeStatus(cage.ResourceStatus{
		Version:   1,
		UpdatedAt: time.Now(),
		Maximum:   uint64(maxMem),
		Target:    16 << 30,
	})
	if got := resolvePreSuspendMemoryTarget(instDir, maxMem); got != uint64(maxMem) {
		t.Fatalf("above-max target: got %d want %d", got, maxMem)
	}

	// 5. Post-resume target validation & fallback.
	if got := resolvePostResumeMemoryTarget(0, maxMem); got != uint64(maxMem) {
		t.Fatalf("zero saved target: got %d want %d", got, maxMem)
	}
	if got := resolvePostResumeMemoryTarget(512<<20, maxMem); got != uint64(maxMem) {
		t.Fatalf("too small saved target: got %d want %d", got, maxMem)
	}
	if got := resolvePostResumeMemoryTarget(12<<30, maxMem); got != uint64(maxMem) {
		t.Fatalf("too large saved target: got %d want %d", got, maxMem)
	}
	if got := resolvePostResumeMemoryTarget((2560<<20)+123, maxMem); got != 2560<<20 {
		t.Fatalf("valid saved target: got %d want %d", got, uint64(2560<<20))
	}
}

func TestMachineMarkStoppedIgnoresDiscardedRestoreVM(t *testing.T) {
	discardedVM := &vz.VirtualMachine{}
	activeVM := &vz.VirtualMachine{}
	m := &Machine{
		vm:     activeVM,
		doneCh: make(chan struct{}),
	}

	// A stale Stopped event from a discarded restore-attempt VM must never close
	// doneCh for the replacement cold-booted VM.
	m.markStoppedForVM(discardedVM)
	select {
	case <-m.Done():
		t.Fatal("discarded VM stop event prematurely closed active Machine.Done()")
	default:
	}

	// Stopping the active VM closes Done() cleanly and idempotently.
	m.markStoppedForVM(activeVM)
	select {
	case <-m.Done():
	default:
		t.Fatal("active VM stop event did not close Machine.Done()")
	}
	m.markStoppedForVM(activeVM)
	m.markStopped()

	// Unconditional markStopped() closes Done() regardless of vm pointer.
	m2 := &Machine{
		vm:     activeVM,
		doneCh: make(chan struct{}),
	}
	m2.markStopped()
	select {
	case <-m2.Done():
	default:
		t.Fatal("markStopped() did not close Machine.Done()")
	}
}
