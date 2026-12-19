package core

import (
	"context"
	"io"
	"net"
	"os/exec"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

// TryLocker extends sync.Locker with non-blocking TryLock support.
type TryLocker interface {
	sync.Locker
	TryLock() bool
}

// TerminalPTY abstracts a host PTY process stream used by terminals and safety probes.
type TerminalPTY interface {
	io.ReadWriteCloser
	Resize(cols, rows uint16) error
	Wait() error
	Kill() error
}

// EventPublisher emits real-time control-plane events onto the Control WebSocket hub.
type EventPublisher interface {
	Publish(eventType string, payload any) uint64
}

// EventSubscriberCounter is an optional interface implemented by EventPublisher
// hubs so background pollers can stay idle when zero UI clients are connected.
type EventSubscriberCounter interface {
	ClientCount() int
}

// UserActivityNotifier is an optional interface implemented by RuntimeContext /
// lifecycle services that record explicit user interaction for idle auto-suspend.
type UserActivityNotifier interface {
	NotifyUserActivity()
}

// BrowserViewInspector is an optional interface implemented by DisplayViewController
// implementations that report whether any browser/desktop view is currently active.
type BrowserViewInspector interface {
	HasActiveBrowserViews() bool
}

// BrowserViewCounter is an optional interface implemented by DisplayViewController
// implementations that report the active browser/desktop view count.
type BrowserViewCounter interface {
	ActiveBrowserViewCount() int
}

// InspectActiveBrowserViews queries a DisplayViewController or underlying display
// service via duck-typed BrowserViewInspector / BrowserViewCounter assertions.
func InspectActiveBrowserViews(target any) bool {
	if target == nil {
		return false
	}
	if inspector, ok := target.(BrowserViewInspector); ok {
		return inspector.HasActiveBrowserViews()
	}
	if counter, ok := target.(BrowserViewCounter); ok {
		return counter.ActiveBrowserViewCount() > 0
	}
	return false
}

// CountActiveBrowserViews queries a DisplayViewController or underlying display
// service via duck-typed BrowserViewCounter / BrowserViewInspector assertions.
func CountActiveBrowserViews(target any) int {
	if target == nil {
		return 0
	}
	if counter, ok := target.(BrowserViewCounter); ok {
		return counter.ActiveBrowserViewCount()
	}
	if inspector, ok := target.(BrowserViewInspector); ok && inspector.HasActiveBrowserViews() {
		return 1
	}
	return 0
}

// GuestTCPDialer is an optional interface implemented by GuestExecutor backends
// supporting persistent multiplexed SSH direct-tcpip forwarding without per-dial subprocesses.
type GuestTCPDialer interface {
	DialGuestTCP(ctx context.Context, addr string) (net.Conn, error)
}

// GuestRPCClient is an optional interface implemented by GuestExecutor backends
// supporting strongly-typed NDJSON RPC calls to the in-guest ladybox-guestd daemon.
type GuestRPCClient interface {
	CallGuestRPC(ctx context.Context, method string, params any, out any) error
}

// JobLauncher manages single-flight asynchronous workbench operations.
type JobLauncher interface {
	Launch(c *gin.Context, kind string, run func() error)
	SubmitJob(kind string, run func() error) (Job, error)
	Snapshot() Job
	Busy() bool
	SetMessage(message string)
	OperationContext() context.Context
	ExecutionWriter() io.Writer
}

// RuntimeContext exposes host/profile metadata, locks, and lifecycle contexts
// to domain subpackages without importing parent package workbench.
type RuntimeContext interface {
	Profile() string
	ConfigPath() string
	Exe() string
	Origin() string
	InstanceID() string
	IsReady() bool
	SetReady(ready bool)
	IsClosing() bool
	SetClosing(closing bool)
	IsVMRunning() bool
	IsDesktopEntry() bool
	LocalVMStorage() bool
	StorageRecoveryRequired() bool
	IsGuestUpdateRequired() bool
	GuestCredentials() GuestCredentials
	ToolsNetworkAllowed() bool
	DesktopKey() ([]byte, error)
	OpLocker() TryLocker
	OpTryLock() bool
	OpUnlock()
	SafetyLocker() sync.Locker
	LifetimeContext() context.Context
	ControlContext() (context.Context, context.CancelFunc)
	BeginActivity(parent context.Context) (context.Context, func(), error)
	NetworkMonitorDone() <-chan struct{}
	IncProjectOperationWaiters()
	DecProjectOperationWaiters()
	LockProjectOperation(ctx context.Context) bool
	Shutdown()
}

// PreferencesProvider exposes thread-safe reads and persistence of workbench Preferences.
type PreferencesProvider interface {
	GetPreferences() Preferences
	Workspace() string
	SetClientWorkspace(workspace string)
	SaveWorkspace(workspace string) error
	BrowserHomeURL() string
	SaveBrowserHomeURL(home string) error
	ClaudeTerminalCommand() string
}

// GuestExecutor abstracts host-to-guest SSH/script execution owned by env.
type GuestExecutor interface {
	Guest(ctx context.Context, command string) ([]byte, error)
	GuestQuick(ctx context.Context, command string) ([]byte, error)
	GuestControl(ctx context.Context, script, diagnosticSource string) ([]byte, error)
	GuestShared(ctx context.Context, script string) (GuestSessionReply, bool, error)
	SSHCommand(ctx context.Context, args ...string) *exec.Cmd
	SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd
	SSHTarget() string
	LinuxTemplate(script string) (string, error)
	LinuxPathHasPrefix(path, prefix string) bool
	RunMaintenanceScript(ctx context.Context, script string, stdout, stderr io.Writer) error
	InspectVMLayout() (shares, netConfined bool)
	Credentials() GuestCredentials
	EnvironmentDir() string
	InstanceDir() string
	Workspace() string
}

// GuestAPIExecutor abstracts HTTP/RPC calls into the guest browser daemon.
type GuestAPIExecutor interface {
	GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error)
	GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error)
}

// AuthProvider encapsulates session, launcher, and view proof verification.
type AuthProvider interface {
	CookieName() string
	SessionToken() string
	LauncherToken() string
	HasTrustedView(c *gin.Context) bool
	IssueTicket() string
	ConsumeTicket(token string) bool
}

// StorageRecoveryChecker checks whether environment storage recovery is pending.
type StorageRecoveryChecker interface {
	RequireStorageReady() error
	StorageRecoveryStatus() StorageRecoveryView
}

// RemoteRouter handles desktop gateway connection routing when active.
type RemoteRouter interface {
	RouteRemote(c *gin.Context) bool
	ConnectionID() string
}

// EnvLifecycle exposes environment start/stop/attach/settings operations across domains.
type EnvLifecycle interface {
	StartEnvironment(syncTimezone bool) error
	StopEnvironment() error
	Attach() error
	PrepareEnvironment() error
	Apply(profile SavedProfile, restart bool) error
	GuestUpdateRequired() bool
}

// SafetyController exposes network safety state, probing, and pause hooks across domains.
type SafetyController interface {
	RunSafetyCheck() error
	MonitorSafety()
	CancelMonitor()
	MonitorNetworkTick()
	CheckNetworkIfWanted() error
	CurrentExitIP() string
	LocationSnapshot() *Location
	NetworkPaused() bool
	ProxyNetworkLost() bool
	PauseVersion() uint64
	CurrentNetworkError() string
	ClearExitObservations()
	SetMonitorError(err string)
	PauseNetworkNow(reason string) error
	RevokeNetworkNow(reason string, pause bool) error
	FinishLocationProbe(cfg cage.Config, loc Location, probeErr error) error
	GateClient() (*cage.GateClient, error)
	PublishGate(state cage.GateStatus)
	RecoverNetwork()
	SaveNetworkIntent(paused bool) error
	ResumeNetworkIntentAt(generation uint64) error
	RestoreNetworkIntent() error
	SafetySnapshot() SafetySnapshot
}

// ProxyGateController exposes proxy gate control, activation, and location helpers.
type ProxyGateController interface {
	CloseProxyGate(reason string) error
	RebindProxyInterface()
	MonitorProxyInterface()
	EnsureProxyActive(ctx context.Context, cfg cage.Config) (cage.Config, error)
	ActivateProxy(store managedproxy.Store, old cage.Config) error
	CheckProxyHealth(ctx context.Context) error
	RefreshProxySubscriptions(ctx context.Context)
	SaveExitPolicyConfig(cfg cage.Config) error
	PhysicalProxyInterface(ctx context.Context) (string, error)
	AutoRegionSettings(cfg cage.Config, prefs Preferences, loc Location) cage.Config
	ProbeLocation(ctx context.Context, cfg cage.Config) (Location, error)
	ProbeLocationForIP(ctx context.Context, cfg cage.Config, ip string) (Location, error)
	IncompleteExitSamples(hostIP string, hostErr error, terminal NetworkObservation, terminalErr error, browser NetworkObservation, browserErr error) string
}

// ProxyController is an alias for ProxyGateController.
type ProxyController = ProxyGateController

// BrowserController exposes cross-domain browser audit, homepage, and host mapping hooks.
type BrowserController interface {
	Audit(ctx context.Context) ([]byte, error)
	BrowserAction(ctx context.Context, action string, body any) ([]byte, error)
	SetBrowserHome(ctx context.Context, home string) error
	Close()
	BrowserStateForHost(body []byte) ([]byte, error)
}

// BrowserBridge is an alias for BrowserController.
type BrowserBridge = BrowserController

// HostBrowserProvider is an optional interface implemented by browser.Service
// to support the macOS host-embedded Electron Chromium bridge.
type HostBrowserProvider interface {
	IsHostBrowserMode() bool
	BrowserMode() string
	SetHostBrowser(rawURL, token, mode string) error
	PushRuntimePolicy(ctx context.Context) error
	SwitchHostAccount(ctx context.Context, accountID string) error
	CleanupHostAccount(ctx context.Context, accountID string) error
	SyncGuestOpenReverseBridge(ctx context.Context) error
	ClearGuestOpenReverseBridge(ctx context.Context)
	CloseActiveProxyConnections()
}

// AccountProxyQuarantineController is an optional interface implemented by
// browser.Service to mirror per-account VM egress revocation onto the host
// Electron browser proxy (severing live tunnels and failing closed on new dials).
type AccountProxyQuarantineController interface {
	RevokeAccountProxyEgress(accountID, reason string)
	ClearAccountProxyEgressRevoke(accountID string)
}

// DisplayViewController coordinates display demand and shared RFB WebSocket streaming.
type DisplayViewController interface {
	AcquireBrowserView() (release func(), err error)
	ResetBrowserViews()
	BackgroundBrowserViews()
	StreamVNC(c *gin.Context, reader io.Reader, writer io.Writer, closeTransport func())
}

// ProjectResolver provides authorized project path mapping and share lifecycle hooks.
type ProjectResolver interface {
	ProjectPaths() ([]string, error)
	ProjectWorkspace(path string) (string, error)
	ProjectGroups() ([]ProjectGroup, error)
	ProjectFolders(workspace string) ([]string, error)
	ProjectAdditionalDirectories(workspace string) ([]string, error)
	ProjectErrors() []ProjectShareError
	ProjectShareCount() int
	ProjectMountModes() map[string]string
	CLIWorkspace(raw string) string
	ConnectProject(workspace string, add bool) (string, error)
	EnsureProjectShare(path string) error
	RestoreProjectShares()
	CloseProjectShares()
	RequireCurrentLinuxTransferMount() error
}

// FilesBridge exposes browser/desktop file transfer and saved-download hooks to sibling domains.
type FilesBridge interface {
	FileTargetReady(target, id string) bool
	GuestFiles(ctx context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error)
	DownloadInfo(ctx context.Context, id string) (BrowserDownloadInfo, error)
	ServeSavedDownloads(c *gin.Context)
}

// TerminalHandle exposes lifecycle and input controls for a single running PTY session.
type TerminalHandle interface {
	ID() string
	Summary() map[string]any
	OwnsConversation() bool
	Done() <-chan struct{}
	History() []byte
	EnqueueInput(ctx context.Context, input string) error
	StartCLIStartup()
	FinishCLIStartup()
	SetConversation(sharedID, connID string)
	SetConversationEnded()
}

// TerminalInspector exposes live terminal session status and lifecycle controls across domains.
type TerminalInspector interface {
	HasLiveTerminals() bool
	TerminalSnapshots() []map[string]any
	CanStart() error
	IsTerminalReady(id string) bool
	GetTerminal(id string) TerminalHandle
	TerminalForConversation(connID string) TerminalHandle
	ExistingClaudeLogin(accountID string, login bool) (TerminalHandle, error)
	CreateTerminal(input TerminalRequest) (TerminalHandle, error)
	CreateTerminalLocked(input TerminalRequest) (TerminalHandle, error)
	StartSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection ClaudeSelection, finished func(), start func() (TerminalPTY, error)) (TerminalHandle, error)
	ReadClaudeGuestSnapshot(ctx context.Context, id string) (ClaudeGuestSnapshot, error)
	ReadClaudeGuestUsage(ctx context.Context, id, subject string) (ClaudeGuestSnapshot, error)
	RestorePersistedTerminals(ctx context.Context)
	Remove(id string)
	CloseAll()
	Close() error
}

// AccountInspector exposes Claude account summary state to safety/env.
type AccountInspector interface {
	ActiveAccounts() []string
	LoadClaudeAccountsForDeviceCheck() ([]AccountIsolationSummary, error)
	EvaluateSharedExitWarningForAccounts() string
}

// HardRevokeController is an optional interface implemented by safety.Service
// so proxy uplink changes, Mihomo core crashes, and wake transitions can lift
// policy hard-revoke backoff suppression and allow controlled recovery.
type HardRevokeController interface {
	ClearHardRevoke()
}

// ExitLedgerInspector is an optional interface exposed by accounts.Service for armor scoring.
type ExitLedgerInspector interface {
	ExitLedgerAlerts() []ExitLedgerAlert
}

// DedicatedExitLedger is an optional interface exposed by accounts.Service so
// safety monitoring can record live per-account exit observations and check
// banned-IP tombstones / cross-country travel constraints.
type DedicatedExitLedger interface {
	RecordAccountLiveExit(accountID, ip, country, asn string, isHosting bool) (bannedHit bool, crossCountryHit bool, detail string)
	IsBannedExitIP(ip string) bool
}

// AccountManager exposes full Claude account selection, switching, and guest probing across domains.
type AccountManager interface {
	AccountInspector
	SelectClaudeAccount(requestedID string, login bool, workspace string) (ClaudeSelection, error)
	SelectTerminalClaudeAccount(command, requested string, login bool, workspace string) (ClaudeSelection, error)
	DefaultManagedShellAccount(workspace string) ClaudeSelection
	DefaultAccountBindingError() error
	NoteClaudeSelection(id, workspace string)
	ConfirmClaudeLogin(ctx context.Context, id string) error
	ClaudeExitBindingErrorByID(id string) error
	ResolveActiveGuestAccount(id string) (guestID string, err error)
	DiscoverableGuestIDs() ([]string, error)
	MatchGuestConfigAccount(configPath string) (selection ClaudeSelection, label string, ok bool)
	AccountLabel(id string) string
	DefaultClaudeSubject(ctx context.Context) string
	ValidateClaudeSelection(selection ClaudeSelection) error
}

// MobileCoordinator exposes mobile turn/pairing and conversation bridge hooks across domains.
type MobileCoordinator interface {
	HasActiveTurns() bool
	HasActiveAccountTurn(accountID string) bool
	AccountActiveCounts() map[string]int
	StopAllTurns()
	MobileAuthorized(ctx context.Context) bool
	AuthorizedMobileSession(c *gin.Context) (MobileSession, bool)
	AuthorizedMobileSessionRecord(c *gin.Context) (MobileSession, bool, bool)
	ConversationLocker() sync.Locker
	MobileRecord(id string) (*MobileRecord, error)
	SaveMobileRecordTerminalID(id, terminalID string) error
	RunCLIChannel(ctx context.Context, mode string, input any, output any) error
	CheckFoldersIdle(ctx context.Context, projects, folders []string, ready bool) error
	PrepareCLIConnection(terminal TerminalHandle, id string)
	TerminalConversationView(ctx context.Context, id string) (MobileSession, error)
	TerminalConversationAction(ctx context.Context, id string, input map[string]any) (MobileSession, error)
	PrepareTerminalConversation(workspace string, selection ClaudeSelection, existing string) (string, *MobileRecord, error)
	StopTerminalConversation(ctx context.Context, view MobileSession, turnID string) (MobileSession, error)
	SetSessionArchived(id string, archived bool, requestContext context.Context) error
	TerminalSummaries() []map[string]any
}

// MobileCLIBridge is an alias for MobileCoordinator.
type MobileCLIBridge = MobileCoordinator

// ActiveProviderInfo describes the currently active managed custom Claude Code provider, if any.
type ActiveProviderInfo struct {
	Active         bool
	ID             string
	Name           string
	Model          string
	GuestConfigDir string
	BridgeBaseURL  string
	Env            map[string]string
	BridgeRunning  bool
}

// ProviderController exposes active custom provider state, bridge restoration,
// and deactivation hooks across IDE, terminal, and server orchestration layers.
type ProviderController interface {
	ActiveProvider() ActiveProviderInfo
	EnsureActiveBridge(ctx context.Context) error
	DeactivateForAccountSwitch(ctx context.Context) error
}

// IDEProviderHost lets the providers domain coordinate guest ws-ide restarts and status broadcasts.
type IDEProviderHost interface {
	PublishStatus(ctx context.Context)
	ActiveAccountID() string
	RestoreAccountEnv(ctx context.Context) error
	InvalidateStateAfterProviderChange(ctx context.Context)
}
