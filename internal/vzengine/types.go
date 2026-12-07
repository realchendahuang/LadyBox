package vzengine

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/docker/go-units"
	"go.yaml.in/yaml/v3"

	"github.com/sylvinus/agent-vm/internal/guestidentity"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
)

// MaxVirtioPCIDevices is the hard Virtio PCI device limit on Apple
// Virtualization.framework's virtual PCI bus. Exceeding 28 Virtio devices still
// passes VZVirtualMachineConfiguration.Validate() yet fails VZVirtualMachine.Start()
// with VZErrorDomain Code=1.
const MaxVirtioPCIDevices = 28

// InstanceConfig is the native macOS VZ configuration persisted as vz.json.
type InstanceConfig struct {
	SchemaVersion   int                     `json:"schema_version"`
	Name            string                  `json:"name"`
	Arch            string                  `json:"arch"`
	CPUs            int                     `json:"cpus"`
	MemoryBytes     int64                   `json:"memory_bytes"`
	DiskBytes       int64                   `json:"disk_bytes"`
	MountType       string                  `json:"mount_type"`
	Mounts          []spec.Mount            `json:"mounts,omitempty"`
	AdditionalDisks []string                `json:"additional_disks,omitempty"`
	SSHLocalPort    int                     `json:"ssh_local_port,omitempty"`
	WorkUser        string                  `json:"work_user"`
	WorkHome        string                  `json:"work_home"`
	BrowserUser     string                  `json:"browser_user,omitempty"`
	BrowserHome     string                  `json:"browser_home,omitempty"`
	Timezone        string                  `json:"timezone,omitempty"`
	GuestIdentity   *guestidentity.Identity `json:"guest_identity,omitempty"`
	Rosetta         bool                    `json:"rosetta"`
	FastSuspend     bool                    `json:"fast_suspend"`
	DirectKernel    bool                    `json:"direct_kernel"`
	AudioOutput     bool                    `json:"audio_output,omitempty"`
	ImageURL        string                  `json:"image_url,omitempty"`
	ImageDigest     string                  `json:"image_digest,omitempty"`
}

// BootKernelMeta describes a cached Linux kernel + initrd extracted from the
// guest root disk for fast VZLinuxBootLoader direct boot (skipping UEFI/GRUB).
type BootKernelMeta struct {
	KernelVersion string    `json:"kernel_version"`
	RootDevice    string    `json:"root_device"`
	Cmdline       string    `json:"cmdline"`
	VmlinuzSHA256 string    `json:"vmlinuz_sha256"`
	InitrdSHA256  string    `json:"initrd_sha256"`
	ExtractedAt   time.Time `json:"extracted_at"`
}

// SuspendDiskState records size and mtime of one attached disk at suspend time.
type SuspendDiskState struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	ModUnix int64  `json:"mod_unix"`
}

// SuspendStateMeta validates whether vz-state.vzmstate can be safely restored
// without hardware/config/disk drift.
type SuspendStateMeta struct {
	ConfigHash             string             `json:"config_hash"`
	DiskSize               int64              `json:"disk_size"`
	DiskModUnix            int64              `json:"disk_mod_unix"`
	UserDataSize           int64              `json:"userdata_size,omitempty"`
	UserDataMod            int64              `json:"userdata_mod_unix,omitempty"`
	AdditionalDisks        []SuspendDiskState `json:"additional_disks,omitempty"`
	SSHLocalPort           int                `json:"ssh_local_port"`
	BootMode               string             `json:"boot_mode"` // "direct-kernel" or "efi"
	RosettaActive          bool               `json:"rosetta_active"`
	HotplugSlots           int                `json:"hotplug_slots"`
	CIDataAttached         bool               `json:"cidata_attached"`
	PreSuspendMemoryTarget uint64             `json:"pre_suspend_memory_target,omitempty"`
	SavedAt                time.Time          `json:"saved_at"`
}

// ConfigFingerprint computes a deterministic hash of VM hardware geometry
// (CPUs, memory, mounts, additional disks, identity, Rosetta) to guard suspend/restore.
func (c *InstanceConfig) ConfigFingerprint() string {
	type fp struct {
		CPUs            int          `json:"cpus"`
		MemoryBytes     int64        `json:"memory_bytes"`
		MountType       string       `json:"mount_type"`
		Mounts          []spec.Mount `json:"mounts"`
		AdditionalDisks []string     `json:"additional_disks"`
		MAC             string       `json:"mac"`
		Rosetta         bool         `json:"rosetta"`
		DirectKernel    bool         `json:"direct_kernel"`
		AudioOutput     bool         `json:"audio_output"`
	}
	mac := ""
	if c.GuestIdentity != nil {
		mac = c.GuestIdentity.MACAddress
	}
	raw, _ := json.Marshal(fp{
		CPUs:            c.CPUs,
		MemoryBytes:     c.MemoryBytes,
		MountType:       c.MountType,
		Mounts:          c.Mounts,
		AdditionalDisks: c.AdditionalDisks,
		MAC:             mac,
		Rosetta:         c.Rosetta,
		DirectKernel:    c.DirectKernel,
		AudioOutput:     c.AudioOutput,
	})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func defaultCPUs() int {
	n := runtime.NumCPU()
	if n > 4 {
		return 4
	}
	if n < 1 {
		return 2
	}
	return n
}

func (c *InstanceConfig) normalize(name string) {
	c.SchemaVersion = 1
	if c.Name == "" {
		c.Name = name
	}
	if c.Arch == "" {
		c.Arch = "aarch64"
	}
	if c.CPUs <= 0 {
		c.CPUs = defaultCPUs()
	}
	if c.MemoryBytes <= 0 {
		c.MemoryBytes = 4 << 30
	}
	if c.DiskBytes <= 0 {
		c.DiskBytes = 100 << 30
	}
	if c.MountType == "" {
		c.MountType = "virtiofs"
	}
	if c.WorkUser == "" {
		c.WorkUser = "dev"
	}
	if c.WorkHome == "" {
		c.WorkHome = "/home/" + c.WorkUser
	}
	if c.Timezone == "" {
		c.Timezone = "Etc/UTC"
	}
}

// SaveInstanceConfig atomically writes vz.json in instDir.
func SaveInstanceConfig(instDir string, cfg *InstanceConfig) error {
	if cfg == nil {
		return errors.New("nil instance config")
	}
	cfg.normalize(filepath.Base(instDir))
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(instDir, ConfigFile+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, filepath.Join(instDir, ConfigFile))
}

// LoadInstanceConfig loads vz.json, or seamlessly migrates an existing legacy
// lima.yaml instance in-place so existing user VMs, disks, and accounts work
// without rebuilding.
func LoadInstanceConfig(instDir string) (*InstanceConfig, error) {
	vzPath := filepath.Join(instDir, ConfigFile)
	if data, err := os.ReadFile(vzPath); err == nil {
		var cfg InstanceConfig
		if err := json.Unmarshal(data, &cfg); err != nil {
			return nil, fmt.Errorf("parse %s: %w", vzPath, err)
		}
		cfg.normalize(filepath.Base(instDir))
		return &cfg, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	// Legacy migration from lima.yaml.
	limaPath := filepath.Join(instDir, LegacyLimaYAML)
	data, err := os.ReadFile(limaPath)
	if err != nil {
		return nil, err
	}
	cfg, err := parseLegacyLimaYAML(filepath.Base(instDir), data)
	if err != nil {
		return nil, fmt.Errorf("migrate legacy %s: %w", limaPath, err)
	}
	// Best-effort persist vz.json for future fast reads.
	_ = SaveInstanceConfig(instDir, cfg)
	return cfg, nil
}

type legacyLimaYAML struct {
	Arch      string `yaml:"arch"`
	CPUs      int    `yaml:"cpus"`
	Memory    string `yaml:"memory"`
	Disk      string `yaml:"disk"`
	MountType string `yaml:"mountType"`
	Timezone  string `yaml:"timezone"`
	SSH       struct {
		LocalPort int `yaml:"localPort"`
	} `yaml:"ssh"`
	User struct {
		Name string `yaml:"name"`
		Home string `yaml:"home"`
	} `yaml:"user"`
	Mounts []struct {
		Location   string `yaml:"location"`
		MountPoint string `yaml:"mountPoint"`
		Writable   bool   `yaml:"writable"`
	} `yaml:"mounts"`
	AdditionalDisks []struct {
		Name string `yaml:"name"`
	} `yaml:"additionalDisks"`
	GuestIdentity *guestidentity.Identity `yaml:"guestIdentity"`
}

func parseLegacyLimaYAML(name string, raw []byte) (*InstanceConfig, error) {
	var ly legacyLimaYAML
	if err := yaml.Unmarshal(raw, &ly); err != nil {
		return nil, err
	}
	cfg := &InstanceConfig{
		SchemaVersion: 1,
		Name:          name,
		Arch:          ly.Arch,
		CPUs:          ly.CPUs,
		MountType:     "virtiofs",
		SSHLocalPort:  ly.SSH.LocalPort,
		WorkUser:      ly.User.Name,
		WorkHome:      ly.User.Home,
		Timezone:      ly.Timezone,
		GuestIdentity: ly.GuestIdentity,
		Rosetta:       true,
		FastSuspend:   true,
		DirectKernel:  true,
	}
	if ly.Memory != "" {
		if b, err := units.RAMInBytes(ly.Memory); err == nil && b > 0 {
			cfg.MemoryBytes = b
		}
	}
	if ly.Disk != "" {
		if b, err := units.RAMInBytes(ly.Disk); err == nil && b > 0 {
			cfg.DiskBytes = b
		}
	}
	for _, m := range ly.Mounts {
		if strings.TrimSpace(m.Location) == "" {
			continue
		}
		mp := m.MountPoint
		if mp == "" {
			mp = m.Location
		}
		cfg.Mounts = append(cfg.Mounts, spec.Mount{
			Location:   m.Location,
			MountPoint: mp,
			Writable:   m.Writable,
		})
	}
	for _, d := range ly.AdditionalDisks {
		if strings.TrimSpace(d.Name) != "" {
			cfg.AdditionalDisks = append(cfg.AdditionalDisks, strings.TrimSpace(d.Name))
		}
	}
	if cfg.GuestIdentity == nil {
		id, err := guestidentity.NewForOS("linux")
		if err == nil {
			cfg.GuestIdentity = id
		}
	}
	cfg.normalize(name)
	return cfg, nil
}
