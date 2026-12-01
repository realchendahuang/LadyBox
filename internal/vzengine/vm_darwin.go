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
)

// Machine wraps a live Apple Virtualization.framework Linux VM with:
//   - Direct Linux Kernel Boot (VZLinuxBootLoader) + EFI fallback (VZEFIBootLoader)
//   - Native Suspend / Instant Resume (SaveMachineStateToPath / RestoreMachineStateFromURL)
//   - 16-slot VirtioFS zero-restart hotplug
//   - Rosetta 2 for Linux (VZLinuxRosettaDirectoryShare)
//   - Dynamic memory balloon (SetMemoryTarget)
//   - Native AF_VSOCK bridge (RPC, TCP dial, HostBridge reverse tunnel)
type Machine struct {
	home          string
	instDir       string
	cfg           *InstanceConfig
	vm            *vz.VirtualMachine
	hotplug       *HotplugPool
	vsock         *VsockBridge
	netstack      *Netstack
	bootMode      string
	rosettaActive bool
	resumed       bool
	logger        *slog.Logger

	mu      sync.Mutex
	stopped bool
	doneCh  chan struct{}
}

// StartMachine assembles and launches (or instant-resumes) the macOS VZ Linux VM.
func StartMachine(ctx context.Context, home, instDir string, cfg *InstanceConfig, netstack *Netstack, logger *slog.Logger) (*Machine, error) {
	vmCfg, bootMode, rosettaActive, hotplugTags, err := buildVZConfig(home, instDir, cfg, netstack, logger)
	if err != nil {
		return nil, err
	}

	// Check if a valid instant-resume state file exists before creating the VM.
	statePath := filepath.Join(instDir, SuspendStateFile)
	metaPath := filepath.Join(instDir, SuspendMetaFile)
	canResume := cfg.FastSuspend && validateSuspendState(home, instDir, cfg, bootMode, rosettaActive, statePath, metaPath, logger)

	vzVM, hotplug, err := newVirtualMachineWithHotplug(vmCfg, hotplugTags)
	if err != nil {
		return nil, fmt.Errorf("create VZVirtualMachine: %w", err)
	}

	m := &Machine{
		home:          home,
		instDir:       instDir,
		cfg:           cfg,
		vm:            vzVM,
		hotplug:       hotplug,
		vsock:         NewVsockBridge(vzVM, logger),
		netstack:      netstack,
		bootMode:      bootMode,
		rosettaActive: rosettaActive,
		logger:        logger,
		doneCh:        make(chan struct{}),
	}

	if err := m.vsock.StartReverseListener(ctx); err != nil && logger != nil {
		logger.Warn("vsock reverse listener unavailable", "err", err)
	}

	// Monitor VM state transitions to signal shutdown/crash cleanly.
	go m.watchState()

	if canResume {
		if err := vzVM.RestoreMachineStateFromURL(statePath); err == nil {
			if resumeErr := vzVM.Resume(); resumeErr == nil {
				m.resumed = true
				// Consume the one-shot suspend state so it can never be replayed after disk writes diverge.
				_ = os.Remove(statePath)
				_ = os.Remove(metaPath)
				if logger != nil {
					logger.Info("VM instant-resumed from native VZ state snapshot", "boot_mode", bootMode)
				}
				return m, nil
			} else if logger != nil {
				logger.Warn("VZ Resume after Restore failed; falling back to cold boot", "err", resumeErr)
			}
		} else if logger != nil {
			logger.Warn("VZ RestoreMachineStateFromURL failed; falling back to cold boot", "err", err)
		}
		// Clean invalid/stale suspend state and rebuild fresh VM for clean cold boot.
		_ = os.Remove(statePath)
		_ = os.Remove(metaPath)
		m.vsock.Close()
		if m.hotplug != nil {
			m.hotplug.Close()
		}
		vzVM, hotplug, err = newVirtualMachineWithHotplug(vmCfg, hotplugTags)
		if err != nil {
			return nil, fmt.Errorf("recreate VZVirtualMachine for cold boot: %w", err)
		}
		m.vm = vzVM
		m.hotplug = hotplug
		m.vsock = NewVsockBridge(vzVM, logger)
		_ = m.vsock.StartReverseListener(ctx)
		go m.watchState()
	}

	if err := vzVM.Start(); err != nil {
		m.vsock.Close()
		if m.hotplug != nil {
			m.hotplug.Close()
		}
		return nil, fmt.Errorf("VZVirtualMachine.Start (%s): %w", bootMode, err)
	}
	if logger != nil {
		logger.Info("VM booted", "boot_mode", bootMode, "rosetta", rosettaActive)
	}
	return m, nil
}

func buildVZConfig(home, instDir string, cfg *InstanceConfig, netstack *Netstack, logger *slog.Logger) (
	vmCfg *vz.VirtualMachineConfiguration,
	bootMode string,
	rosettaActive bool,
	hotplugTags []string,
	err error,
) {
	bootLoader, bootMode, err := buildBootLoader(instDir, cfg, logger)
	if err != nil {
		return nil, "", false, nil, err
	}

	vmCfg, err = vz.NewVirtualMachineConfiguration(bootLoader, uint(cfg.CPUs), uint64(cfg.MemoryBytes))
	if err != nil {
		return nil, "", false, nil, fmt.Errorf("NewVirtualMachineConfiguration: %w", err)
	}

	// Persistent Apple VZ machine identifier (required for stable guest identity & Save/Restore).
	identPath := filepath.Join(instDir, VZIdentifier)
	machineID, err := loadOrCreateMachineIdentifier(identPath)
	if err != nil {
		return nil, "", false, nil, err
	}
	platformCfg, err := vz.NewGenericPlatformConfiguration(vz.WithGenericMachineIdentifier(machineID))
	if err != nil {
		return nil, "", false, nil, err
	}
	vmCfg.SetPlatformVirtualMachineConfiguration(platformCfg)

	// Storage devices: root disk + additional persistent userdata disks + optional cidata.iso.
	var storage []vz.StorageDeviceConfiguration
	rootDiskPath := filepath.Join(instDir, DiskFile)
	rootAtt, err := vz.NewDiskImageStorageDeviceAttachmentWithCacheAndSync(
		rootDiskPath, false, vz.DiskImageCachingModeAutomatic, vz.DiskImageSynchronizationModeFsync,
	)
	if err != nil {
		return nil, "", false, nil, fmt.Errorf("attach root disk %s: %w", rootDiskPath, err)
	}
	rootDev, err := vz.NewVirtioBlockDeviceConfiguration(rootAtt)
	if err != nil {
		return nil, "", false, nil, err
	}
	storage = append(storage, rootDev)

	for _, diskName := range cfg.AdditionalDisks {
		dataPath, err := EnsureUserDataDisk(home, diskName, 32)
		if err != nil {
			return nil, "", false, nil, fmt.Errorf("ensure userdata disk %q: %w", diskName, err)
		}
		att, err := vz.NewDiskImageStorageDeviceAttachmentWithCacheAndSync(
			dataPath, false, vz.DiskImageCachingModeAutomatic, vz.DiskImageSynchronizationModeFsync,
		)
		if err != nil {
			return nil, "", false, nil, fmt.Errorf("attach userdata disk %q: %w", diskName, err)
		}
		dev, err := vz.NewVirtioBlockDeviceConfiguration(att)
		if err != nil {
			return nil, "", false, nil, err
		}
		_ = dev.SetBlockDeviceIdentifier("lima-" + diskName)
		storage = append(storage, dev)
	}

	cidataPath := filepath.Join(instDir, CIDataISO)
	if info, statErr := os.Stat(cidataPath); statErr == nil && info.Size() > 0 {
		ciAtt, err := vz.NewDiskImageStorageDeviceAttachment(cidataPath, true)
		if err != nil {
			return nil, "", false, nil, fmt.Errorf("attach cidata.iso: %w", err)
		}
		ciDev, err := vz.NewVirtioBlockDeviceConfiguration(ciAtt)
		if err != nil {
			return nil, "", false, nil, err
		}
		storage = append(storage, ciDev)
	}
	vmCfg.SetStorageDevicesVirtualMachineConfiguration(storage)

	// Network device: isolated raw datagram socketpair -> in-process gvisor-tap-vsock.
	netAtt, err := vz.NewFileHandleNetworkDeviceAttachment(netstack.VZFile())
	if err != nil {
		return nil, "", false, nil, fmt.Errorf("NewFileHandleNetworkDeviceAttachment: %w", err)
	}
	netDev, err := vz.NewVirtioNetworkDeviceConfiguration(netAtt)
	if err != nil {
		return nil, "", false, nil, err
	}
	if cfg.GuestIdentity != nil && cfg.GuestIdentity.MACAddress != "" {
		if hw, parseErr := net.ParseMAC(cfg.GuestIdentity.MACAddress); parseErr == nil {
			if vzMAC, macErr := vz.NewMACAddress(hw); macErr == nil {
				netDev.SetMACAddress(vzMAC)
			}
		}
	}
	vmCfg.SetNetworkDevicesVirtualMachineConfiguration([]*vz.VirtioNetworkDeviceConfiguration{netDev})

	// VirtioFS: static mounts + 16 hotplug slots + optional Apple Rosetta 2 for Linux.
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
			return nil, "", false, nil, fmt.Errorf("shared directory %q: %w", m.Location, err)
		}
		share, err := vz.NewSingleDirectoryShare(dir)
		if err != nil {
			return nil, "", false, nil, err
		}
		mp := m.MountPoint
		if mp == "" {
			mp = m.Location
		}
		dev, err := vz.NewVirtioFileSystemDeviceConfiguration(MountTag(m.Location, mp))
		if err != nil {
			return nil, "", false, nil, err
		}
		dev.SetDirectoryShare(share)
		fsDevs = append(fsDevs, dev)
	}
	fsDevs, hotplugTags, err = appendHotplugDevices(fsDevs)
	if err != nil {
		return nil, "", false, nil, err
	}
	if cfg.Rosetta && runtime.GOARCH == "arm64" {
		if rosettaDev, ok := tryAttachRosetta(logger); ok {
			fsDevs = append(fsDevs, rosettaDev)
			rosettaActive = true
		}
	}
	vmCfg.SetDirectorySharingDevicesVirtualMachineConfiguration(fsDevs)

	// Serial console log (serialv.log).
	serialPath := filepath.Join(instDir, SerialLog)
	if serialAtt, err := vz.NewFileSerialPortAttachment(serialPath, false); err == nil {
		if spCfg, err := vz.NewVirtioConsoleDeviceSerialPortConfiguration(serialAtt); err == nil {
			vmCfg.SetSerialPortsVirtualMachineConfiguration([]*vz.VirtioConsoleDeviceSerialPortConfiguration{spCfg})
		}
	}

	// Entropy, dynamic memory balloon, native AF_VSOCK, and host audio output.
	if ent, err := vz.NewVirtioEntropyDeviceConfiguration(); err == nil {
		vmCfg.SetEntropyDevicesVirtualMachineConfiguration([]*vz.VirtioEntropyDeviceConfiguration{ent})
	}
	if balloon, err := vz.NewVirtioTraditionalMemoryBalloonDeviceConfiguration(); err == nil {
		vmCfg.SetMemoryBalloonDevicesVirtualMachineConfiguration([]vz.MemoryBalloonDeviceConfiguration{balloon})
	}
	if sockCfg, err := vz.NewVirtioSocketDeviceConfiguration(); err == nil {
		vmCfg.SetSocketDevicesVirtualMachineConfiguration([]vz.SocketDeviceConfiguration{sockCfg})
	}
	if outStream, err := vz.NewVirtioSoundDeviceHostOutputStreamConfiguration(); err == nil {
		if soundCfg, err := vz.NewVirtioSoundDeviceConfiguration(); err == nil {
			soundCfg.SetStreams(outStream)
			vmCfg.SetAudioDevicesVirtualMachineConfiguration([]vz.AudioDeviceConfiguration{soundCfg})
		}
	}

	if ok, valErr := vmCfg.Validate(); !ok || valErr != nil {
		return nil, "", false, nil, fmt.Errorf("validate VZ configuration: %w", valErr)
	}
	return vmCfg, bootMode, rosettaActive, hotplugTags, nil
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
			cmdline := strings.TrimSpace(meta.Cmdline)
			if cmdline == "" && meta.RootDevice != "" {
				cmdline = fmt.Sprintf("root=%s rw console=hvc0 quiet", meta.RootDevice)
			}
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

func validateSuspendState(home, instDir string, cfg *InstanceConfig, bootMode string, rosettaActive bool, statePath, metaPath string, logger *slog.Logger) bool {
	if info, err := os.Stat(statePath); err != nil || info.Size() == 0 {
		return false
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return false
	}
	var meta SuspendStateMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	if meta.ConfigHash != cfg.ConfigFingerprint() || meta.BootMode != bootMode || meta.RosettaActive != rosettaActive {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to config change")
		}
		return false
	}
	diskInfo, err := os.Stat(filepath.Join(instDir, DiskFile))
	if err != nil || diskInfo.Size() != meta.DiskSize || diskInfo.ModTime().Unix() != meta.DiskModUnix {
		if logger != nil {
			logger.Info("invalidating stale suspend state due to root disk change")
		}
		return false
	}
	if len(cfg.AdditionalDisks) > 0 {
		udPath := filepath.Join(UserDataDiskDir(home, cfg.AdditionalDisks[0]), DataDiskFile)
		if udInfo, err := os.Stat(udPath); err != nil || udInfo.Size() != meta.UserDataSize || udInfo.ModTime().Unix() != meta.UserDataMod {
			if logger != nil {
				logger.Info("invalidating stale suspend state due to userdata disk change (e.g. snapshot rollback)")
			}
			return false
		}
	}
	return true
}

func (m *Machine) watchState() {
	for state := range m.vm.StateChangedNotify() {
		if state == vz.VirtualMachineStateStopped || state == vz.VirtualMachineStateError {
			m.markStopped()
			return
		}
	}
}

func (m *Machine) markStopped() {
	m.mu.Lock()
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

// Suspend compresses idle guest memory via balloon, pauses the VM, atomically
// writes vz-state.vzmstate + vz-state.meta.json, and cleanly stops the VM so
// the next Start instant-resumes in ~1-2s.
func (m *Machine) Suspend(ctx context.Context) error {
	if m.vm == nil || m.vm.State() != vz.VirtualMachineStateRunning {
		return errors.New("VM is not running")
	}
	if !m.vm.CanPause() {
		return errors.New("VM cannot pause in current state")
	}

	// Best-effort balloon squeeze before saving state to keep snapshot small and fast.
	minTarget := uint64(1024 << 20)
	if uint64(m.cfg.MemoryBytes) > minTarget {
		_ = m.SetMemoryTarget(ctx, minTarget)
		select {
		case <-time.After(600 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	if err := m.vm.Pause(); err != nil {
		return fmt.Errorf("VZ Pause: %w", err)
	}

	statePath := filepath.Join(m.instDir, SuspendStateFile)
	tmpState := statePath + ".tmp"
	_ = os.Remove(tmpState)
	if err := m.vm.SaveMachineStateToPath(tmpState); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		return fmt.Errorf("VZ SaveMachineStateToPath: %w", err)
	}
	if err := os.Chmod(tmpState, 0o600); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		return err
	}
	if err := os.Rename(tmpState, statePath); err != nil {
		_ = os.Remove(tmpState)
		_ = m.vm.Resume()
		return err
	}

	meta := SuspendStateMeta{
		ConfigHash:    m.cfg.ConfigFingerprint(),
		SSHLocalPort:  m.netstack.SSHLocalPort(),
		BootMode:      m.bootMode,
		RosettaActive: m.rosettaActive,
		SavedAt:       time.Now().UTC(),
	}
	if info, err := os.Stat(filepath.Join(m.instDir, DiskFile)); err == nil {
		meta.DiskSize = info.Size()
		meta.DiskModUnix = info.ModTime().Unix()
	}
	if len(m.cfg.AdditionalDisks) > 0 {
		udPath := filepath.Join(UserDataDiskDir(m.home, m.cfg.AdditionalDisks[0]), DataDiskFile)
		if udInfo, err := os.Stat(udPath); err == nil {
			meta.UserDataSize = udInfo.Size()
			meta.UserDataMod = udInfo.ModTime().Unix()
		}
	}
	if raw, err := json.MarshalIndent(meta, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(m.instDir, SuspendMetaFile), raw, 0o600)
	}

	// Stop paused VM process cleanly; state is safely persisted on disk.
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
