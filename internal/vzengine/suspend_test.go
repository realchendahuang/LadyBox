//go:build darwin

package vzengine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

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
		if elapsed >= 500*time.Millisecond {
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

	meta := captureSuspendStateMeta(home, instDir, cfg, 22222, "direct-kernel", true)
	if len(meta.AdditionalDisks) != 3 {
		t.Fatalf("expected 3 captured additional disks, got %d", len(meta.AdditionalDisks))
	}
	rawMeta, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, rawMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	// All 3 additional disks match -> valid.
	if !validateSuspendState(home, instDir, cfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == true when all disks unchanged")
	}

	// Mutating the 2nd additional disk (index 1) must invalidate suspend state!
	origB, _ := os.ReadFile(diskPaths["userdata-b"])
	origBStat, _ := os.Stat(diskPaths["userdata-b"])
	if err := os.WriteFile(diskPaths["userdata-b"], append(origB, []byte("-rolled-back")...), 0o600); err != nil {
		t.Fatal(err)
	}
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false after 2nd additional disk size changed")
	}
	// Restore 2nd disk size and mtime, then mutate only mtime of 3rd disk (index 2).
	if err := os.WriteFile(diskPaths["userdata-b"], origB, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(diskPaths["userdata-b"], origBStat.ModTime(), origBStat.ModTime()); err != nil {
		t.Fatal(err)
	}
	if !validateSuspendState(home, instDir, cfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == true after restoring 2nd disk")
	}

	future := time.Now().Add(10 * time.Second)
	if err := os.Chtimes(diskPaths["userdata-c"], future, future); err != nil {
		t.Fatal(err)
	}
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected validateSuspendState == false after 3rd additional disk mtime changed")
	}

	// Legacy single-disk metadata (AdditionalDisks omitted) must still work for 1-disk VMs
	// and be rejected for multi-disk VMs.
	legacyMeta := meta
	legacyMeta.AdditionalDisks = nil
	rawLegacy, _ := json.Marshal(legacyMeta)
	_ = os.WriteFile(metaPath, rawLegacy, 0o600)
	if validateSuspendState(home, instDir, cfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected legacy metadata without AdditionalDisks list rejected for 3-disk VM")
	}

	singleCfg := *cfg
	singleCfg.AdditionalDisks = []string{"userdata-a"}
	legacyMeta.ConfigHash = singleCfg.ConfigFingerprint()
	rawLegacySingle, _ := json.Marshal(legacyMeta)
	_ = os.WriteFile(metaPath, rawLegacySingle, 0o600)
	if !validateSuspendState(home, instDir, &singleCfg, "direct-kernel", true, statePath, metaPath, nil) {
		t.Fatalf("expected legacy single-disk metadata accepted for 1-disk VM")
	}
}
