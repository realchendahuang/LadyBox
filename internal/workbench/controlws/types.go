package controlws

import (
	"encoding/json"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// EventType identifies the domain category of a Control WebSocket message.
type EventType string

const (
	EventHello          EventType = "hello"
	EventHeartbeat      EventType = "heartbeat"
	EventStatus         EventType = "status"
	EventBrowserEvent   EventType = "browser.event"
	EventDownloads      EventType = "downloads"
	EventSafety         EventType = "safety"
	EventClaudeAccounts EventType = "claude.accounts"
	EventDiagnostics    EventType = "diagnostics"
	EventIDEStatus        EventType = "ide.status"
	EventIDESessions      EventType = "ide.sessions"
	EventSecureLoginState EventType = "secure_login_state"
)

// AllTopics lists the domain event streams multiplexed over /api/control/ws.
var AllTopics = []EventType{
	EventStatus,
	EventBrowserEvent,
	EventDownloads,
	EventSafety,
	EventClaudeAccounts,
	EventDiagnostics,
	EventIDEStatus,
	EventIDESessions,
	EventSecureLoginState,
}

// Envelope is the sequence-numbered JSON frame emitted on /api/control/ws.
// Control frames (hello, heartbeat) carry Seq == 0; domain events carry monotonic Seq >= 1.
type Envelope struct {
	Seq       uint64          `json:"seq"`
	Type      EventType       `json:"type"`
	Timestamp string          `json:"timestamp"`
	Payload   json.RawMessage `json:"payload"`
}

// ClientMessage is an optional JSON command sent from the browser to /api/control/ws.
type ClientMessage struct {
	Type   string      `json:"type" enum:"ping,subscribe"`
	Topics []EventType `json:"topics,omitempty"`
}

// HelloPayload is sent immediately upon establishing /api/control/ws.
type HelloPayload struct {
	Protocol        int    `json:"protocol"`
	Epoch           string `json:"epoch,omitempty"`
	HeadSeq         uint64 `json:"head_seq"`
	OldestSeq       uint64 `json:"oldest_seq"`
	ResumedFrom     uint64 `json:"resumed_from,omitempty"`
	ReplayTruncated bool   `json:"replay_truncated"`
	Reset           bool   `json:"reset,omitempty"`
	ConnectionID    string `json:"connection_id,omitempty"`
}

// HeartbeatPayload is returned in response to a client ping or keepalive tick.
type HeartbeatPayload struct {
	HeadSeq uint64 `json:"head_seq"`
	Pong    bool   `json:"pong,omitempty"`
}

// StatusPayload conveys environment readiness, active job state, and network errors.
type StatusPayload struct {
	Ready                     bool            `json:"ready"`
	VMRunning                 bool            `json:"vm_running"`
	Workspace                 string          `json:"workspace,omitempty"`
	Job                       core.Job        `json:"job"`
	Location                  *core.Location  `json:"location,omitempty"`
	NetworkError              string          `json:"network_error,omitempty"`
	ProjectError              string          `json:"project_error,omitempty"`
	EnvironmentUpdateRequired bool            `json:"environment_update_required,omitempty"`
	EnvironmentUpdateError    string          `json:"environment_update_error,omitempty"`
	BrowserMode               string          `json:"browser_mode,omitempty"`
	Data                      json.RawMessage `json:"data,omitempty"`
}

// BrowserEventPayload replaces the legacy /api/browser/events SSE stream.
type BrowserEventPayload struct {
	Kind      string          `json:"kind" enum:"snapshot,clipboard,copy-expired"`
	EventID   string          `json:"event_id,omitempty"`
	State     json.RawMessage `json:"state,omitempty"`
	Clipboard json.RawMessage `json:"clipboard,omitempty"`
}

// DownloadsPayload pushes updates for browser/desktop file uploads, downloads, and open requests.
type DownloadsPayload struct {
	Target    string          `json:"target,omitempty" enum:"browser,desktop,all"`
	Revision  uint64          `json:"revision,omitempty"`
	Uploads   json.RawMessage `json:"uploads,omitempty"`
	Downloads json.RawMessage `json:"downloads,omitempty"`
	Opens     json.RawMessage `json:"opens,omitempty"`
}

// SafetyPayload pushes safety gate, verification report, and exit IP updates.
type SafetyPayload struct {
	Gate         *cage.GateStatus   `json:"gate,omitempty"`
	Report       *cage.SafetyReport `json:"report,omitempty"`
	ExitIP       string             `json:"exit_ip,omitempty"`
	VerifiedAt   *time.Time         `json:"verified_at,omitempty"`
	Error        string             `json:"error,omitempty"`
	NetworkError string             `json:"network_error,omitempty"`
}

// ClaudeAccountsPayload pushes Claude account roster, quota, and scheduling updates.
type ClaudeAccountsPayload struct {
	Accounts          json.RawMessage `json:"accounts,omitempty"`
	Scheduling        json.RawMessage `json:"scheduling,omitempty"`
	PendingLogin      string          `json:"pending_login,omitempty"`
	UsagePanelRunning bool            `json:"usage_panel_running,omitempty"`
	Data              json.RawMessage `json:"data,omitempty"`
}

// DiagnosticsPayload pushes diagnostic store summaries and warning/error alerts.
type DiagnosticsPayload struct {
	Level     string `json:"level,omitempty"`
	Source    string `json:"source,omitempty"`
	Message   string `json:"message,omitempty"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	Count     int    `json:"count,omitempty"`
}

// IDEStatusPayload pushes availability, layout mode, active project, and account updates for code-server.
type IDEStatusPayload struct {
	Available         bool   `json:"available"`
	Running           bool   `json:"running"`
	Origin            string `json:"origin,omitempty"`
	Port              int    `json:"port,omitempty"`
	Mode              string `json:"mode,omitempty"`
	ActiveProject     string `json:"active_project,omitempty"`
	ActiveAccountID   string `json:"active_account_id,omitempty"`
	CodeServerVersion string `json:"code_server_version,omitempty"`
	ClaudeExtVersion  string `json:"claude_ext_version,omitempty"`
	Error             string `json:"error,omitempty"`
}

// IDESessionsPayload pushes incremental guest Claude session index updates grouped by project.
type IDESessionsPayload struct {
	Projects      json.RawMessage `json:"projects"`
	ActiveProject string          `json:"active_project,omitempty"`
	UpdatedAt     string          `json:"updated_at"`
	Error         string          `json:"error,omitempty"`
}

// SecureLoginStatePayload pushes in-VM clean Firefox Secure Login Pod lifecycle updates.
type SecureLoginStatePayload struct {
	Active         bool   `json:"active"`
	Phase          string `json:"phase" enum:"idle,installing,starting,ready,error"`
	Engine         string `json:"engine"`
	AccountID      string `json:"account_id"`
	URL            string `json:"url,omitempty"`
	Source         string `json:"source,omitempty" enum:"manual,oauth,google_fallback"`
	OAuthCompleted bool   `json:"oauth_completed,omitempty"`
	Message        string `json:"message,omitempty"`
}
