// Package guestd defines the shared strongly-typed NDJSON RPC protocol and
// daemon server/client unifying host-to-guest control operations (exec,
// safety probing, device isolation checks, IDE session indexing & RPC, and
// clock drift telemetry) into a single static Go binary.
package guestd

import (
	"encoding/json"
)

const ProtocolVersion = 1

const (
	CapExecV2            = "exec_v2"
	CapFileWriteAtomic   = "file.write_atomic"
	CapMaintBridge       = "maintbridge"
	CapBrowserOpenBridge = "browseropenbridge"
	CapIDEGit            = "ide.git"
)

// Request is one NDJSON RPC frame from host to guestd.
type Request struct {
	ID     uint64          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

// Response is one NDJSON RPC reply frame from guestd to host.
type Response struct {
	ID     uint64          `json:"id"`
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

type PingResult struct {
	Protocol     int      `json:"protocol"`
	Version      string   `json:"version"`
	PID          int      `json:"pid"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// HasCapability reports whether PingResult advertises cap.
func (p PingResult) HasCapability(cap string) bool {
	for _, c := range p.Capabilities {
		if c == cap {
			return true
		}
	}
	return false
}

type ExecRequest struct {
	Script     string   `json:"script,omitempty"`
	Cmd        []string `json:"cmd,omitempty"`
	User       string   `json:"user,omitempty"`
	Workdir    string   `json:"workdir,omitempty"`
	Env        []string `json:"env,omitempty"`
	Stdin      []byte   `json:"stdin,omitempty"`
	TimeoutSec int      `json:"timeout_sec,omitempty"`
	MaxStdout  int      `json:"max_stdout,omitempty"`
	MaxStderr  int      `json:"max_stderr,omitempty"`
}

type ExecResult struct {
	Code   int    `json:"code"`
	Stdout []byte `json:"stdout,omitempty"`
	Stderr []byte `json:"stderr,omitempty"`
}

type DeviceSystemResult struct {
	Hostname     string   `json:"hostname"`
	Username     string   `json:"username"`
	Home         string   `json:"home"`
	SandboxLeaks []string `json:"sandbox_leaks"`
}

type SafetyProbeRequest struct {
	Stage          string `json:"stage"`
	Timezone       string `json:"timezone,omitempty"`
	ManagementHost string `json:"management_host,omitempty"`
	ControlPort    int    `json:"control_port,omitempty"`
	ProxyHost      string `json:"proxy_host,omitempty"`
	ProxyPort      int    `json:"proxy_port,omitempty"`
	Nonce          string `json:"nonce,omitempty"`
	RunID          string `json:"run_id,omitempty"`
	CheckID        string `json:"check_id,omitempty"`
	PrivateFile    string `json:"private_file,omitempty"`
	SharedFile     string `json:"shared_file,omitempty"`
	Challenge      string `json:"challenge,omitempty"`
}

type ResolverObservation struct {
	Count      *int     `json:"count"`
	Confined   *bool    `json:"confined"`
	Unconfined []string `json:"unconfined,omitempty"`
}

type NetworkObservation struct {
	Status int    `json:"status"`
	IP     string `json:"ip,omitempty"`
	OK     bool   `json:"ok,omitempty"`
	Error  string `json:"error,omitempty"`
}

type SafetyProbeResult struct {
	TZ                     string              `json:"tz,omitempty"`
	Lang                   string              `json:"lang,omitempty"`
	LCAll                  string              `json:"lc_all,omitempty"`
	SystemTimezone         string              `json:"system_timezone,omitempty"`
	LocaleValid            bool                `json:"locale_valid,omitempty"`
	LocaltimeTarget        string              `json:"localtime_target,omitempty"`
	UnixTimeMs             *int64              `json:"unix_time_ms,omitempty"`
	UTCOffsetExpected      *int                `json:"utc_offset_expected,omitempty"`
	UTCOffsetActual        *int                `json:"utc_offset_actual,omitempty"`
	UTCOffsetSystem        *int                `json:"utc_offset_system,omitempty"`
	PublicConnected        bool                `json:"public_connected,omitempty"`
	ManagementConnected    bool                `json:"management_connected,omitempty"`
	LinkLocalConnected     *bool               `json:"link_local_connected,omitempty"`
	ProxyEndpointConnected *bool               `json:"proxy_endpoint_connected,omitempty"`
	IPv6Connected          bool                `json:"ipv6_connected,omitempty"`
	IPv6DefaultRoutes      int                 `json:"ipv6_default_routes,omitempty"`
	IPv6GlobalAddresses    *int                `json:"ipv6_global_addresses,omitempty"`
	IPv6LinkProbeAttempted bool                `json:"ipv6_link_probe_attempted,omitempty"`
	UDPAttempted           bool                `json:"udp_attempted,omitempty"`
	DNSUDPAttempted        bool                `json:"dns_udp_attempted,omitempty"`
	DNSTCPConnected        *bool               `json:"dns_tcp_connected,omitempty"`
	DoTConnected           *bool               `json:"dot_connected,omitempty"`
	Resolvers              ResolverObservation `json:"resolvers,omitempty"`
	PublicDNSAnswered      bool                `json:"public_dns_answered,omitempty"`
	PrivateFile            string              `json:"private_file,omitempty"`
	SharedFile             bool                `json:"shared_file,omitempty"`
	Egress                 NetworkObservation  `json:"egress,omitempty"`
	DNS                    NetworkObservation  `json:"dns,omitempty"`
}

type IDERPCRequest struct {
	RuntimeDir string         `json:"runtime_dir,omitempty"`
	Folder     string         `json:"folder,omitempty"`
	Method     string         `json:"method"`
	Params     map[string]any `json:"params,omitempty"`
}

type IDESessionsRequest struct {
	ConfigDir     string   `json:"config_dir,omitempty"`
	Workspaces    []string `json:"workspaces"`
	MaxPerProject int      `json:"max_per_project,omitempty"`
}

type IDESessionEntry struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Workspace   string  `json:"workspace"`
	GuestFolder string  `json:"guest_workspace"`
	UpdatedAt   float64 `json:"updated_at"`
	SizeBytes   int64   `json:"size_bytes"`
	Running     bool    `json:"running"`
	Active      bool    `json:"active"`
}

type IDESessionsResult struct {
	ConfigDir string            `json:"config_dir"`
	Sessions  []IDESessionEntry `json:"sessions"`
}

type IDEGitDiffRequest struct {
	Workspace  string `json:"workspace"`
	StatusOnly bool   `json:"status_only,omitempty"`
}

type IDEGitDiffFile struct {
	Path       string `json:"path"`
	OrigPath   string `json:"orig_path,omitempty"`
	Status     string `json:"status"`
	Code       string `json:"code,omitempty"`
	Staged     bool   `json:"staged"`
	Insertions int    `json:"insertions"`
	Deletions  int    `json:"deletions"`
	Binary     bool   `json:"binary"`
	Diff       string `json:"diff"`
}

type IDEGitDiffResult struct {
	Branch     string           `json:"branch"`
	DirtyCount int              `json:"dirty_count"`
	Insertions int              `json:"insertions"`
	Deletions  int              `json:"deletions"`
	IsGitRepo  bool             `json:"is_git_repo"`
	Files      []IDEGitDiffFile `json:"files"`
}

type IDEGitRevertRequest struct {
	Workspace string `json:"workspace"`
	Path      string `json:"path"`
}

type IDEGitRevertResult struct {
	OK   bool   `json:"ok"`
	Path string `json:"path"`
}

type ClockCheckResult struct {
	UnixTimeMs int64  `json:"unix_time_ms"`
	Timezone   string `json:"timezone"`
}

type ClockSlewRequest struct {
	HostUnixMs int64 `json:"host_unix_ms"`
}

type ClockSlewResult struct {
	DeltaMs int64  `json:"delta_ms"`
	Method  string `json:"method"` // "noop" | "slew" | "step"
}

type ClaudeQuotasRequest struct {
	AccountIDs []string `json:"account_ids"`
}

type EnvVersionsResult struct {
	Manifest json.RawMessage   `json:"manifest"`
	Tools    map[string]string `json:"tools"`
}

type CLIChannelRequest struct {
	VersionHash string          `json:"version_hash"`
	BundleGzip  []byte          `json:"bundle_gzip,omitempty"`
	Mode        string          `json:"mode"`
	Input       json.RawMessage `json:"input"`
}

// ResourcesSampleResult is returned by the zero-fork "resources.sample" RPC.
// Raw is formatted to match cage.ParseResources verbatim.
type ResourcesSampleResult struct {
	MemTotalBytes      uint64  `json:"mem_total_bytes"`
	MemAvailableBytes  uint64  `json:"mem_available_bytes"`
	SwapTotalBytes     uint64  `json:"swap_total_bytes"`
	SwapFreeBytes      uint64  `json:"swap_free_bytes"`
	OOMKills           uint64  `json:"oom_kills"`
	BalloonBytes       uint64  `json:"balloon_bytes"`
	MemoryStallPercent float64 `json:"memory_stall_percent"`
	BootID             string  `json:"boot_id"`
	CPUTotal           uint64  `json:"cpu_total"`
	CPUIdle            uint64  `json:"cpu_idle"`
	Raw                string  `json:"raw"`
}

// PrepareSuspendResult is returned by "system.prepare_suspend" after sync +
// best-effort drop_caches so the host can evaluate balloon convergence before VZ Pause.
type PrepareSuspendResult struct {
	Synced            bool   `json:"synced"`
	CachesDropped     bool   `json:"caches_dropped"`
	MemTotalBytes     uint64 `json:"mem_total_bytes"`
	MemAvailableBytes uint64 `json:"mem_available_bytes"`
	BalloonBytes      uint64 `json:"balloon_bytes"`
}

// FileReadRawMaxLimit is the maximum single-call byte limit for "file.read_raw" (64 MiB).
const FileReadRawMaxLimit = 64 << 20

// FileReadRawRequest requests a bounded read from an allowlisted read-only guest path.
type FileReadRawRequest struct {
	Path   string `json:"path"`
	Offset int64  `json:"offset,omitempty"`
	Limit  int64  `json:"limit,omitempty"`
}

// FileReadRawResult contains base64-encoded bytes from "file.read_raw".
// SHA256 is the lowercase hex SHA-256 of the decoded bytes returned in DataBase64.
// Size is the total file size in bytes (or total read bytes for virtual procfs files).
type FileReadRawResult struct {
	DataBase64 string `json:"data_base64"`
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size"`
	EOF        bool   `json:"eof"`
}

// FileWriteAtomicMaxBytes is the maximum payload size for "file.write_atomic" (24 MiB).
const FileWriteAtomicMaxBytes = 24 << 20

// FileWriteAtomicRequest writes Data atomically to an allowlisted guest path.
type FileWriteAtomicRequest struct {
	Path string `json:"path"`
	Data []byte `json:"data"`
	Mode uint32 `json:"mode,omitempty"`
}

// FileWriteAtomicResult reports the written byte count and SHA-256 digest.
type FileWriteAtomicResult struct {
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// Native AF_VSOCK interactive PTY frame types ([1B type][4B big-endian length][payload]).
const (
	PTYFrameData   byte = 0x00 // Bidirectional raw terminal I/O payload
	PTYFrameResize byte = 0x01 // Client -> server: [2B big-endian cols][2B big-endian rows]
	PTYFrameSignal byte = 0x02 // Client -> server: [4B big-endian int32 signum]
	PTYFrameExit   byte = 0x03 // Server -> client: [4B big-endian int32 exitCode]
	PTYFrameStart  byte = 0x10 // Handshake JSON frame (PTYStartRequest / PTYStartResponse)
)

// PTYStartRequest is sent as the initial JSON handshake frame to ws-sessiond --vsock-pty.
type PTYStartRequest struct {
	User    string   `json:"user,omitempty"`
	Workdir string   `json:"workdir,omitempty"`
	Command []string `json:"command,omitempty"`
	Env     []string `json:"env,omitempty"`
	Cols    uint16   `json:"cols,omitempty"`
	Rows    uint16   `json:"rows,omitempty"`
}

// PTYStartResponse is returned by the PTY server as the handshake reply frame.
type PTYStartResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}
