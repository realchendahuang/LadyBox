// Package guestd defines the shared strongly-typed NDJSON RPC protocol and
// daemon server/client unifying host-to-guest control operations (exec,
// safety probing, device isolation checks, IDE session indexing & RPC, and
// clock drift telemetry) into a single static Go binary.
package guestd

import (
	"encoding/json"
)

const ProtocolVersion = 1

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
	Protocol int    `json:"protocol"`
	Version  string `json:"version"`
	PID      int    `json:"pid"`
}

type ExecRequest struct {
	Script     string `json:"script"`
	TimeoutSec int    `json:"timeout_sec,omitempty"`
	MaxStdout  int    `json:"max_stdout,omitempty"`
	MaxStderr  int    `json:"max_stderr,omitempty"`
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
	Count    *int  `json:"count"`
	Confined *bool `json:"confined"`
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
