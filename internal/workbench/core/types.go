package core

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/cliconversation"
	"github.com/sylvinus/agent-vm/internal/version"
)

const (
	// CookieName is the base prefix for the localhost workbench session cookie.
	CookieName = "cage_session"
	// ConnectionHeader carries the selected client connection generation.
	ConnectionHeader = "X-Cage-Connection"

	ControlProtocol   = 1
	RemoteAPIProtocol = 1

	DefaultBrowserHomeURL = "https://www.bing.com/"

	MaxImageBytes      = 20 << 20
	BrowserFileLimit   = 2 << 30
	ClipboardWireLimit = 30 << 20

	ClaudeQuotaFresh = 15 * time.Minute
)

// ControllerIdentity identifies the running workbench executable and protocol version.
type ControllerIdentity struct {
	Version  string `json:"version"`
	Build    string `json:"build"`
	Protocol int    `json:"protocol"`
	PID      int    `json:"pid"`
}

// CurrentController returns the identity of the current running process.
func CurrentController() (ControllerIdentity, error) {
	build, err := version.ExecutableIdentity()
	return ControllerIdentity{
		Version:  version.Version,
		Build:    build,
		Protocol: ControlProtocol,
		PID:      os.Getpid(),
	}, err
}

// Matches returns true if other refers to the same executable build and protocol.
func (id ControllerIdentity) Matches(other ControllerIdentity) bool {
	return id.Build != "" && id.Build == other.Build && id.Protocol == other.Protocol
}

// SetupProgress captures download/installation progress for a guest setup job.
type SetupProgress struct {
	Phase          string  `json:"phase"`
	Label          string  `json:"label"`
	Received       *int64  `json:"received,omitempty"`
	Total          int64   `json:"total,omitempty"`
	System         string  `json:"system,omitempty"`
	Operation      string  `json:"operation,omitempty"`
	BytesPerSecond float64 `json:"bytes_per_second,omitempty"`
}

// Job represents an asynchronous long-running workbench operation.
type Job struct {
	Canceled      bool           `json:"canceled,omitempty"`
	SettingsSaved bool           `json:"settings_saved,omitempty"`
	SetupProgress *SetupProgress `json:"setup_progress,omitempty"`
	ID            string         `json:"id"`
	Kind          string         `json:"kind"`
	Running       bool           `json:"running"`
	Message       string         `json:"message"`
	Error         string         `json:"error,omitempty"`
	Recovery      string         `json:"recovery,omitempty"`
	Workspace     string         `json:"workspace,omitempty"`
	Log           string         `json:"log,omitempty"`
}

// Preferences stores user-configurable workbench behavior outside network config.
type Preferences struct {
	BalancedDisplay         bool   `json:"balanced_display"`
	LockStandardResolution  bool   `json:"lock_standard_resolution"`
	IdleSuspendMinutes      int    `json:"idle_suspend_minutes,omitempty"`
	Workspace               string `json:"workspace"`
	BrowserHomeURL          string `json:"browser_home_url"`
	ClaudeTerminalCommand   string `json:"claude_terminal_command"`
	Keyboard                string `json:"keyboard"`
	Clock12Hour             bool   `json:"clock_12_hour"`
	AutoTimezone            bool   `json:"auto_timezone"`
	AutoBrowserLanguage     bool   `json:"auto_browser_language,omitempty"`
	BlockHostingASN         bool   `json:"block_hosting_asn"`
	QuitBehavior            string `json:"quit_behavior,omitempty"`
	NotifyWaitingPermission *bool  `json:"notify_waiting_permission,omitempty"`
	NotifyCompleted         *bool  `json:"notify_completed,omitempty"`
	AutoStartEnvironment    bool   `json:"auto_start_environment,omitempty"`
	DefaultIdeMode          string `json:"default_ide_mode,omitempty"`
}

// EffectiveQuitBehavior returns the normalized quit policy ("ask", "stop", or "keep").
func (p Preferences) EffectiveQuitBehavior() string {
	switch strings.TrimSpace(p.QuitBehavior) {
	case "stop", "keep":
		return strings.TrimSpace(p.QuitBehavior)
	default:
		return "ask"
	}
}

// EffectiveDefaultIdeMode returns the normalized default workspace mode ("pure" or "ide").
func (p Preferences) EffectiveDefaultIdeMode() string {
	if strings.TrimSpace(p.DefaultIdeMode) == "ide" {
		return "ide"
	}
	return "pure"
}

// EffectiveNotifyWaitingPermission returns whether waiting-permission notifications are enabled (default true).
func (p Preferences) EffectiveNotifyWaitingPermission() bool {
	if p.NotifyWaitingPermission == nil {
		return true
	}
	return *p.NotifyWaitingPermission
}

// EffectiveNotifyCompleted returns whether reply-completed notifications are enabled (default true).
func (p Preferences) EffectiveNotifyCompleted() bool {
	if p.NotifyCompleted == nil {
		return true
	}
	return *p.NotifyCompleted
}

// EffectiveClaudeTerminalCommand returns the trimmed launcher command, defaulting to "claude".
func (p Preferences) EffectiveClaudeTerminalCommand() string {
	if strings.TrimSpace(p.ClaudeTerminalCommand) == "" {
		return "claude"
	}
	return strings.TrimSpace(p.ClaudeTerminalCommand)
}

// EffectiveBrowserHomeURL returns the configured homepage or the default Bing URL.
func (p Preferences) EffectiveBrowserHomeURL() string {
	if p.BrowserHomeURL == "" {
		return DefaultBrowserHomeURL
	}
	return p.BrowserHomeURL
}

// Settings combines user Preferences with proxy/exit network configuration.
type Settings struct {
	Preferences
	DNSURL          string          `json:"dns_url"`
	Timezone        string          `json:"timezone"`
	Locale          string          `json:"locale"`
	BrowserLanguage string          `json:"browser_language"`
	ExitPolicy      cage.ExitPolicy `json:"exit_policy"`
}

// Location describes a probed proxy exit IP and geolocation summary.
type Location struct {
	IP                       string    `json:"ip"`
	Country                  string    `json:"country"`
	CountryCode              string    `json:"country_code"`
	RIRCountry               string    `json:"rir_country,omitempty"`
	NativeIP                 *bool     `json:"native_ip,omitempty"`
	RiskScore                *int      `json:"risk_score,omitempty"`
	IsDatacenter             bool      `json:"is_datacenter,omitempty"`
	IsProxy                  bool      `json:"is_proxy,omitempty"`
	IsVPN                    bool      `json:"is_vpn,omitempty"`
	IsMobile                 bool      `json:"is_mobile,omitempty"`
	IntelSource              string    `json:"intel_source,omitempty"`
	Region                   string    `json:"region"`
	RegionCode               string    `json:"region_code,omitempty"`
	SuggestedLocale          string    `json:"suggested_locale,omitempty"`
	SuggestedBrowserLanguage string    `json:"suggested_browser_language,omitempty"`
	City                     string    `json:"city"`
	Timezone                 string    `json:"timezone"`
	ASN                      string    `json:"asn,omitempty"`
	CheckedAt                time.Time `json:"checked_at"`
}

// SavedProfile pairs a cage.Config and workbench Preferences snapshot.
type SavedProfile struct {
	Config      cage.Config `json:"config"`
	Preferences Preferences `json:"preferences"`
}

// GuestCredentials stores the active guest control token and display scaling metadata.
type GuestCredentials struct {
	Token                  string  `json:"token"`
	VNCPassword            string  `json:"-"`
	DisplayScale           float64 `json:"display_scale"`
	DynamicScale           bool    `json:"dynamic_scale"`
	LockStandardResolution bool    `json:"lock_standard_resolution,omitempty"`
}

// StorageRecoveryView describes whether environment storage recovery is required.
type StorageRecoveryView struct {
	Required bool   `json:"required"`
	Error    string `json:"error,omitempty"`
}

// EmbeddedAssets holds embedded helper scripts and prompt templates owned by
// the top-level workbench package so domain subpackages remain decoupled from
// embed paths referenced by external build/packaging scripts.
type EmbeddedAssets struct {
	SafetyProbePy         string
	MobileCLISupervisorPy string
	MobileCLIIdentityPy   string
	GuestSessionPy        string
	CLIChannelPy          string
	CLIChannelResumeMD    string
	ClaudeAccountResumeMD string
	CacheMaintenancePy    string
}

// LegacyProcessIdentity records verified identity metadata for a legacy controller process.
type LegacyProcessIdentity struct {
	PID        int
	Executable string
	Started    string
}

// GuestSessionReply holds the exit code and streams from a persistent guest SSH session call.
type GuestSessionReply struct {
	Code   int
	Stdout []byte
	Stderr []byte
}

// NetworkObservation records a single HTTP probe observation against an exit address.
type NetworkObservation struct {
	Status int    `json:"status"`
	IP     string `json:"ip"`
}

// AccountIsolationSummary exposes non-secret Claude account isolation metadata to safety device checks.
type AccountIsolationSummary struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	Source        string `json:"source"`
	Email         string `json:"email,omitempty"`
	Organization  string `json:"organization,omitempty"`
	BoundExitNode string `json:"bound_exit_node,omitempty"`
	Status        string `json:"status"`
	Enabled       bool   `json:"enabled"`
	Banned        bool   `json:"banned,omitempty"`
	Archived      bool   `json:"archived,omitempty"`
}

// ExitLedgerAlert describes a high-signal anti-ban risk detected from persisted account exit IP history.
type ExitLedgerAlert struct {
	Code      string `json:"code"`
	Severity  string `json:"severity"`
	AccountID string `json:"account_id,omitempty"`
	IP        string `json:"ip,omitempty"`
	Message   string `json:"message"`
	Detail    string `json:"detail,omitempty"`
}

// SafetySnapshot captures the public network safety report, gate state, and verified exit IP.
type SafetySnapshot struct {
	Gate       *cage.GateStatus   `json:"gate,omitempty"`
	Report     *cage.SafetyReport `json:"report,omitempty"`
	Error      string             `json:"error,omitempty"`
	ExitIP     string             `json:"exit_ip,omitempty"`
	VerifiedAt time.Time          `json:"verified_at,omitempty"`
}

// ProjectGroup associates a primary workspace directory with its related folders.
type ProjectGroup struct {
	Workspace string   `json:"workspace"`
	Name      string   `json:"name"`
	Folders   []string `json:"folders"`
}

// BrowserDownloadInfo describes an active or completed browser/desktop file download.
type BrowserDownloadInfo struct {
	Target    string `json:"target,omitempty"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	State     string `json:"state"`
	Path      string `json:"path,omitempty"`
	Retryable bool   `json:"retryable,omitempty"`
	Error     string `json:"error,omitempty"`
}

// SavedDownload records a host-side saved browser download path for later opening.
type SavedDownload struct {
	InstanceID string    `json:"instance_id,omitempty"`
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	Path       string    `json:"path"`
	SavedAt    time.Time `json:"saved_at"`
}

// ClaudeWindow describes a rate-limit usage window for a Claude account.
type ClaudeWindow struct {
	UsedPercentage float64 `json:"used_percentage"`
	ResetsAt       int64   `json:"resets_at"`
	ObservedAt     int64   `json:"observed_at,omitempty"`
}

// ClaudeQuota groups 5-hour and 7-day usage windows for a Claude account.
type ClaudeQuota struct {
	FiveHour   *ClaudeWindow `json:"five_hour,omitempty"`
	SevenDay   *ClaudeWindow `json:"seven_day,omitempty"`
	ObservedAt int64         `json:"observed_at"`
}

// ClaudeGuestSnapshot captures observed Claude CLI login/quota state inside a guest.
type ClaudeGuestSnapshot struct {
	UsageStatus    string       `json:"usage_status,omitempty"`
	UsageCheckedAt int64        `json:"usage_checked_at,omitempty"`
	LoggedIn       bool         `json:"logged_in"`
	Email          string       `json:"email"`
	Organization   string       `json:"organization"`
	Plan           string       `json:"plan"`
	Quota          *ClaudeQuota `json:"quota"`
}

// ClaudeSelection identifies the verified Claude account identity for a launch.
type ClaudeSelection struct {
	ID      string
	GuestID string
	Subject string
}

// ClaudeExecution binds a CLI transcript UUID to a selected Claude account and config dir.
type ClaudeExecution struct {
	CLIID   string          `json:"cli_id"`
	Account ClaudeSelection `json:"account"`
	Config  string          `json:"config"`
}

// TerminalRequest specifies parameters to launch a host-side PTY workbench terminal.
type TerminalRequest struct {
	Workspace       string          `json:"workspace"`
	Kind            string          `json:"kind"`
	ClaudeAccountID string          `json:"claude_account_id"`
	SharedID        string          `json:"-"`
	RequestContext  context.Context `json:"-"`
}

// MobileSummary summarizes a mobile CLI conversation for list endpoints.
type MobileSummary struct {
	AccountID     string    `json:"account_id,omitempty"`
	AccountLabel  string    `json:"account_label,omitempty"`
	Generation    string    `json:"generation"`
	ID            string    `json:"id"`
	Workspace     string    `json:"workspace"`
	Title         string    `json:"title"`
	CustomTitle   string    `json:"custom_title,omitempty"`
	Pinned      bool      `json:"pinned"`
	Active      bool      `json:"active"`
	Running     bool      `json:"running"`
	MetadataSet bool      `json:"metadata_set"`
	Deleted       bool      `json:"deleted,omitempty"`
	Archived      bool      `json:"archived,omitempty"`
	Purged        bool      `json:"purged,omitempty"`
	Deleting      bool      `json:"deleting,omitempty"`
	Revision      uint64    `json:"revision"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// MobileTurn represents a single prompt/response turn inside a mobile conversation.
type MobileTurn struct {
	Tools       []cliconversation.ToolActivity `json:"tools,omitempty"`
	ID          string                         `json:"id"`
	Prompt      string                         `json:"prompt"`
	Text        string                         `json:"text"`
	Status      string                         `json:"status"`
	Error       string                         `json:"error,omitempty"`
	DeniedTools []string                       `json:"denied_tools,omitempty"`
	Truncated   bool                           `json:"truncated,omitempty"`
	Approval    *MobileApproval                `json:"approval,omitempty"`
}

// MobileApproval represents a pending tool approval request in a mobile conversation.
type MobileApproval struct {
	ID      string          `json:"id"`
	Tool    string          `json:"tool"`
	Input   json.RawMessage `json:"input"`
	Preview bool            `json:"preview,omitempty"`
}

// MobileSession returns the full conversation state for a mobile or terminal conversation view.
type MobileSession struct {
	AccountFailure  string `json:"account_failure,omitempty"`
	MediaWorkingDir string `json:"-"`
	MobileSummary
	Turns                 []MobileTurn `json:"turns"`
	SingleTurn            bool         `json:"single_turn,omitempty"`
	CanSend               *bool        `json:"can_send,omitempty"`
	ConnectionNotice      string       `json:"connection_notice,omitempty"`
	ConnectionWaiting     bool         `json:"connection_waiting,omitempty"`
	HistoryTruncated      bool         `json:"history_truncated,omitempty"`
	AcknowledgedRequestID string       `json:"acknowledged_request_id,omitempty"`
	TerminalAvailable     bool         `json:"terminal_available,omitempty"`
	DesktopTerminalID     string       `json:"desktop_terminal_id,omitempty"`
}

// MobileRecord stores persisted conversation transcript metadata on disk.
type MobileRecord struct {
	MobileSession
	CLIID           string            `json:"cli_id"`
	Launcher        string            `json:"launcher,omitempty"`
	Account         ClaudeSelection   `json:"account"`
	Resume          bool              `json:"resume"`
	Terminal        bool              `json:"terminal,omitempty"`
	GuestConfig     string            `json:"guest_config,omitempty"`
	GuestWorkspace  string            `json:"guest_workspace,omitempty"`
	Connection      string            `json:"connection,omitempty"`
	TerminalID      string            `json:"terminal_id,omitempty"`
	TerminalRunning bool              `json:"terminal_running,omitempty"`
	LegacyTurns     []MobileTurn      `json:"legacy_turns,omitempty"`
	Executions      []ClaudeExecution `json:"executions,omitempty"`
}
