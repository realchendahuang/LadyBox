//go:build darwin && !no_vz

// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package vz

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	applevz "github.com/Code-Hex/vz/v3"
	"github.com/lima-vm/lima/v2/pkg/driver"
	"github.com/lima-vm/lima/v2/pkg/limatype"
	"gotest.tools/v3/assert"
)

type fakeHotplugBackend struct {
	mu          sync.Mutex
	shares      map[string]fakeBoundShare
	setCalls    int
	clearCalls  int
	closed      bool
	failSetOn   string
	failClearOn string
}

type fakeBoundShare struct {
	hostPath string
	readOnly bool
}

func newFakeHotplugBackend() *fakeHotplugBackend {
	return &fakeHotplugBackend{shares: make(map[string]fakeBoundShare)}
}

func (f *fakeHotplugBackend) SetShare(ctx context.Context, tag, hostPath string, readOnly, _ bool) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setCalls++
	if f.failSetOn != "" && f.failSetOn == tag {
		return errors.New("simulated setShare failure")
	}
	f.shares[tag] = fakeBoundShare{hostPath: hostPath, readOnly: readOnly}
	return nil
}

func (f *fakeHotplugBackend) ClearShare(ctx context.Context, tag string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clearCalls++
	if f.failClearOn != "" && f.failClearOn == tag {
		return errors.New("simulated clearShare failure")
	}
	delete(f.shares, tag)
	return nil
}

func (f *fakeHotplugBackend) Close() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
}

func TestAttachFolderMountsAddsHotplugSlotsForLinuxVirtioFSOnly(t *testing.T) {
	staticDir := t.TempDir()
	writable := true

	newBoot := func(t *testing.T) *applevz.VirtualMachineConfiguration {
		t.Helper()
		efiPath := filepath.Join(t.TempDir(), "efi")
		efi, err := applevz.NewEFIVariableStore(efiPath, applevz.WithCreatingEFIVariableStore())
		assert.NilError(t, err)
		boot, err := applevz.NewEFIBootLoader(applevz.WithEFIVariableStore(efi))
		assert.NilError(t, err)
		cfg, err := applevz.NewVirtualMachineConfiguration(boot, 2, 1<<30)
		assert.NilError(t, err)
		return cfg
	}

	t.Run("linux virtiofs attaches 16 hotplug slots", func(t *testing.T) {
		inst := &limatype.Instance{
			Config: &limatype.LimaYAML{
				OS:        new(limatype.LINUX),
				MountType: new(limatype.VIRTIOFS),
				Mounts: []limatype.Mount{
					{Location: staticDir, MountPoint: new("/mnt/static"), Writable: &writable},
				},
			},
		}
		tags, err := attachFolderMounts(inst, newBoot(t))
		assert.NilError(t, err)
		assert.Equal(t, len(tags), virtioFSHotplugSlotCount)
		assert.Equal(t, tags[0], "ladybox-hot-00")
		assert.Equal(t, tags[virtioFSHotplugSlotCount-1], "ladybox-hot-15")
	})

	t.Run("linux reverse-sshfs attaches zero hotplug slots", func(t *testing.T) {
		inst := &limatype.Instance{
			Config: &limatype.LimaYAML{
				OS:        new(limatype.LINUX),
				MountType: new(limatype.REVSSHFS),
			},
		}
		tags, err := attachFolderMounts(inst, newBoot(t))
		assert.NilError(t, err)
		assert.Equal(t, len(tags), 0)
	})

	t.Run("darwin guest virtiofs attaches zero hotplug slots", func(t *testing.T) {
		inst := &limatype.Instance{
			Config: &limatype.LimaYAML{
				OS:        new(limatype.DARWIN),
				MountType: new(limatype.VIRTIOFS),
				Mounts: []limatype.Mount{
					{Location: staticDir, MountPoint: new("/mnt/static"), Writable: &writable},
				},
			},
		}
		tags, err := attachFolderMounts(inst, newBoot(t))
		assert.NilError(t, err)
		assert.Equal(t, len(tags), 0)
	})
}

func TestVirtioFSHotplugPoolAllocationIdempotencyReleaseAndExhaustion(t *testing.T) {
	backend := newFakeHotplugBackend()
	pool := newVirtioFSHotplugPool(virtioFSHotplugTags(), backend)

	status := pool.Slots()
	assert.Equal(t, status.Supported, true)
	assert.Equal(t, status.Total, 16)
	assert.Equal(t, status.Available, 16)

	ctx := context.Background()
	// Invalid inputs must be rejected with ErrVirtioFSInvalidPath.
	regularFile := filepath.Join(t.TempDir(), "not-a-dir.txt")
	assert.NilError(t, os.WriteFile(regularFile, []byte("x"), 0o600))
	for _, bad := range []string{"", "relative/path", "/tmp/bad\x00path", filepath.Join(t.TempDir(), "missing"), regularFile} {
		_, err := pool.Mount(ctx, bad, false)
		assert.Assert(t, errors.Is(err, driver.ErrVirtioFSInvalidPath), "expected invalid path for %q, got %v", bad, err)
	}

	// Mount first directory and verify symlink alias resolves idempotently to the same slot.
	dirA, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	aliasA := filepath.Join(t.TempDir(), "alias-a")
	assert.NilError(t, os.Symlink(dirA, aliasA))

	tagA, err := pool.Mount(ctx, dirA, false)
	assert.NilError(t, err)
	assert.Equal(t, tagA, "ladybox-hot-00")

	tagAlias, err := pool.Mount(ctx, aliasA, false)
	assert.NilError(t, err)
	assert.Equal(t, tagAlias, tagA)
	assert.Equal(t, backend.setCalls, 1)

	// Switching readOnly on an already-mounted directory updates in place without consuming another slot.
	tagRO, err := pool.Mount(ctx, dirA, true)
	assert.NilError(t, err)
	assert.Equal(t, tagRO, tagA)
	assert.Equal(t, backend.setCalls, 2)
	assert.Equal(t, backend.shares[tagA].readOnly, true)
	assert.Equal(t, pool.Slots().Available, 15)

	// Backend failure leaves slot free.
	dirFail := t.TempDir()
	backend.failSetOn = "ladybox-hot-01"
	_, err = pool.Mount(ctx, dirFail, false)
	assert.ErrorContains(t, err, "simulated setShare failure")
	backend.failSetOn = ""
	assert.Equal(t, pool.Slots().Available, 15)

	// Fill remaining 15 slots.
	dirs := make([]string, 16)
	dirs[0] = dirA
	for i := 1; i < 16; i++ {
		d, err := filepath.EvalSymlinks(t.TempDir())
		assert.NilError(t, err)
		dirs[i] = d
		tag, err := pool.Mount(ctx, d, false)
		assert.NilError(t, err)
		assert.Equal(t, tag, fmt.Sprintf("ladybox-hot-%02d", i))
	}
	assert.Equal(t, pool.Slots().Available, 0)

	// 17th directory hits slot exhaustion.
	dirExtra := t.TempDir()
	_, err = pool.Mount(ctx, dirExtra, false)
	assert.Assert(t, errors.Is(err, driver.ErrVirtioFSNoFreeSlots))

	// Release by tag is idempotent on repeat calls.
	assert.NilError(t, pool.Unmount(ctx, tagA, ""))
	assert.Equal(t, pool.Slots().Available, 1)
	assert.NilError(t, pool.Unmount(ctx, tagA, ""))
	assert.Equal(t, backend.clearCalls, 1)

	// Unknown tag and unmounted host path return ErrVirtioFSSlotNotFound.
	assert.Assert(t, errors.Is(pool.Unmount(ctx, "ladybox-hot-99", ""), driver.ErrVirtioFSSlotNotFound))
	assert.Assert(t, errors.Is(pool.Unmount(ctx, "", dirExtra), driver.ErrVirtioFSSlotNotFound))
	assert.Assert(t, errors.Is(pool.Unmount(ctx, "", ""), driver.ErrVirtioFSInvalidPath))

	// Release by host path frees the matching slot.
	assert.NilError(t, pool.Unmount(ctx, "", dirs[3]))
	assert.Equal(t, pool.Slots().Available, 2)

	// Freed slot can now be allocated for dirExtra.
	reusedTag, err := pool.Mount(ctx, dirExtra, false)
	assert.NilError(t, err)
	assert.Assert(t, reusedTag == "ladybox-hot-00" || reusedTag == "ladybox-hot-03")
	assert.Equal(t, pool.Slots().Available, 1)

	// Close marks pool unavailable and closes backend idempotently.
	pool.Close()
	pool.Close()
	assert.Equal(t, backend.closed, true)
	assert.Equal(t, pool.Slots().Supported, false)
	_, err = pool.Mount(ctx, t.TempDir(), false)
	assert.Assert(t, errors.Is(err, driver.ErrVirtioFSVMNotRunning))
	assert.Assert(t, errors.Is(pool.Unmount(ctx, reusedTag, ""), driver.ErrVirtioFSVMNotRunning))
}

func TestVirtioFSHotplugPoolConcurrentAccess(t *testing.T) {
	backend := newFakeHotplugBackend()
	pool := newVirtioFSHotplugPool(virtioFSHotplugTags(), backend)
	defer pool.Close()

	dirs := make([]string, 8)
	for i := range dirs {
		dirs[i] = t.TempDir()
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(dir string) {
			defer wg.Done()
			ctx := context.Background()
			for range 10 {
				tag, err := pool.Mount(ctx, dir, false)
				assert.NilError(t, err)
				_ = pool.Slots()
				assert.NilError(t, pool.Unmount(ctx, tag, ""))
			}
		}(dirs[i])
	}
	wg.Wait()
	assert.Equal(t, pool.Slots().Available, 16)
}

func TestCanonicalHotplugHostDirRejectsSensitivePaths(t *testing.T) {
	fakeHome, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	t.Setenv("HOME", fakeHome)

	limaHome, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	t.Setenv("LIMA_HOME", limaHome)

	instDir := filepath.Join(limaHome, "ladybox-inst")
	extraInstDir, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	extraSub := filepath.Join(extraInstDir, "disks")

	sensitive := []string{
		filepath.Join(fakeHome, ".ssh"),
		filepath.Join(fakeHome, ".ssh", "keys"),
		filepath.Join(fakeHome, ".ladybox"),
		filepath.Join(fakeHome, ".ladybox", "state"),
		filepath.Join(fakeHome, ".aws"),
		filepath.Join(fakeHome, ".gnupg"),
		filepath.Join(fakeHome, ".kube"),
		filepath.Join(fakeHome, "Library"),
		filepath.Join(fakeHome, "Library", "Keychains"),
		filepath.Join(fakeHome, ".lima"),
		instDir,
		extraSub,
	}
	for _, dir := range sensitive {
		assert.NilError(t, os.MkdirAll(dir, 0o700))
	}

	// Allowed ordinary project under $HOME/code/demo must pass.
	safeProject := filepath.Join(fakeHome, "code", "demo")
	assert.NilError(t, os.MkdirAll(safeProject, 0o700))
	got, err := canonicalHotplugHostDir(safeProject, extraInstDir)
	assert.NilError(t, err)
	assert.Equal(t, got, safeProject)

	// Symlink pointing to sensitive dir must also be blocked.
	sshLink := filepath.Join(safeProject, "ssh-link")
	assert.NilError(t, os.Symlink(filepath.Join(fakeHome, ".ssh"), sshLink))

	blocked := append([]string{
		"/",
		fakeHome,
		filepath.Dir(fakeHome),
		limaHome,
		extraInstDir,
		sshLink,
		filepath.Join(fakeHome, "library"), // case-insensitive variant on macOS
	}, sensitive...)

	for _, p := range blocked {
		_, err := canonicalHotplugHostDir(p, extraInstDir)
		assert.Assert(t, errors.Is(err, driver.ErrVirtioFSInvalidPath), "expected sensitive path %q to be rejected, got err=%v", p, err)
	}
}

func TestNativeVZHotplugBackendTimeoutDoesNotDeadlockOrUseAfterFree(t *testing.T) {
	backend, unblock := newBlockedTestVZBackend(80 * time.Millisecond)
	defer unblock()

	pool := newVirtioFSHotplugPool(virtioFSHotplugTags(), backend)
	dir := t.TempDir()

	start := time.Now()
	_, err := pool.Mount(context.Background(), dir, false)
	elapsed := time.Since(start)
	assert.Assert(t, errors.Is(err, context.DeadlineExceeded), "expected timeout error, got %v", err)
	assert.Assert(t, elapsed < 2*time.Second, "timeout took too long: %v", elapsed)
	assert.Equal(t, pool.Slots().Available, 16)

	// Close pool and backend BEFORE releasing the blocked dispatch queue to verify
	// retained Objective-C handles survive delayed wakeup without use-after-free.
	pool.Close()
	unblock()
	time.Sleep(50 * time.Millisecond)
	runtime.GC()
}

func TestVirtioFSHotplugNativeVZBridge(t *testing.T) {
	efiPath := filepath.Join(t.TempDir(), "efi")
	efi, err := applevz.NewEFIVariableStore(efiPath, applevz.WithCreatingEFIVariableStore())
	assert.NilError(t, err)
	boot, err := applevz.NewEFIBootLoader(applevz.WithEFIVariableStore(efi))
	assert.NilError(t, err)
	vmConfig, err := applevz.NewVirtualMachineConfiguration(boot, 2, 1<<30)
	assert.NilError(t, err)

	platform, err := applevz.NewGenericPlatformConfiguration()
	assert.NilError(t, err)
	vmConfig.SetPlatformVirtualMachineConfiguration(platform)

	mounts, tags, err := appendVirtioFSHotplugDevices(nil)
	assert.NilError(t, err)
	assert.Equal(t, len(tags), virtioFSHotplugSlotCount)
	vmConfig.SetDirectorySharingDevicesVirtualMachineConfiguration(mounts)

	validated, err := vmConfig.Validate()
	if isVirtualizationEntitlementError(err) {
		t.Skip("skipping live VZVirtualMachine validation: test binary is not signed with com.apple.security.virtualization entitlement")
	}
	assert.NilError(t, err)
	assert.Assert(t, validated)

	machine, pool, err := newVirtualMachineWithHotplug(vmConfig, tags)
	assert.NilError(t, err)
	assert.Assert(t, machine != nil)
	assert.Assert(t, pool != nil)
	defer func() {
		pool.Close()
		runtime.KeepAlive(machine)
	}()

	native, ok := pool.backend.(*nativeVZHotplugBackend)
	assert.Assert(t, ok)

	// Verify initial device exists with nil share on the VM's serial dispatch queue.
	found, hasShare, _, _, ok := native.inspectDevice("ladybox-hot-00")
	assert.Assert(t, ok && found && !hasShare)

	ctx := context.Background()
	dirA, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	tag, err := pool.Mount(ctx, dirA, false)
	assert.NilError(t, err)
	assert.Equal(t, tag, "ladybox-hot-00")

	found, hasShare, ro, boundPath, ok := native.inspectDevice(tag)
	assert.Assert(t, ok && found && hasShare && !ro)
	assert.Equal(t, filepath.Clean(boundPath), dirA)

	// Toggle read-only mode in place on the VM's serial queue.
	tagAgain, err := pool.Mount(ctx, dirA, true)
	assert.NilError(t, err)
	assert.Equal(t, tagAgain, tag)
	found, hasShare, ro, boundPath, ok = native.inspectDevice(tag)
	assert.Assert(t, ok && found && hasShare && ro)
	assert.Equal(t, filepath.Clean(boundPath), dirA)

	// Unmount must clear VZVirtioFileSystemDevice.share back to nil.
	assert.NilError(t, pool.Unmount(ctx, tag, ""))
	found, hasShare, _, _, ok = native.inspectDevice(tag)
	assert.Assert(t, ok && found && !hasShare)

	// Re-mount another host directory on a slot and release cleanly.
	dirB, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	tagB, err := pool.Mount(ctx, dirB, false)
	assert.NilError(t, err)
	assert.Equal(t, tagB, "ladybox-hot-01")
	found, hasShare, _, boundPath, ok = native.inspectDevice(tagB)
	assert.Assert(t, ok && found && hasShare)
	assert.Equal(t, filepath.Clean(boundPath), dirB)
	assert.NilError(t, pool.Unmount(ctx, "", dirB))
	found, hasShare, _, _, ok = native.inspectDevice(tagB)
	assert.Assert(t, ok && found && !hasShare)

	// Simulate VM queue stall (e.g. macOS sleep/wake): Mount must time out cleanly without
	// leaving an orphaned share once the queue resumes.
	dirStall, err := filepath.EvalSymlinks(t.TempDir())
	assert.NilError(t, err)
	unblock := native.blockQueueForTest()
	stallCtx, stallCancel := context.WithTimeout(ctx, 100*time.Millisecond)
	_, err = pool.Mount(stallCtx, dirStall, false)
	stallCancel()
	assert.Assert(t, errors.Is(err, context.DeadlineExceeded), "expected queue stall timeout, got %v", err)
	unblock()
	assert.Equal(t, pool.Slots().Available, virtioFSHotplugSlotCount)
	found, hasShare, _, _, ok = native.inspectDevice("ladybox-hot-02")
	assert.Assert(t, ok && found && !hasShare)

	// Closing must be idempotent and survive GC without double-release.
	pool.Close()
	pool.Close()
	runtime.GC()
}
