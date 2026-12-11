//go:build darwin

package vzengine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/Code-Hex/vz/v3"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
)

// Machine wraps a live Apple Virtualization.framework Linux VM with:
//   - Direct Linux Kernel Boot (VZLinuxBootLoader) + EFI fallback (VZEFIBootLoader)
//   - Native Suspend / Instant Resume (SaveMachineStateToPath / RestoreMachineStateFromURL)
//   - Dynamic VirtioFS zero-restart hotplug (up to 16 slots within 28-slot VZ PCI budget)
//   - Rosetta 2 for Linux (VZLinuxRosettaDirectoryShare)
//   - Dynamic memory balloon (SetMemoryTarget)
//   - Native AF_VSOCK bridge (RPC, TCP dial, HostBridge reverse tunnel)
type Machine struct {
	home           string
	instDir        string
	cfg            *InstanceConfig
	vm             *vz.VirtualMachine
	hotplug        *HotplugPool
	vsock          *VsockBridge
	rpc            *persistentVsockRPC
	netstack       *Netstack
	bootMode       string
	rosettaActive  bool
	cidataAttached bool
	hotplugSlots   int
	resumed        bool
	logger         *slog.Logger

	mu      sync.Mutex
	stopped bool
	doneCh  chan struct{}
}

// VirtioPCIDeviceSpec describes the non-hotplug Virtio PCI devices attached to a VM.
type VirtioPCIDeviceSpec struct {
	RootDisk        bool
	AdditionalDisks int
	CIDataISO       bool
	Network         bool
	Serial          bool
	Entropy         bool
	Balloon         bool
	Vsock           bool
	Sound           bool
	StaticMounts    int
	Rosetta         bool
}

// VirtioPCIBudget summarizes computed Virtio PCI slot usage against MaxVirtioPCIDevices.
type VirtioPCIBudget struct {
	NonHotplugCount int
	HotplugSlots    int
	TotalDevices    int
}

func boolToCount(b bool) int {
	if b {
		return 1
	}
	return 0
}

// shouldAttachCIDataISO skips read-only cidata.iso on direct-kernel boots (once
// first-boot EFI cloud-init has persisted /etc/fstab, ws-sessiond, and
// cloud-init.disabled), saving 1 Virtio block PCI slot while keeping cidata.iso on EFI boots.
func shouldAttachCIDataISO(bootMode string, isoExistsNonEmpty bool) bool {
	return bootMode != "direct-kernel" && isoExistsNonEmpty
}

func countValidStaticMounts(mounts []spec.Mount) int {
	n := 0
	for _, m := range mounts {
		if strings.TrimSpace(m.Location) != "" {
			n++
		}
	}
	return n
}

// computeVirtioPCIBudget counts all non-hotplug Virtio PCI devices and dynamically
// caps VirtioFS hotplug slots so total Virtio devices never exceed MaxVirtioPCIDevices (28).
func computeVirtioPCIBudget(s VirtioPCIDeviceSpec, maxHotplug int) (VirtioPCIBudget, error) {
	addDisks := max(0, s.AdditionalDisks)
	staticMounts := max(0, s.StaticMounts)
	storageCount := boolToCount(s.RootDisk) + addDisks + boolToCount(s.CIDataISO)
	baseCount := boolToCount(s.Network) + boolToCount(s.Serial) + boolToCount(s.Entropy) +
		boolToCount(s.Balloon) + boolToCount(s.Vsock) + boolToCount(s.Sound)
	rosettaCount := boolToCount(s.Rosetta)
	nonHotplug := storageCount + baseCount + staticMounts + rosettaCount

	if nonHotplug > MaxVirtioPCIDevices {
		return VirtioPCIBudget{NonHotplugCount: nonHotplug}, fmt.Errorf(
			"虚拟机 Virtio PCI 设备总数 (%d) 超过 macOS Virtualization 总线硬上限 (%d 槽)：存储=%d, 基础设备=%d, 静态挂载=%d, Rosetta=%d；请减少静态挂载目录或附加磁盘数量",
			nonHotplug, MaxVirtioPCIDevices, storageCount, baseCount, staticMounts, rosettaCount,
		)
	}

	wantHotplug := max(0, maxHotplug)
	hotplug := min(wantHotplug, MaxVirtioPCIDevices-nonHotplug)
	return VirtioPCIBudget{
		NonHotplugCount: nonHotplug,
		HotplugSlots:    hotplug,
		TotalDevices:    nonHotplug + hotplug,
	}, nil
}

// StartMachine assembles and launches (or instant-resumes) the macOS VZ Linux VM.
func StartMachine(ctx context.Context, home, instDir string, cfg *InstanceConfig, netstack *Netstack, logger *slog.Logger) (*Machine, error) {
	vmCfg, bootMode, rosettaActive, cidataAttached, hotplugTags, err := buildVZConfig(home, instDir, cfg, netstack, logger)
	if err != nil {
		return nil, err
	}

	// Check if a valid instant-resume state file exists before creating the VM.
	statePath := filepath.Join(instDir, SuspendStateFile)
	metaPath := filepath.Join(instDir, SuspendMetaFile)
	var resumeMeta *SuspendStateMeta
	var canResume bool
	if cfg.FastSuspend {
		resumeMeta, canResume = loadValidSuspendState(
			home, instDir, cfg, bootMode, rosettaActive, cidataAttached, len(hotplugTags), statePath, metaPath, logger,
		)
	}

	vzVM, hotplug, err := newVirtualMachineWithHotplug(vmCfg, hotplugTags)
	if err != nil {
		return nil, fmt.Errorf("create VZVirtualMachine: %w", err)
	}

	vmPtr, queuePtr := hotplug.rawHandles()
	vsockBridge := newVsockBridgeWithHandles(vzVM, vmPtr, queuePtr, logger)
	m := &Machine{
		home:           home,
		instDir:        instDir,
		cfg:            cfg,
		vm:             vzVM,
		hotplug:        hotplug,
		vsock:          vsockBridge,
		rpc:            newBridgePersistentVsockRPC(vsockBridge),
		netstack:       netstack,
		bootMode:       bootMode,
		rosettaActive:  rosettaActive,
		cidataAttached: cidataAttached,
		hotplugSlots:   len(hotplugTags),
		logger:         logger,
		doneCh:         make(chan struct{}),
	}

	if canResume {
		if err := vzVM.RestoreMachineStateFromURL(statePath); err == nil {
			if revErr := m.vsock.StartReverseListener(ctx); revErr != nil && logger != nil {
				logger.Warn("vsock reverse listener unavailable", "err", revErr)
			}
			if resumeErr := vzVM.Resume(); resumeErr == nil {
				m.resumed = true
				go m.watchState(vzVM)
				var savedTarget uint64
				if resumeMeta != nil {
					savedTarget = resumeMeta.PreSuspendMemoryTarget
				}
				restoreTarget := resolvePostResumeMemoryTarget(savedTarget, cfg.MemoryBytes)
				if restoreTarget >= 512<<20 {
					if bErr := m.SetMemoryTarget(ctx, restoreTarget); bErr != nil && logger != nil {
						logger.Warn("restore balloon memory target after resume failed", "target_mib", restoreTarget>>20, "err", bErr)
					}
				}
				// Consume the one-shot suspend state so it can never be replayed after disk writes diverge.
				_ = os.Remove(statePath)
				_ = os.Remove(metaPath)
				if logger != nil {
					logger.Info("VM instant-resumed from native VZ state snapshot",
						"boot_mode", bootMode,
						"restore_memory_mib", restoreTarget>>20,
					)
				}
				return m, nil
			} else if logger != nil {
				logger.Warn("VZ Resume after Restore failed; falling back to cold boot", "err", resumeErr)
			}
		} else if logger != nil {
			errText := err.Error()
			if strings.Contains(errText, "Code=12") && (strings.Contains(errText, "Permission denied") || strings.Contains(errText, "权限被拒绝")) {
				logger.Warn("VZ RestoreMachineStateFromURL denied by Secure Enclave (macOS screen likely locked; kSecAttrAccessibleWhenUnlocked); falling back to cold boot", "err", err)
			} else {
				logger.Warn("VZ RestoreMachineStateFromURL failed; falling back to cold boot", "err", err)
			}
		}
		// Clean invalid/stale suspend state and rebuild fresh VM for clean cold boot.
		_ = os.Remove(statePath)
		_ = os.Remove(metaPath)
		_ = m.rpc.Close()
		m.vsock.Close()
		if m.hotplug != nil {
			m.hotplug.Close()
		}
		vzVM, hotplug, err = newVirtualMachineWithHotplug(vmCfg, hotplugTags)
		if err != nil {
			return nil, fmt.Errorf("recreate VZVirtualMachine for cold boot: %w", err)
		}
		m.mu.Lock()
		m.vm = vzVM
		m.mu.Unlock()
		m.hotplug = hotplug
		rbVMPtr, rbQueuePtr := hotplug.rawHandles()
		m.vsock = newVsockBridgeWithHandles(vzVM, rbVMPtr, rbQueuePtr, logger)
		m.rpc = newBridgePersistentVsockRPC(m.vsock)
	}

	if err := m.vsock.StartReverseListener(ctx); err != nil && logger != nil {
		logger.Warn("vsock reverse listener unavailable", "err", err)
	}

	if err := vzVM.Start(); err != nil {
		_ = m.rpc.Close()
		m.vsock.Close()
		if m.hotplug != nil {
			m.hotplug.Close()
		}
		return nil, fmt.Errorf("VZVirtualMachine.Start (%s): %w", bootMode, err)
	}
	// Monitor ONLY the confirmed running VM instance (never a discarded restore-attempt VM).
	go m.watchState(vzVM)
	if logger != nil {
		logger.Info("VM booted", "boot_mode", bootMode, "rosetta", rosettaActive, "hotplug_slots", len(hotplugTags))
	}
	return m, nil
}

func buildVZConfig(home, instDir string, cfg *InstanceConfig, netstack *Netstack, logger *slog.Logger) (
	vmCfg *vz.VirtualMachineConfiguration,
	bootMode string,
	rosettaActive bool,
	cidataAttached bool,
	hotplugTags []string,
	err error,
) {
	vmCfg, bootMode, rosettaActive, cidataAttached, hotplugTags, err = assembleVZConfig(home, instDir, cfg, netstack, logger)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	if ok, valErr := vmCfg.Validate(); !ok || valErr != nil {
		return nil, "", false, false, nil, fmt.Errorf("validate VZ configuration: %w", valErr)
	}
	if cfg.FastSuspend {
		if srErr := validateVZSaveRestoreSupport(vmCfg); srErr != nil && logger != nil {
			logger.Warn("VZ configuration does not support fast suspend/restore; will fall back to cold stop/start",
				"boot_mode", bootMode,
				"err", srErr,
			)
		}
	}
	return vmCfg, bootMode, rosettaActive, cidataAttached, hotplugTags, nil
}

func assembleVZConfig(home, instDir string, cfg *InstanceConfig, netstack *Netstack, logger *slog.Logger) (
	vmCfg *vz.VirtualMachineConfiguration,
	bootMode string,
	rosettaActive bool,
	cidataAttached bool,
	hotplugTags []string,
	err error,
) {
	bootLoader, bootMode, err := buildBootLoader(instDir, cfg, logger)
	if err != nil {
		return nil, "", false, false, nil, err
	}

	vmCfg, err = vz.NewVirtualMachineConfiguration(bootLoader, uint(cfg.CPUs), uint64(cfg.MemoryBytes))
	if err != nil {
		return nil, "", false, false, nil, fmt.Errorf("NewVirtualMachineConfiguration: %w", err)
	}

	// Persistent Apple VZ machine identifier (required for stable guest identity & Save/Restore).
	identPath := filepath.Join(instDir, VZIdentifier)
	machineID, err := loadOrCreateMachineIdentifier(identPath)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	platformCfg, err := vz.NewGenericPlatformConfiguration(vz.WithGenericMachineIdentifier(machineID))
	if err != nil {
		return nil, "", false, false, nil, err
	}
	vmCfg.SetPlatformVirtualMachineConfiguration(platformCfg)

	// Storage devices: root disk + additional persistent userdata disks + optional cidata.iso (EFI only).
	var storage []vz.StorageDeviceConfiguration
	rootDiskPath := filepath.Join(instDir, DiskFile)
	rootAtt, err := vz.NewDiskImageStorageDeviceAttachmentWithCacheAndSync(
		rootDiskPath, false, vz.DiskImageCachingModeAutomatic, vz.DiskImageSynchronizationModeFsync,
	)
	if err != nil {
		return nil, "", false, false, nil, fmt.Errorf("attach root disk %s: %w", rootDiskPath, err)
	}
	rootDev, err := vz.NewVirtioBlockDeviceConfiguration(rootAtt)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	storage = append(storage, rootDev)

	for _, diskName := range cfg.AdditionalDisks {
		dataPath, err := EnsureUserDataDisk(home, diskName, 32)
		if err != nil {
			return nil, "", false, false, nil, fmt.Errorf("ensure userdata disk %q: %w", diskName, err)
		}
		att, err := vz.NewDiskImageStorageDeviceAttachmentWithCacheAndSync(
			dataPath, false, vz.DiskImageCachingModeAutomatic, vz.DiskImageSynchronizationModeFsync,
		)
		if err != nil {
			return nil, "", false, false, nil, fmt.Errorf("attach userdata disk %q: %w", diskName, err)
		}
		dev, err := vz.NewVirtioBlockDeviceConfiguration(att)
		if err != nil {
			return nil, "", false, false, nil, err
		}
		_ = dev.SetBlockDeviceIdentifier("lima-" + diskName)
		storage = append(storage, dev)
	}

	cidataPath := filepath.Join(instDir, CIDataISO)
	isoExists := false
	if info, statErr := os.Stat(cidataPath); statErr == nil && info.Size() > 0 {
		isoExists = true
	}
	if shouldAttachCIDataISO(bootMode, isoExists) {
		ciAtt, err := vz.NewDiskImageStorageDeviceAttachment(cidataPath, true)
		if err != nil {
			return nil, "", false, false, nil, fmt.Errorf("attach cidata.iso: %w", err)
		}
		ciDev, err := vz.NewVirtioBlockDeviceConfiguration(ciAtt)
		if err != nil {
			return nil, "", false, false, nil, err
		}
		storage = append(storage, ciDev)
		cidataAttached = true
	}
	vmCfg.SetStorageDevicesVirtualMachineConfiguration(storage)

	// Network device: isolated raw datagram socketpair -> in-process gvisor-tap-vsock.
	netAtt, err := vz.NewFileHandleNetworkDeviceAttachment(netstack.VZFile())
	if err != nil {
		return nil, "", false, false, nil, fmt.Errorf("NewFileHandleNetworkDeviceAttachment: %w", err)
	}
	if mtu := netstack.MTU(); mtu > DefaultMTU {
		if mtuErr := netAtt.SetMaximumTransmissionUnit(mtu); mtuErr != nil {
			return nil, "", false, false, nil, fmt.Errorf("SetMaximumTransmissionUnit(%d): %w", mtu, mtuErr)
		}
	}
	netDev, err := vz.NewVirtioNetworkDeviceConfiguration(netAtt)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	if cfg.GuestIdentity != nil && cfg.GuestIdentity.MACAddress != "" {
		if hw, parseErr := net.ParseMAC(cfg.GuestIdentity.MACAddress); parseErr == nil {
			if vzMAC, macErr := vz.NewMACAddress(hw); macErr == nil {
				netDev.SetMACAddress(vzMAC)
			}
		}
	}
	vmCfg.SetNetworkDevicesVirtualMachineConfiguration([]*vz.VirtioNetworkDeviceConfiguration{netDev})

	// Serial console log (serialv.log), entropy, memory balloon, native AF_VSOCK, and host audio output.
	var serialAttached, entropyAttached, balloonAttached, vsockAttached, soundAttached bool
	serialPath := filepath.Join(instDir, SerialLog)
	if serialAtt, err := vz.NewFileSerialPortAttachment(serialPath, false); err == nil {
		if spCfg, err := vz.NewVirtioConsoleDeviceSerialPortConfiguration(serialAtt); err == nil {
			vmCfg.SetSerialPortsVirtualMachineConfiguration([]*vz.VirtioConsoleDeviceSerialPortConfiguration{spCfg})
			serialAttached = true
		}
	}
	if ent, err := vz.NewVirtioEntropyDeviceConfiguration(); err == nil {
		vmCfg.SetEntropyDevicesVirtualMachineConfiguration([]*vz.VirtioEntropyDeviceConfiguration{ent})
		entropyAttached = true
	}
	if balloon, err := vz.NewVirtioTraditionalMemoryBalloonDeviceConfiguration(); err == nil {
		vmCfg.SetMemoryBalloonDevicesVirtualMachineConfiguration([]vz.MemoryBalloonDeviceConfiguration{balloon})
		balloonAttached = true
	}
	if sockCfg, err := vz.NewVirtioSocketDeviceConfiguration(); err == nil {
		vmCfg.SetSocketDevicesVirtualMachineConfiguration([]vz.SocketDeviceConfiguration{sockCfg})
		vsockAttached = true
	}
	if cfg.AudioOutput {
		if outStream, err := vz.NewVirtioSoundDeviceHostOutputStreamConfiguration(); err == nil {
			if soundCfg, err := vz.NewVirtioSoundDeviceConfiguration(); err == nil {
				soundCfg.SetStreams(outStream)
				vmCfg.SetAudioDevicesVirtualMachineConfiguration([]vz.AudioDeviceConfiguration{soundCfg})
				soundAttached = true
			}
		}
	}

	// VirtioFS: static mounts + dynamic hotplug slots (capped to fit 28-device VZ PCI budget) + optional Rosetta 2.
	var fsDevs []vz.DirectorySharingDeviceConfiguration
	for _, m := range cfg.Mounts {
		if strings.TrimSpace(m.Location) == "" {
			continue
		}
		if _, statErr := os.Stat(m.Location); errors.Is(statErr, os.ErrNotExist) {
			_ = os.MkdirAll(m.Location, 0o750)
		}
		dir, err := vz.NewSharedDirectory(m.Location, !m.Writable)
		if err != nil {
			return nil, "", false, false, nil, fmt.Errorf("shared directory %q: %w", m.Location, err)
		}
		share, err := vz.NewSingleDirectoryShare(dir)
		if err != nil {
			return nil, "", false, false, nil, err
		}
		mp := m.MountPoint
		if mp == "" {
			mp = m.Location
		}
		dev, err := vz.NewVirtioFileSystemDeviceConfiguration(MountTag(m.Location, mp))
		if err != nil {
			return nil, "", false, false, nil, err
		}
		dev.SetDirectoryShare(share)
		fsDevs = append(fsDevs, dev)
	}

	var rosettaDev vz.DirectorySharingDeviceConfiguration
	if cfg.Rosetta {
		if rDev, ok := tryAttachRosetta(logger); ok {
			rosettaDev = rDev
			rosettaActive = true
		}
	}

	pciBudget, err := computeVirtioPCIBudget(VirtioPCIDeviceSpec{
		RootDisk:        true,
		AdditionalDisks: len(cfg.AdditionalDisks),
		CIDataISO:       cidataAttached,
		Network:         true,
		Serial:          serialAttached,
		Entropy:         entropyAttached,
		Balloon:         balloonAttached,
		Vsock:           vsockAttached,
		Sound:           soundAttached,
		StaticMounts:    len(fsDevs),
		Rosetta:         rosettaActive,
	}, HotplugSlotCount)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	if pciBudget.HotplugSlots < HotplugSlotCount && logger != nil {
		logger.Info("dynamically adjusted virtiofs hotplug slots to fit 28-slot VZ PCI budget",
			"hotplug_slots", pciBudget.HotplugSlots,
			"non_hotplug_devices", pciBudget.NonHotplugCount,
			"boot_mode", bootMode,
		)
	}

	fsDevs, hotplugTags, err = appendHotplugDevices(fsDevs, pciBudget.HotplugSlots)
	if err != nil {
		return nil, "", false, false, nil, err
	}
	if rosettaActive {
		fsDevs = append(fsDevs, rosettaDev)
	}
	vmCfg.SetDirectorySharingDevicesVirtualMachineConfiguration(fsDevs)
	return vmCfg, bootMode, rosettaActive, cidataAttached, hotplugTags, nil
}

// buildBootLoader prefers VZLinuxBootLoader (direct kernel boot, skipping UEFI/GRUB)
// when verified kernel/vmlinuz + kernel/initrd.img + kernel/boot.json exist, and
// seamlessly falls back to VZEFIBootLoader (vz-efi) for first boot or legacy disks.
func buildBootLoader(instDir string, cfg *InstanceConfig, logger *slog.Logger) (vz.BootLoader, string, error) {
	if cfg.DirectKernel {
		kDir := filepath.Join(instDir, KernelDir)
		vmlinuz := filepath.Join(kDir, KernelVmlinuz)
		initrd := filepath.Join(kDir, KernelInitrd)
		metaPath := filepath.Join(kDir, KernelMetaFile)
		if meta, err := loadVerifiedKernelMeta(metaPath, vmlinuz, initrd); err == nil {
			cmdline := normalizeDirectKernelCmdline(meta.Cmdline, meta.RootDevice)
			opts := []vz.LinuxBootLoaderOption{}
			if cmdline != "" {
				opts = append(opts, vz.WithCommandLine(cmdline))
			}
			if _, statErr := os.Stat(initrd); statErr == nil {
				opts = append(opts, vz.WithInitrd(initrd))
			}
			bl, err := vz.NewLinuxBootLoader(vmlinuz, opts...)
			if err == nil {
				return bl, "direct-kernel", nil
			}
			if logger != nil {
				logger.Warn("direct kernel bootloader init failed; falling back to EFI", "err", err)
			}
		}
	}

	efiPath := filepath.Join(instDir, VZEFI)
	var store *vz.EFIVariableStore
	var err error
	if _, statErr := os.Stat(efiPath); errors.Is(statErr, os.ErrNotExist) {
		store, err = vz.NewEFIVariableStore(efiPath, vz.WithCreatingEFIVariableStore())
	} else {
		store, err = vz.NewEFIVariableStore(efiPath)
	}
	if err != nil {
		return nil, "", fmt.Errorf("init EFI variable store: %w", err)
	}
	bl, err := vz.NewEFIBootLoader(vz.WithEFIVariableStore(store))
	if err != nil {
		return nil, "", fmt.Errorf("NewEFIBootLoader: %w", err)
	}
	return bl, "efi", nil
}

func loadVerifiedKernelMeta(metaPath, vmlinuz, initrd string) (*BootKernelMeta, error) {
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return nil, err
	}
	var meta BootKernelMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, err
	}
	if meta.VmlinuzSHA256 == "" {
		return nil, errors.New("missing vmlinuz hash")
	}
	if got, err := fileSHA256(vmlinuz); err != nil || got != meta.VmlinuzSHA256 {
		return nil, errors.New("vmlinuz hash mismatch")
	}
	if meta.InitrdSHA256 != "" {
		if got, err := fileSHA256(initrd); err != nil || got != meta.InitrdSHA256 {
			return nil, errors.New("initrd hash mismatch")
		}
	}
	return &meta, nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func loadOrCreateMachineIdentifier(path string) (*vz.GenericMachineIdentifier, error) {
	if info, err := os.Stat(path); err == nil && info.Size() > 0 {
		return vz.NewGenericMachineIdentifierWithDataPath(path)
	}
	id, err := vz.NewGenericMachineIdentifier()
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, id.DataRepresentation(), 0o600); err != nil {
		return nil, err
	}
	return id, nil
}

func tryAttachRosetta(logger *slog.Logger) (vz.DirectorySharingDeviceConfiguration, bool) {
	avail := vz.LinuxRosettaDirectoryShareAvailability()
	if avail != vz.LinuxRosettaAvailabilityInstalled {
		return nil, false
	}
	rosettaShare, err := vz.NewLinuxRosettaDirectoryShare()
	if err != nil {
		if logger != nil {
			logger.Warn("Rosetta share creation failed", "err", err)
		}
		return nil, false
	}
	if cacheOpt, err := vz.NewLinuxRosettaUnixSocketCachingOptions("/run/rosettad/rosetta.sock"); err == nil {
		rosettaShare.SetOptions(cacheOpt)
	}
	cfg, err := vz.NewVirtioFileSystemDeviceConfiguration("rosetta")
	if err != nil {
		return nil, false
	}
	cfg.SetDirectoryShare(rosettaShare)
	return cfg, true
}

func validateSuspendState(
	home, instDir string,
	cfg *InstanceConfig,
	bootMode string,
	rosettaActive bool,
	cidataAttached bool,
	hotplugSlots int,
	statePath, metaPath string,
	logger *slog.Logger,
) bool {
	_, ok := loadValidSuspendState(home, instDir, cfg, bootMode, rosettaActive, cidataAttached, hotplugSlots, statePath, metaPath, logger)
	return ok
}

func loadValidSuspendState(
	home, instDir string,
	cfg *InstanceConfig,
	bootMode string,
	rosettaActive bool,
	cidataAttached bool,
	hotplugSlots int,
	statePath, metaPath string,
	logger *slog.Logger,
) (*SuspendStateMeta, bool) {
	if info, err := os.Stat(statePath); err != nil || info.Size() == 0 {
		return nil, false
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return nil, false
	}
	var meta SuspendStateMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, false
	}
	if meta.ConfigHash != cfg.ConfigFingerprint() || meta.BootMode != bootMode || meta.RosettaActive != rosettaActive {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to config change")
		}
		return nil, false
	}
	if meta.HotplugSlots != hotplugSlots || meta.CIDataAttached != cidataAttached {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to PCI device topology change",
				"saved_hotplug_slots", meta.HotplugSlots,
				"current_hotplug_slots", hotplugSlots,
				"saved_cidata", meta.CIDataAttached,
				"current_cidata", cidataAttached,
			)
		}
		return nil, false
	}
	diskInfo, err := os.Stat(filepath.Join(instDir, DiskFile))
	if err != nil || diskInfo.Size() != meta.DiskSize || diskInfo.ModTime().Unix() != meta.DiskModUnix {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to root disk change")
		}
		return nil, false
	}
	if len(cfg.AdditionalDisks) > 0 {
		if len(meta.AdditionalDisks) > 0 {
			if len(meta.AdditionalDisks) != len(cfg.AdditionalDisks) {
				if logger != nil {
					logger.Info("invalidating stale suspend state due to additional disk count mismatch",
						"saved", len(meta.AdditionalDisks), "configured", len(cfg.AdditionalDisks))
				}
				return nil, false
			}
			for i, diskName := range cfg.AdditionalDisks {
				saved := meta.AdditionalDisks[i]
				if saved.Name != diskName || saved.Size < 0 {
					if logger != nil {
						logger.Info("invalidating stale suspend state due to additional disk order/name change",
							"index", i, "saved", saved.Name, "configured", diskName)
					}
					return nil, false
				}
				udPath := filepath.Join(UserDataDiskDir(home, diskName), DataDiskFile)
				udInfo, statErr := os.Stat(udPath)
				if statErr != nil || udInfo.Size() != saved.Size || udInfo.ModTime().Unix() != saved.ModUnix {
					if logger != nil {
						logger.Info("invalidating stale suspend state due to additional disk change (e.g. snapshot rollback)",
							"disk", diskName)
					}
					return nil, false
				}
			}
		} else {
			// Backward compatibility for legacy single-disk suspend metadata.
			if len(cfg.AdditionalDisks) > 1 {
				if logger != nil {
					logger.Info("invalidating legacy suspend state lacking multi-disk metadata",
						"configured", len(cfg.AdditionalDisks))
				}
				return nil, false
			}
			udPath := filepath.Join(UserDataDiskDir(home, cfg.AdditionalDisks[0]), DataDiskFile)
			if udInfo, err := os.Stat(udPath); err != nil || udInfo.Size() != meta.UserDataSize || udInfo.ModTime().Unix() != meta.UserDataMod {
				if logger != nil {
					logger.Info("invalidating stale suspend state due to userdata disk change (e.g. snapshot rollback)")
				}
				return nil, false
			}
		}
	} else if len(meta.AdditionalDisks) > 0 {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to removed additional disks")
		}
		return nil, false
	}
	return &meta, true
}

func (m *Machine) watchState(targetVM *vz.VirtualMachine) {
	if targetVM == nil {
		return
	}
	notifyCh := targetVM.StateChangedNotify()
	if cur := targetVM.State(); cur == vz.VirtualMachineStateStopped || cur == vz.VirtualMachineStateError {
		m.markStoppedForVM(targetVM)
		return
	}
	for state := range notifyCh {
		if state == vz.VirtualMachineStateStopped || state == vz.VirtualMachineStateError {
			m.markStoppedForVM(targetVM)
			return
		}
	}
}

func (m *Machine) markStopped() {
	m.markStoppedForVM(nil)
}

func (m *Machine) markStoppedForVM(targetVM *vz.VirtualMachine) {
	m.mu.Lock()
	if targetVM != nil && m.vm != targetVM {
		m.mu.Unlock()
		return
	}
	if !m.stopped {
		m.stopped = true
		close(m.doneCh)
	}
	m.mu.Unlock()
}

// Done closes when the VM enters Stopped or Error state.
func (m *Machine) Done() <-chan struct{} { return m.doneCh }

// BootMode returns "direct-kernel" or "efi".
func (m *Machine) BootMode() string { return m.bootMode }

// Resumed reports whether this VM booted via instant VZ state restore.
func (m *Machine) Resumed() bool { return m.resumed }

// RosettaActive reports whether Apple Rosetta 2 for Linux is attached.
func (m *Machine) RosettaActive() bool { return m.rosettaActive }

// Hotplug returns the 16-slot VirtioFS hotplug pool.
func (m *Machine) Hotplug() *HotplugPool { return m.hotplug }

// Vsock returns the native AF_VSOCK bridge.
func (m *Machine) Vsock() *VsockBridge { return m.vsock }

// RPC returns the persistent AF_VSOCK NDJSON RPC client bound to ws-sessiond:9001.
func (m *Machine) RPC() *persistentVsockRPC { return m.rpc }

// SetMemoryTarget adjusts the Virtio memory balloon target size in bytes.
func (m *Machine) SetMemoryTarget(ctx context.Context, target uint64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if target < 512<<20 || target > uint64(m.cfg.MemoryBytes) || target%(1<<20) != 0 {
		return errors.New("memory target outside VM capacity")
	}
	if m.vm == nil || m.vm.State() != vz.VirtualMachineStateRunning {
		return errors.New("VM is not running")
	}
	for _, dev := range m.vm.MemoryBalloonDevices() {
		if balloon := vz.AsVirtioTraditionalMemoryBalloonDevice(dev); balloon != nil {
			// go-vz v3.7.1 wraps a borrowed NSArray member with a releasing finalizer.
			runtime.SetFinalizer(balloon, nil)
			balloon.SetTargetVirtualMachineMemorySize(target)
			runtime.KeepAlive(m.vm)
			return nil
		}
	}
	return errors.New("memory balloon unavailable")
}

const (
	suspendBalloonMaxWait        = 2500 * time.Millisecond
	suspendBalloonPollInterval   = 100 * time.Millisecond
	suspendBalloonLegacyWait     = 600 * time.Millisecond
	suspendBalloonStableDelta    = uint64(32 << 20)  // 32 MiB
	suspendAvailConvergedCeiling = uint64(192 << 20) // 192 MiB
	suspendMinTargetBytes        = uint64(1024 << 20)
)

type suspendPrepDeps struct {
	prepareSuspend  func(ctx context.Context) (*guestd.PrepareSuspendResult, error)
	setMemoryTarget func(ctx context.Context, target uint64) error
	sampleResources func(ctx context.Context) (*guestd.ResourcesSampleResult, error)
	maxWait         time.Duration
	pollInterval    time.Duration
	legacyWait      time.Duration
}

func absDiffU64(a, b uint64) uint64 {
	if a >= b {
		return a - b
	}
	return b - a
}

// squeezeBalloonBeforeSuspend flushes guest dirty buffers & drops clean page
// cache via "system.prepare_suspend", shrinks the Virtio memory balloon target,
// and dynamically polls "resources.sample" until balloon reclamation converges
// (or maxWait expires) before VZ Pause snapshots memory to disk.
func squeezeBalloonBeforeSuspend(ctx context.Context, memBytes uint64, deps suspendPrepDeps, logger *slog.Logger) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	maxWait := deps.maxWait
	if maxWait <= 0 {
		maxWait = suspendBalloonMaxWait
	}
	pollInterval := deps.pollInterval
	if pollInterval <= 0 {
		pollInterval = suspendBalloonPollInterval
	}
	legacyWait := deps.legacyWait
	if legacyWait <= 0 {
		legacyWait = suspendBalloonLegacyWait
	}

	start := time.Now()
	var cachesDropped bool
	var baseline *guestd.ResourcesSampleResult

	if deps.prepareSuspend != nil {
		prepCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		prepRes, prepErr := deps.prepareSuspend(prepCtx)
		cancel()
		if prepErr == nil && prepRes != nil {
			cachesDropped = prepRes.CachesDropped
			baseline = &guestd.ResourcesSampleResult{
				MemTotalBytes:     prepRes.MemTotalBytes,
				MemAvailableBytes: prepRes.MemAvailableBytes,
				BalloonBytes:      prepRes.BalloonBytes,
			}
		} else if prepErr != nil && logger != nil {
			logger.Info("guest system.prepare_suspend skipped", "err", prepErr)
		}
	}

	if memBytes <= suspendMinTargetBytes || deps.setMemoryTarget == nil {
		return ctx.Err()
	}
	if err := deps.setMemoryTarget(ctx, suspendMinTargetBytes); err != nil {
		if logger != nil {
			logger.Warn("set balloon target before suspend failed", "err", err)
		}
		return ctx.Err()
	}

	// If no resource sampler is wired, fall back to a brief bounded settle delay.
	if deps.sampleResources == nil {
		select {
		case <-time.After(legacyWait):
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	wantBalloon := memBytes - suspendMinTargetBytes
	deadline := time.Now().Add(maxWait)
	legacyDeadline := time.Now().Add(legacyWait)
	prev := baseline
	var latest *guestd.ResourcesSampleResult
	stableCount := 0
	anySampleOK := false

	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case now := <-ticker.C:
			if !now.Before(deadline) {
				if logger != nil && latest != nil {
					logger.Info("suspend balloon wait reached cap",
						"elapsed_ms", time.Since(start).Milliseconds(),
						"balloon_mib", latest.BalloonBytes>>20,
						"avail_mib", latest.MemAvailableBytes>>20,
						"caches_dropped", cachesDropped,
					)
				}
				return nil
			}
			sampleCtx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
			curr, err := deps.sampleResources(sampleCtx)
			cancel()
			if err != nil || curr == nil {
				// Older ws-sessiond without resources.sample: keep the legacy 600ms
				// settle budget instead of stalling up to 2.5s.
				if !anySampleOK && !now.Before(legacyDeadline) {
					return nil
				}
				continue
			}
			anySampleOK = true
			latest = curr

			// Reached full requested balloon target (within 32 MiB).
			if curr.BalloonBytes+suspendBalloonStableDelta >= wantBalloon {
				if logger != nil {
					logger.Info("suspend balloon reached target",
						"elapsed_ms", time.Since(start).Milliseconds(),
						"balloon_mib", curr.BalloonBytes>>20,
						"avail_mib", curr.MemAvailableBytes>>20,
						"caches_dropped", cachesDropped,
					)
				}
				return nil
			}

			if prev != nil {
				balloonDelta := absDiffU64(curr.BalloonBytes, prev.BalloonBytes)
				availDelta := absDiffU64(curr.MemAvailableBytes, prev.MemAvailableBytes)
				if balloonDelta < suspendBalloonStableDelta {
					stableCount++
					availConverged := curr.MemAvailableBytes > 0 &&
						curr.MemAvailableBytes <= suspendAvailConvergedCeiling &&
						availDelta < suspendBalloonStableDelta
					if stableCount >= 2 || availConverged {
						if logger != nil {
							logger.Info("suspend balloon converged early",
								"elapsed_ms", time.Since(start).Milliseconds(),
								"balloon_mib", curr.BalloonBytes>>20,
								"avail_mib", curr.MemAvailableBytes>>20,
								"caches_dropped", cachesDropped,
							)
						}
						return nil
					}
				} else {
					stableCount = 0
				}
			}
			prev = curr
		}
	}
}

const memoryTargetAlignBytes = uint64(1 << 20) // 1 MiB alignment required by VZ memory balloon

// resolvePreSuspendMemoryTarget reads the active working memory target from
// cage-resources.json before suspend squeezes the balloon to 1 GiB. Falls back
// to maxMemoryBytes when unavailable or outside [suspendMinTargetBytes, maxMemoryBytes],
// always aligned to 1 MiB.
func resolvePreSuspendMemoryTarget(instDir string, maxMemoryBytes int64) uint64 {
	if maxMemoryBytes <= 0 {
		return 0
	}
	maxBytes := uint64(maxMemoryBytes)
	capAligned := (maxBytes / memoryTargetAlignBytes) * memoryTargetAlignBytes
	if st, err := cage.ReadResourceStatus(instDir); err == nil &&
		st.Target >= suspendMinTargetBytes && st.Target <= maxBytes {
		aligned := (st.Target / memoryTargetAlignBytes) * memoryTargetAlignBytes
		if aligned >= suspendMinTargetBytes && aligned <= capAligned {
			return aligned
		}
	}
	return capAligned
}

// resolvePostResumeMemoryTarget validates meta.PreSuspendMemoryTarget upon instant
// resume, falling back to maxMemoryBytes when 0 or out of bounds, aligned to 1 MiB.
func resolvePostResumeMemoryTarget(preSuspendTarget uint64, maxMemoryBytes int64) uint64 {
	if maxMemoryBytes <= 0 {
		return 0
	}
	maxBytes := uint64(maxMemoryBytes)
	capAligned := (maxBytes / memoryTargetAlignBytes) * memoryTargetAlignBytes
	if preSuspendTarget >= suspendMinTargetBytes && preSuspendTarget <= maxBytes {
		aligned := (preSuspendTarget / memoryTargetAlignBytes) * memoryTargetAlignBytes
		if aligned >= suspendMinTargetBytes && aligned <= capAligned {
			return aligned
		}
	}
	return capAligned
}

func captureSuspendStateMeta(
	home, instDir string,
	cfg *InstanceConfig,
	sshPort int,
	bootMode string,
	rosettaActive bool,
	cidataAttached bool,
	hotplugSlots int,
	preSuspendMemTarget uint64,
) SuspendStateMeta {
	meta := SuspendStateMeta{
		ConfigHash:             cfg.ConfigFingerprint(),
		SSHLocalPort:           sshPort,
		BootMode:               bootMode,
		RosettaActive:          rosettaActive,
		HotplugSlots:           hotplugSlots,
		CIDataAttached:         cidataAttached,
		PreSuspendMemoryTarget: preSuspendMemTarget,
		SavedAt:                time.Now().UTC(),
	}
	if info, err := os.Stat(filepath.Join(instDir, DiskFile)); err == nil {
		meta.DiskSize = info.Size()
		meta.DiskModUnix = info.ModTime().Unix()
	}
	if len(cfg.AdditionalDisks) > 0 {
		disks := make([]SuspendDiskState, 0, len(cfg.AdditionalDisks))
		for i, diskName := range cfg.AdditionalDisks {
			udPath := filepath.Join(UserDataDiskDir(home, diskName), DataDiskFile)
			if udInfo, err := os.Stat(udPath); err == nil {
				disks = append(disks, SuspendDiskState{
					Name:    diskName,
					Size:    udInfo.Size(),
					ModUnix: udInfo.ModTime().Unix(),
				})
				if i == 0 {
					meta.UserDataSize = udInfo.Size()
					meta.UserDataMod = udInfo.ModTime().Unix()
				}
			} else {
				disks = append(disks, SuspendDiskState{
					Name: diskName,
					Size: -1,
				})
			}
		}
		meta.AdditionalDisks = disks
	}
	return meta
}

func restorePreSuspendBalloon(preSuspendTarget uint64, setMemoryTarget func(context.Context, uint64) error) {
	if preSuspendTarget >= 512<<20 && setMemoryTarget != nil {
		_ = setMemoryTarget(context.Background(), preSuspendTarget)
	}
}

func squeezeBalloonOrRestore(ctx context.Context, memBytes, preSuspendTarget uint64, deps suspendPrepDeps, logger *slog.Logger) error {
	squeezed := false
	origSet := deps.setMemoryTarget
	if origSet != nil {
		deps.setMemoryTarget = func(callCtx context.Context, target uint64) error {
			if err := origSet(callCtx, target); err != nil {
				return err
			}
			squeezed = true
			return nil
		}
	}
	if err := squeezeBalloonBeforeSuspend(ctx, memBytes, deps, logger); err != nil {
		if squeezed {
			restorePreSuspendBalloon(preSuspendTarget, origSet)
		}
		return err
	}
	return nil
}

// Suspend drops clean guest page cache, squeezes idle guest memory via balloon
// until convergence, pauses the VM, atomically writes vz-state.vzmstate +
// vz-state.meta.json, and cleanly stops the VM so the next Start instant-resumes.
func (m *Machine) Suspend(ctx context.Context) error {
	if m.vm == nil || m.vm.State() != vz.VirtualMachineStateRunning {
		return errors.New("VM is not running")
	}
	if !m.vm.CanPause() {
		return errors.New("VM cannot pause in current state")
	}

	preSuspendTarget := resolvePreSuspendMemoryTarget(m.instDir, m.cfg.MemoryBytes)
	restoreBalloonOnAbort := func() {
		restorePreSuspendBalloon(preSuspendTarget, m.SetMemoryTarget)
	}

	var prepDeps suspendPrepDeps
	prepDeps.setMemoryTarget = m.SetMemoryTarget
	if m.rpc != nil {
		prepDeps.prepareSuspend = m.rpc.PrepareSuspend
		prepDeps.sampleResources = m.rpc.SampleResources
	}
	if err := squeezeBalloonOrRestore(ctx, uint64(m.cfg.MemoryBytes), preSuspendTarget, prepDeps, m.logger); err != nil {
		return err
	}

	if err := m.vm.Pause(); err != nil {
		restoreBalloonOnAbort()
		return fmt.Errorf("VZ Pause: %w", err)
	}

	statePath := filepath.Join(m.instDir, SuspendStateFile)
	tmpState := statePath + ".tmp"
	_ = os.Remove(tmpState)
	if err := m.vm.SaveMachineStateToPath(tmpState); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		restoreBalloonOnAbort()
		return fmt.Errorf("VZ SaveMachineStateToPath: %w", err)
	}
	if err := os.Chmod(tmpState, 0o600); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		restoreBalloonOnAbort()
		return err
	}
	if err := os.Rename(tmpState, statePath); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		restoreBalloonOnAbort()
		return err
	}

	meta := captureSuspendStateMeta(
		m.home, m.instDir, m.cfg, m.netstack.SSHLocalPort(),
		m.bootMode, m.rosettaActive, m.cidataAttached, m.hotplugSlots, preSuspendTarget,
	)
	if raw, err := json.MarshalIndent(meta, "", "  "); err == nil {
		metaPath := filepath.Join(m.instDir, SuspendMetaFile)
		tmpMeta := metaPath + ".tmp"
		if os.WriteFile(tmpMeta, raw, 0o600) == nil {
			_ = os.Rename(tmpMeta, metaPath)
		}
	}

	// Stop paused VM process cleanly; state is safely persisted on disk.
	if m.rpc != nil {
		_ = m.rpc.Close()
	}
	m.vsock.Close()
	if m.hotplug != nil {
		m.hotplug.Close()
	}
	_ = m.vm.Stop()
	m.markStopped()
	return nil
}

// Stop gracefully requests guest ACPI shutdown (waiting up to timeout) before
// hard-stopping the VM.
func (m *Machine) Stop(timeout time.Duration) error {
	if m == nil || m.vm == nil {
		return nil
	}
	defer func() {
		if m.rpc != nil {
			_ = m.rpc.Close()
		}
		m.vsock.Close()
		if m.hotplug != nil {
			m.hotplug.Close()
		}
		m.markStopped()
	}()
	if m.vm.State() == vz.VirtualMachineStateStopped {
		return nil
	}
	if timeout <= 0 {
		timeout = 12 * time.Second
	}
	if m.vm.CanRequestStop() {
		if _, err := m.vm.RequestStop(); err == nil {
			select {
			case <-m.doneCh:
				return nil
			case <-time.After(timeout):
			}
		}
	}
	if m.vm.CanStop() {
		return m.vm.Stop()
	}
	return nil
}
