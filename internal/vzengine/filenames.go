package vzengine

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"
	"strings"
)

// Canonical instance filenames. Preserved compatible with existing LadyBox
// instance directories (~/.ladybox/state/lima/<name>) so existing disks,
// vz-efi, vz-identifier, and _disks/userdata-* are adopted seamlessly.
const (
	ConfigFile        = "vz.json"
	LegacyLimaYAML    = "lima.yaml"
	DiskFile          = "disk"
	LegacyDiffDisk    = "diffdisk"
	CIDataISO         = "cidata.iso"
	VZEFI             = "vz-efi"
	VZIdentifier      = "vz-identifier"
	SuspendStateFile  = "vz-state.vzmstate"
	SuspendMetaFile   = "vz-state.meta.json"
	KernelDir         = "kernel"
	KernelVmlinuz     = "vmlinuz"
	KernelInitrd      = "initrd.img"
	KernelMetaFile    = "boot.json"
	HostAgentSock     = "ha.sock"
	HostAgentPID      = "ha.pid"
	HostAgentStdout   = "ha.stdout.log"
	HostAgentStderr   = "ha.stderr.log"
	SerialLog         = "serialv.log"
	SSHConfig         = "ssh.config"
	ConfigDir         = "_config"
	DisksDir          = "_disks"
	DataDiskFile      = "datadisk"
	DiskLockFile      = "in_use_by"
	SSHPrivateKeyName = "user"
	SSHPublicKeyName  = "user.pub"
	// LongestSock preserves compatibility with vmname.HomeLimit calculations.
	LongestSock = "ha.sock"
	// UnixPathMax is macOS sockaddr_un.sun_path length.
	UnixPathMax = 104

	// Well-known AF_VSOCK ports between host vz-hostagent and guest ws-sessiond.
	VsockPortRPC         uint32 = 9001  // Host -> Guest NDJSON RPC (ws-sessiond)
	VsockPortDial        uint32 = 9002  // Host -> Guest loopback TCP forwarder (code-server/KasmVNC/browser-agent)
	VsockPortPTY         uint32 = 9003  // Host -> Guest native interactive PTY (ws-sessiond --vsock-pty)
	VsockPortMaintBridge uint32 = 18961 // Guest -> Host reverse bridge (maintenanceProxy)
	VsockPortHostBridge  uint32 = 18970 // Guest -> Host reverse bridge (providers HostBridge)
	VsockPortBrowserOpen uint32 = 18971 // Guest -> Host reverse bridge (ws-open host browser handoff)

	// Virtual subnet served by in-process gvisor-tap-vsock.
	DefaultSubnet    = "192.168.105.0/24"
	DefaultGatewayIP = "192.168.105.1"
	DefaultGuestIP   = "192.168.105.2"
	DefaultMTU       = 1500
	PreferredHighMTU = 4000

	// AccountNamespaceIPBase is the starting last octet for per-account
	// concurrent egress namespaces inside DefaultSubnet (192.168.105.100..240).
	AccountNamespaceIPBase = 100
)

// SkipOnClone lists runtime/ephemeral files that must not be copied when cloning or moving a VM.
var SkipOnClone = []string{
	HostAgentSock,
	HostAgentPID,
	HostAgentStdout,
	HostAgentStderr,
	SerialLog,
	SSHConfig,
	SuspendStateFile,
	SuspendMetaFile,
	"cage-gate.sock",
	"cage-gate.json",
	"cage-running.json",
	"cage-resources.json",
	"boot-session.tmp",
	"protected",
}

// NullifyOnClone lists instance identity files that must be emptied when cloning or moving.
var NullifyOnClone = []string{
	VZIdentifier,
}

// MountTag returns the VirtioFS device tag matching existing guest /etc/fstab entries.
func MountTag(location, mountPoint string) string {
	sha := sha256.Sum256([]byte(location + ":" + mountPoint))
	return fmt.Sprintf("lima-%x", sha[0:8])
}

// DiskPath resolves the root disk file inside an instance directory, supporting
// both current "disk" and legacy "diffdisk" naming.
func DiskPath(instDir string) string {
	p := filepath.Join(instDir, DiskFile)
	return p
}

// UserDataDiskDir returns the shared persistent disk folder under home/_disks/<name>.
func UserDataDiskDir(home, diskName string) string {
	return filepath.Join(home, DisksDir, strings.TrimSpace(diskName))
}
