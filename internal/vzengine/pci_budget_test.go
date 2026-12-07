//go:build darwin

package vzengine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/mounts/spec"
)

func TestVirtioPCIBudgetCalculations(t *testing.T) {
	if MaxVirtioPCIDevices != 28 {
		t.Fatalf("MaxVirtioPCIDevices = %d, want 28", MaxVirtioPCIDevices)
	}

	t.Run("should_attach_cidata_iso_skips_direct_kernel", func(t *testing.T) {
		if shouldAttachCIDataISO("direct-kernel", true) {
			t.Fatalf("expected direct-kernel boot to skip cidata.iso")
		}
		if !shouldAttachCIDataISO("efi", true) {
			t.Fatalf("expected efi boot with non-empty iso to attach cidata.iso")
		}
		if shouldAttachCIDataISO("efi", false) {
			t.Fatalf("expected efi boot without iso to skip cidata.iso")
		}
	})

	t.Run("real_world_multi_project_instance_direct_kernel_vs_efi", func(t *testing.T) {
		// Previously: 3 storage + 6 base + 1 Rosetta + 3 static mounts + 16 hotplug = 29 > 28 (Start Code=1).
		// Now on direct-kernel: cidata.iso is skipped (2 storage) -> 12 non-hotplug + 16 hotplug = 28 <= 28!
		dkBudget, err := computeVirtioPCIBudget(VirtioPCIDeviceSpec{
			RootDisk:        true,
			AdditionalDisks: 1,
			CIDataISO:       shouldAttachCIDataISO("direct-kernel", true),
			Network:         true,
			Serial:          true,
			Entropy:         true,
			Balloon:         true,
			Vsock:           true,
			Sound:           true,
			StaticMounts:    3,
			Rosetta:         true,
		}, HotplugSlotCount)
		if err != nil {
			t.Fatalf("direct-kernel budget failed: %v", err)
		}
		if dkBudget.NonHotplugCount != 12 || dkBudget.HotplugSlots != 16 || dkBudget.TotalDevices != 28 {
			t.Fatalf("unexpected direct-kernel budget: %+v", dkBudget)
		}

		// On first-boot EFI (cidata.iso attached -> 3 storage): 13 non-hotplug + 15 hotplug = 28 <= 28!
		efiBudget, err := computeVirtioPCIBudget(VirtioPCIDeviceSpec{
			RootDisk:        true,
			AdditionalDisks: 1,
			CIDataISO:       shouldAttachCIDataISO("efi", true),
			Network:         true,
			Serial:          true,
			Entropy:         true,
			Balloon:         true,
			Vsock:           true,
			Sound:           true,
			StaticMounts:    3,
			Rosetta:         true,
		}, HotplugSlotCount)
		if err != nil {
			t.Fatalf("efi budget failed: %v", err)
		}
		if efiBudget.NonHotplugCount != 13 || efiBudget.HotplugSlots != 15 || efiBudget.TotalDevices != 28 {
			t.Fatalf("unexpected efi budget: %+v", efiBudget)
		}
	})

	t.Run("exact_28_non_hotplug_leaves_zero_hotplug_slots_without_error", func(t *testing.T) {
		budget, err := computeVirtioPCIBudget(VirtioPCIDeviceSpec{
			RootDisk:        true,
			AdditionalDisks: 1,
			CIDataISO:       false,
			Network:         true,
			Serial:          true,
			Entropy:         true,
			Balloon:         true,
			Vsock:           true,
			Sound:           true,
			StaticMounts:    19, // 2 + 6 + 1 + 19 = 28
			Rosetta:         true,
		}, HotplugSlotCount)
		if err != nil {
			t.Fatalf("exact 28 non-hotplug should succeed: %v", err)
		}
		if budget.NonHotplugCount != 28 || budget.HotplugSlots != 0 || budget.TotalDevices != 28 {
			t.Fatalf("unexpected 28-device budget: %+v", budget)
		}
	})

	t.Run("exceeding_28_non_hotplug_returns_readable_error", func(t *testing.T) {
		_, err := computeVirtioPCIBudget(VirtioPCIDeviceSpec{
			RootDisk:        true,
			AdditionalDisks: 1,
			CIDataISO:       true,
			Network:         true,
			Serial:          true,
			Entropy:         true,
			Balloon:         true,
			Vsock:           true,
			Sound:           true,
			StaticMounts:    19, // 3 + 6 + 1 + 19 = 29 > 28
			Rosetta:         true,
		}, HotplugSlotCount)
		if err == nil {
			t.Fatalf("expected error when non-hotplug devices (29) exceed MaxVirtioPCIDevices (28)")
		}
		if !strings.Contains(err.Error(), "28") || !strings.Contains(err.Error(), "29") {
			t.Fatalf("expected error message to cite 29 vs 28 limit, got: %v", err)
		}
	})

	t.Run("count_valid_static_mounts_skips_blank_locations", func(t *testing.T) {
		mounts := []spec.Mount{
			{Location: "/tmp/a", MountPoint: "/mnt/a"},
			{Location: "   "},
			{Location: ""},
			{Location: "/tmp/b", Writable: true},
		}
		if got := countValidStaticMounts(mounts); got != 2 {
			t.Fatalf("countValidStaticMounts = %d, want 2", got)
		}
	})
}

func TestDynamicHotplugDevicesAndZeroSlotPool(t *testing.T) {
	devs0, tags0, err := appendHotplugDevices(nil, 0)
	if err != nil || len(devs0) != 0 || len(tags0) != 0 {
		t.Fatalf("slotCount=0: devs=%d tags=%v err=%v", len(devs0), tags0, err)
	}

	devs5, tags5, err := appendHotplugDevices(nil, 5)
	if err != nil || len(devs5) != 5 || len(tags5) != 5 || tags5[0] != "ladybox-hot-00" || tags5[4] != "ladybox-hot-04" {
		t.Fatalf("slotCount=5: devs=%d tags=%v err=%v", len(devs5), tags5, err)
	}

	devsCap, tagsCap, err := appendHotplugDevices(nil, 99)
	if err != nil || len(devsCap) != HotplugSlotCount || len(tagsCap) != HotplugSlotCount {
		t.Fatalf("slotCount=99 should clamp to %d: devs=%d tags=%d err=%v", HotplugSlotCount, len(devsCap), len(tagsCap), err)
	}

	// Nil pool & zero-slot pool safety for daemon /v1/virtiofs/* handlers.
	var nilPool *HotplugPool
	if st := nilPool.Slots(); st.Supported || st.Total != 0 || st.Available != 0 || st.Slots == nil {
		t.Fatalf("unexpected nil pool Slots(): %+v", st)
	}

	zeroPool := &HotplugPool{
		slots:     []VirtioFSSlotInfo{},
		tagIndex:  map[string]int{},
		opTimeout: defaultHotplugTimeout,
	}
	if st := zeroPool.Slots(); st.Supported || st.Total != 0 || st.Available != 0 || len(st.Slots) != 0 {
		t.Fatalf("unexpected zeroPool.Slots(): %+v", st)
	}
	hostDir := t.TempDir()
	if _, mErr := zeroPool.Mount(context.Background(), hostDir, false); !errors.Is(mErr, ErrHotplugNoFreeSlots) {
		t.Fatalf("zeroPool.Mount err = %v, want ErrHotplugNoFreeSlots", mErr)
	}
	if uErr := zeroPool.Unmount(context.Background(), "ladybox-hot-00", ""); !errors.Is(uErr, ErrHotplugSlotNotFound) {
		t.Fatalf("zeroPool.Unmount err = %v, want ErrHotplugSlotNotFound", uErr)
	}
	zeroPool.Close()
}

func TestBuildVZConfigDirectKernelISOAndPCIBudgetAndSaveRestorePrecheck(t *testing.T) {
	home := t.TempDir()
	instDir := filepath.Join(home, "vm-pci")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Create sparse 64 MiB root disk and non-empty cidata.iso.
	rootDisk := filepath.Join(instDir, DiskFile)
	f, err := os.OpenFile(rootDisk, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(64 << 20); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	cfg := &InstanceConfig{
		Name:            "vm-pci",
		CPUs:            2,
		MemoryBytes:     2 << 30,
		DiskBytes:       64 << 20,
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		AdditionalDisks: []string{"userdata-pci"},
		Rosetta:         false,
		FastSuspend:     true,
		DirectKernel:    true,
	}
	cfg.normalize("vm-pci")
	for i := range 6 {
		dir := filepath.Join(home, "proj", string(rune('a'+i)))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		cfg.Mounts = append(cfg.Mounts, spec.Mount{
			Location:   dir,
			MountPoint: "/mnt/proj-" + string(rune('a'+i)),
			Writable:   true,
		})
	}
	if err := BuildCIDataISO(instDir, home, cfg, ""); err != nil {
		t.Fatalf("BuildCIDataISO: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ns, err := StartNetstack(ctx, NetstackOptions{})
	if err != nil {
		t.Fatalf("StartNetstack: %v", err)
	}
	defer ns.Close()

	// 1. Without cached kernel/ -> EFI boot attaches cidata.iso (3 storage + 5 base [AudioOutput=false] + 6 mounts = 14 -> 14 hotplug = 28).
	efiVmCfg, bootMode, _, cidataAttached, hotplugTags, err := assembleVZConfig(home, instDir, cfg, ns, nil)
	if err != nil {
		t.Fatalf("assembleVZConfig (efi) failed: %v", err)
	}
	if bootMode != "efi" || !cidataAttached {
		t.Fatalf("expected efi boot with cidataAttached=true, got mode=%q cidata=%v", bootMode, cidataAttached)
	}
	if gotStorage := len(efiVmCfg.StorageDevices()); gotStorage != 3 {
		t.Fatalf("efi storage devices = %d, want 3 (root + userdata + cidata.iso)", gotStorage)
	}
	if len(hotplugTags) != 14 {
		t.Fatalf("efi hotplugTags = %d, want 14 (28 - 14 non-hotplug with AudioOutput=false)", len(hotplugTags))
	}

	// Verify vzConfigObjCPtr extracts non-nil VZVirtualMachineConfiguration* and CGo
	// validateSaveRestoreSupportWithError: precheck runs cleanly via Objective-C runtime.
	if vzConfigObjCPtr(efiVmCfg) == nil {
		t.Fatalf("expected non-nil Objective-C pointer from vzConfigObjCPtr")
	}
	_ = validateVZSaveRestoreSupport(efiVmCfg)

	// 2. Populate verified kernel/ -> direct-kernel skips cidata.iso (2 storage + 5 base [AudioOutput=false] + 6 mounts = 13 -> 15 hotplug = 28).
	kDir := filepath.Join(instDir, KernelDir)
	if err := os.MkdirAll(kDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeVml := make([]byte, 4096)
	copy(fakeVml, "fake-arm64-vmlinuz")
	fakeIrd := make([]byte, 4096)
	copy(fakeIrd, "fake-arm64-initrd")
	if err := os.WriteFile(filepath.Join(kDir, KernelVmlinuz), fakeVml, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kDir, KernelInitrd), fakeIrd, 0o600); err != nil {
		t.Fatal(err)
	}
	vmlSum := sha256.Sum256(fakeVml)
	irdSum := sha256.Sum256(fakeIrd)
	kMeta, _ := json.Marshal(BootKernelMeta{
		KernelVersion: "6.12.0-arm64",
		RootDevice:    "/dev/vda1",
		Cmdline:       "root=/dev/vda1 rw console=hvc0 quiet",
		VmlinuzSHA256: hex.EncodeToString(vmlSum[:]),
		InitrdSHA256:  hex.EncodeToString(irdSum[:]),
		ExtractedAt:   time.Now().UTC(),
	})
	if err := os.WriteFile(filepath.Join(kDir, KernelMetaFile), kMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	dkVmCfg, dkMode, _, dkCIData, dkHotplugTags, err := assembleVZConfig(home, instDir, cfg, ns, nil)
	if err != nil {
		t.Fatalf("assembleVZConfig (direct-kernel) failed: %v", err)
	}
	if dkMode != "direct-kernel" || dkCIData {
		t.Fatalf("expected direct-kernel with cidataAttached=false, got mode=%q cidata=%v", dkMode, dkCIData)
	}
	if gotStorage := len(dkVmCfg.StorageDevices()); gotStorage != 2 {
		t.Fatalf("direct-kernel storage devices = %d, want 2 (cidata.iso skipped)", gotStorage)
	}
	if len(dkHotplugTags) != 15 {
		t.Fatalf("direct-kernel hotplugTags = %d, want 15 (gained +1 from skipping cidata.iso and +1 from AudioOutput=false)", len(dkHotplugTags))
	}

	// 2b. Enabling AudioOutput consumes 1 PCI slot (15 -> 14 hotplug) and changes ConfigFingerprint.
	audioCfg := *cfg
	audioCfg.AudioOutput = true
	if audioCfg.ConfigFingerprint() == cfg.ConfigFingerprint() {
		t.Fatalf("expected ConfigFingerprint to differ when AudioOutput toggles")
	}
	_, _, _, _, audioHotplugTags, err := assembleVZConfig(home, instDir, &audioCfg, ns, nil)
	if err != nil {
		t.Fatalf("assembleVZConfig (AudioOutput=true) failed: %v", err)
	}
	if len(audioHotplugTags) != 14 {
		t.Fatalf("AudioOutput=true direct-kernel hotplugTags = %d, want 14", len(audioHotplugTags))
	}

	// 3. Configuring > 20 static mounts exceeds 28 Virtio PCI slots -> buildVZConfig rejects upfront before Validate().
	overCfg := *cfg
	overCfg.Mounts = nil
	for i := range 22 {
		dir := filepath.Join(home, "many", string(rune('a'+(i%26)))+string(rune('0'+(i/26))))
		_ = os.MkdirAll(dir, 0o755)
		overCfg.Mounts = append(overCfg.Mounts, spec.Mount{Location: dir, MountPoint: dir})
	}
	if _, _, _, _, _, overErr := buildVZConfig(home, instDir, &overCfg, ns, nil); overErr == nil || !strings.Contains(overErr.Error(), "28") {
		t.Fatalf("expected buildVZConfig to fail cleanly with 28-slot budget error, got: %v", overErr)
	}
}
