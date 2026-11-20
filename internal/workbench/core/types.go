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
	// AgentWindowHeader carries the native desktop window proof for agent native calls.
	AgentWindowHeader = "X-Cage-Agent-Window"

	ControlProtocol   = 1
	AgentProtocol     = 1
	RemoteAPIProtocol = 1

	DefaultBrowserHomeURL = "https://www.bing.com/"

	MacCLIInstall            = "/usr/local/libexec/ws-cli"
	MacOSWindowSocketCommand = `exec /usr/bin/nc -U "$HOME/Library/Caches/local.ws.GuestClaudeWindow/window.sock"`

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
	BalancedDisplay       bool   `json:"balanced_display"`
	ProjectFileCache      bool   `json:"project_file_cache"`
	MobileRelay           string `json:"mobile_relay,omitempty"`
	Workspace             string `json:"workspace"`
	BrowserHomeURL        string `json:"browser_home_url"`
	ClaudeTerminalCommand string `json:"claude_terminal_command"`
	Keyboard              string `json:"keyboard"`
	Clock12Hour           bool   `json:"clock_12_hour"`
	AutoTimezone          bool   `json:"auto_timezone"`
	AutoLanguage          bool   `json:"auto_language"`
	BlockHostingASN       bool   `json:"block_hosting_asn"`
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
	Token        string  `json:"token"`
	VNCPassword  string  `json:"-"`
	DisplayScale float64 `json:"display_scale"`
	DynamicScale bool    `json:"dynamic_scale"`
}

// StorageRecoveryView describes whether environment storage recovery is required.
type StorageRecoveryView struct {
	Required      bool   `json:"required"`
	Error         string `json:"error,omitempty"`
	RepairAllowed bool   `json:"repair_allowed"`
}

// EmbeddedAssets holds embedded helper scripts and prompt templates owned by
// the top-level workbench package so domain subpackages remain decoupled from
// embed paths referenced by external build/packaging scripts.
type EmbeddedAssets struct {
	SafetyProbePy            string
	MacOSSafetyProbeCJS      string
	MacOSDiagnosticsPy       string
	LinuxDesktopVisibilityPy string
	MacOSResourcesPy         string
	MacOSExtensionProbePL    string
	MobileCLISupervisorPy    string
	MobileCLIIdentityPy      string
	NativeComponentProbePy   string
	GuestSessionPy           string
	MacOSLocaleSH            string
	CLIChannelPy             string
	CLIChannelResumeMD       string
	ClaudeAccountResumeMD    string
	CacheMaintenancePy       string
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

// MacIPv6Probe describes an IPv6 route/source probe observation on macOS guests.
type MacIPv6Probe struct {
	Name          string `json:"name,omitempty"`
	Result        string `json:"result"`
	GlobalSources int    `json:"globalSources"`
	BoundIndex    int    `json:"boundIndex"`
	RouteVerified bool   `json:"routeVerified"`
}

// MacOSGuestObservation summarizes timezone, locale, network, and isolation state read from macOS guests.
type MacOSGuestObservation struct {
	IPv6UnscopedAbsent     bool               `json:"ipv6_unscoped_absent,omitempty"`
	IPv6Unbound            MacIPv6Probe       `json:"ipv6_unbound,omitempty"`
	IPv6Scoped             []MacIPv6Probe     `json:"ipv6_scoped,omitempty"`
	IPv6LinkSent           bool               `json:"ipv6_link_sent,omitempty"`
	IPv6LinkInterfaceValid bool               `json:"ipv6_link_interface_valid,omitempty"`
	ProcessLocale          string             `json:"process_locale,omitempty"`
	SystemLocale           string             `json:"system_locale,omitempty"`
	SystemLanguage         string             `json:"system_language,omitempty"`
	TZ                     string             `json:"tz"`
	Lang                   string             `json:"lang"`
	LCAll                  string             `json:"lc_all"`
	SystemTimezone         string             `json:"system_timezone"`
	LocaleValid            bool               `json:"locale_valid"`
	LocaltimeTarget        string             `json:"localtime_target,omitempty"`
	UnixTimeMs             *int64             `json:"unix_time_ms,omitempty"`
	UTCOffsetExpected      *int               `json:"utc_offset_expected,omitempty"`
	UTCOffsetActual        *int               `json:"utc_offset_actual,omitempty"`
	UTCOffsetSystem        *int               `json:"utc_offset_system,omitempty"`
	PublicConnected        bool               `json:"public_connected"`
	ManagementConnected    bool               `json:"management_connected"`
	IPv6Connected          bool               `json:"ipv6_connected"`
	IPv6DefaultRoutes      int                `json:"ipv6_default_routes"`
	UDPAttempted           bool               `json:"udp_attempted"`
	PublicDNSAnswered      bool               `json:"public_dns_answered"`
	PrivateFile            string             `json:"private_file"`
	SharedFile             bool               `json:"shared_file"`
	Egress                 NetworkObservation `json:"egress"`
	DNS                    NetworkObservation `json:"dns"`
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
}

// MacOSExitCandidate records a verified matching macOS exit IP candidate for static binding.
type MacOSExitCandidate struct {
	IP          string    `json:"ip"`
	Fingerprint string    `json:"-"`
	Run         string    `json:"-"`
	Observed    time.Time `json:"-"`
}

// SafetySnapshot captures the public network safety report, gate state, and verified exit IP.
type SafetySnapshot struct {
	MacOSExitCandidate    *MacOSExitCandidate `json:"macos_exit_candidate,omitempty"`
	Gate                  *cage.GateStatus    `json:"gate,omitempty"`
	Report                *cage.SafetyReport  `json:"report,omitempty"`
	Error                 string              `json:"error,omitempty"`
	ExitIP                string              `json:"exit_ip,omitempty"`
	VerifiedAt            time.Time           `json:"verified_at,omitempty"`
	WindowsNetworkRunning bool                `json:"-"`
}

// DesktopStatusSummary mirrors Claude Desktop runtime status without importing controlws.
type DesktopStatusSummary struct {
	Installed         bool    `json:"installed"`
	Version           string  `json:"version,omitempty"`
	Running           bool    `json:"running"`
	Failed            bool    `json:"failed"`
	Managed           bool    `json:"managed"`
	NativeUserSession bool    `json:"native_user_session,omitempty"`
	DisplayScale      float64 `json:"display_scale,omitempty"`
	FailureReason     string  `json:"failure_reason,omitempty"`
}

// PhoneSurfaceInput captures remote phone surface viewport and input actions.
type PhoneSurfaceInput struct {
	After       string   `json:"after,omitempty"`
	ReturnFrame bool     `json:"return_frame,omitempty"`
	ID          string   `json:"id,omitempty"`
	Profile     string   `json:"profile,omitempty"`
	Width       int      `json:"width,omitempty"`
	Height      int      `json:"height,omitempty"`
	PixelRatio  float64  `json:"pixel_ratio,omitempty"`
	URL         string   `json:"url,omitempty"`
	Type        string   `json:"type,omitempty"`
	X           *float64 `json:"x,omitempty"`
	Y           *float64 `json:"y,omitempty"`
	DX          *float64 `json:"dx,omitempty"`
	DY          *float64 `json:"dy,omitempty"`
	Document    string   `json:"document,omitempty"`
	Focus       string   `json:"focus,omitempty"`
	Text        string   `json:"text,omitempty"`
	Key         string   `json:"key,omitempty"`
}

// MacOSWindowRequest represents RPC payloads for macOS Claude Desktop and browser windows.
type MacOSWindowRequest struct {
	Surface    string             `json:"surface,omitempty"`
	Action     string             `json:"action"`
	Project    string             `json:"project,omitempty"`
	Nonce      string             `json:"nonce,omitempty"`
	Width      int                `json:"width,omitempty"`
	Height     int                `json:"height,omitempty"`
	Scale      float64            `json:"scale,omitempty"`
	Geometry   string             `json:"geometry,omitempty"`
	Window     uint32             `json:"window,omitempty"`
	PID        int32              `json:"pid,omitempty"`
	X          *float64           `json:"x,omitempty"`
	Y          *float64           `json:"y,omitempty"`
	Delta      *float64           `json:"delta,omitempty"`
	DeltaX     *float64           `json:"deltaX,omitempty"`
	Text       string             `json:"text,omitempty"`
	Key        string             `json:"key,omitempty"`
	Code       string             `json:"code,omitempty"`
	Down       *bool              `json:"down,omitempty"`
	Phase      string             `json:"phase,omitempty"`
	Button     *int               `json:"button,omitempty"`
	Buttons    int                `json:"buttons,omitempty"`
	Clicks     int                `json:"clicks,omitempty"`
	Shift      bool               `json:"shift,omitempty"`
	Cmd        bool               `json:"command,omitempty"`
	Control    bool               `json:"control,omitempty"`
	Alt        bool               `json:"alt,omitempty"`
	Mode       string             `json:"mode,omitempty"`
	Context    string             `json:"context,omitempty"`
	Session    string             `json:"session,omitempty"`
	After      string             `json:"after,omitempty"`
	KeepAlive  bool               `json:"keepAlive,omitempty"`
	Refresh    bool               `json:"refresh,omitempty"`
	Wait       bool               `json:"wait,omitempty"`
	Binary     bool               `json:"binary,omitempty"`
	ID         string             `json:"id,omitempty"`
	IDs        []string           `json:"ids,omitempty"`
	Kind       string             `json:"kind,omitempty"`
	Transfer   string             `json:"transfer,omitempty"`
	Sequence   int                `json:"sequence"`
	Path       string             `json:"path,omitempty"`
	Error      string             `json:"error,omitempty"`
	Files      []string           `json:"files,omitempty"`
	Phone      *PhoneSurfaceInput `json:"phone,omitempty"`
	PhoneToken string             `json:"phone_token,omitempty"`
}

// WindowsWindowFrame carries a captured Windows native window framebuffer update.
type WindowsWindowFrame struct {
	Sequence  string              `json:"sequence,omitempty"`
	Unchanged bool                `json:"unchanged,omitempty"`
	ID        string              `json:"id"`
	Document  string              `json:"document"`
	PNG       string              `json:"png"`
	JPEG      string              `json:"jpeg"`
	Width     int                 `json:"width"`
	Height    int                 `json:"height"`
	Target    string              `json:"target"`
	Density   float64             `json:"density"`
	Panes     []WindowsWindowPane `json:"panes,omitempty"`
	Overlays  []WindowsWindowPane `json:"overlays,omitempty"`
	Wheel     bool                `json:"pixelWheel,omitempty"`
}

// WindowsWindowPane positions a child pane or overlay inside a WindowsWindowFrame.
type WindowsWindowPane struct {
	WindowsWindowFrame
	X int `json:"x"`
	Y int `json:"y"`
}

// WindowsWindowFailure represents a typed guest window RPC error code.
type WindowsWindowFailure struct {
	Code string
}

func (e WindowsWindowFailure) Error() string {
	return "Windows 应用操作未完成，请确认客机已解锁且 Claude 窗口仍在运行"
}

// TransientWindowFrame reports whether a Windows window error code warrants brief frame retry.
func TransientWindowFrame(code string) bool {
	switch code {
	case "browser_window_unavailable", "browser_target_changed", "target_changed", "desktop_target_changed", "desktop_capture_busy", "desktop_empty_frame":
		return true
	}
	return false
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

// Favorite stores a single browser bookmark item.
type Favorite struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	FolderID string `json:"folder_id"`
}

// FavoriteFolder stores a browser bookmark folder.
type FavoriteFolder struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// Favorites holds all user browser bookmarks and folders.
type Favorites struct {
	Items   []Favorite       `json:"items"`
	Folders []FavoriteFolder `json:"folders"`
}

// FavoriteChange describes a bookmark mutation payload for /api/favorites and mobile favorites.
type FavoriteChange struct {
	Action   string `json:"action"`
	ID       string `json:"id"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	FolderID string `json:"folder_id"`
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

// ClaudeAccountSwitch tracks an active or completed mid-conversation Claude account handoff.
type ClaudeAccountSwitch struct {
	ID          string          `json:"id"`
	Phase       string          `json:"phase"`
	Source      ClaudeExecution `json:"source"`
	Target      ClaudeSelection `json:"target"`
	TargetID    string          `json:"target_cli_id"`
	TargetLabel string          `json:"target_label"`
	Connection  string          `json:"connection"`
	Error       string          `json:"error,omitempty"`
	Warning     string          `json:"warning,omitempty"`
	Continue    bool            `json:"continue"`
}

// ClaudeSwitchView renders public Claude account handoff state inside a mobile session view.
type ClaudeSwitchView struct {
	ID          string `json:"id"`
	Phase       string `json:"phase"`
	TargetLabel string `json:"target_label"`
	Error       string `json:"error,omitempty"`
	Warning     string `json:"warning,omitempty"`
}

// ClaudeSwitchInput captures manual/policy account handoff actions.
type ClaudeSwitchInput struct {
	Action              string `json:"action"`
	Policy              string `json:"policy"`
	Target              string `json:"target"`
	RequestID           string `json:"request_id"`
	SourceID            string `json:"source_id"`
	Confirm             bool   `json:"confirm"`
	Continue            bool   `json:"continue"`
	AcknowledgeSameExit bool   `json:"acknowledge_same_exit,omitempty"`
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
	Pinned        bool      `json:"pinned"`
	Active        bool      `json:"active"`
	Running       bool      `json:"running"`
	ClaudeDesktop bool      `json:"claude_desktop,omitempty"`
	MetadataSet   bool      `json:"metadata_set"`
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
	SwitchPolicy          string            `json:"switch_policy,omitempty"`
	AccountFailure        string            `json:"account_failure,omitempty"`
	AccountSwitch         *ClaudeSwitchView `json:"account_switch,omitempty"`
	MediaWorkingDir       string            `json:"-"`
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
	CLIID            string               `json:"cli_id"`
	Launcher         string               `json:"launcher,omitempty"`
	Account          ClaudeSelection      `json:"account"`
	Resume           bool                 `json:"resume"`
	Terminal         bool                 `json:"terminal,omitempty"`
	GuestConfig      string               `json:"guest_config,omitempty"`
	GuestWorkspace   string               `json:"guest_workspace,omitempty"`
	Connection       string               `json:"connection,omitempty"`
	TerminalID       string               `json:"terminal_id,omitempty"`
	TerminalRunning  bool                 `json:"terminal_running,omitempty"`
	LegacyTurns      []MobileTurn         `json:"legacy_turns,omitempty"`
	Switch           *ClaudeAccountSwitch `json:"switch,omitempty"`
	Executions       []ClaudeExecution    `json:"executions,omitempty"`
	ResumeTranscript string               `json:"resume_transcript,omitempty"`
}
