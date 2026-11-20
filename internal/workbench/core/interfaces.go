package core

import (
	"context"
	"io"
	"os/exec"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

// TryLocker extends sync.Locker with non-blocking TryLock support.
type TryLocker interface {
	sync.Locker
	TryLock() bool
}

// TerminalPTY abstracts a platform PTY/ConPTY process stream used by terminals and safety probes.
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
	IsClientOnly() bool
	IsDesktopEntry() bool
	LocalVMStorage() bool
	StorageRecoveryRequired() bool
	MacSetupPending() bool
	IsGuestUpdateRequired() bool
	GuestCredentials() GuestCredentials
	ToolsNetworkAllowed() bool
	DesktopKey() ([]byte, error)
	WindowsCapabilities() (caps map[string]bool, release string, ok bool)
	WindowsRemoteHome() string
	RefreshWindowsComponents()
	MacOSProfile() *guestos.MacOSProfile
	WindowsProfile() *guestos.WindowsProfile
	OpLocker() TryLocker
	OpTryLock() bool
	OpUnlock()
	SafetyLocker() sync.Locker
	LifetimeContext() context.Context
	ControlContext() (context.Context, context.CancelFunc)
	BeginActivity(parent context.Context) (context.Context, func(), error)
	SetMacSetupProjectsChecked(t time.Time)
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
	MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd
	SSHTarget() string
	LinuxTemplate(script string) (string, error)
	LinuxPathHasPrefix(path, prefix string) bool
	RunMaintenanceScript(ctx context.Context, script string, stdout, stderr io.Writer) error
	RemoteWindowsCLIWorkspace(path string) (string, error)
	InspectVMLayout() (shares, netConfined bool)
	WindowsStatusHome(ctx context.Context) (string, error)
	Credentials() GuestCredentials
	EnvironmentDir() string
	InstanceDir() string
	Workspace() string
}

// GuestAPIExecutor abstracts HTTP/RPC calls into the guest browser/tailnet daemon.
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
	HasRemoteWindowsView(c *gin.Context) bool
	IssueTicket() string
	ConsumeTicket(token string) bool
}

// StorageRecoveryChecker checks whether environment storage recovery is pending.
type StorageRecoveryChecker interface {
	RequireStorageReady() error
	StorageRecoveryStatus() StorageRecoveryView
}

// RemoteRouter handles desktop/remote SSH request forwarding when active.
type RemoteRouter interface {
	RouteRemote(c *gin.Context) bool
	IsRemote() bool
	SetRemote(remote bool)
	ConnectionID() string
}

// EnvLifecycle exposes environment start/stop/attach/settings operations across domains.
type EnvLifecycle interface {
	StartEnvironment(syncTimezone bool) error
	StopEnvironment() error
	Attach() error
	PrepareEnvironment() error
	Apply(profile SavedProfile, restart bool) error
	SyncMacOSRegion(ctx context.Context, cfg cage.Config) error
	GuestUpdateRequired() bool
	LinuxSystem() (string, error)
	InvalidateDesktopStatus()
}

// SafetyController exposes network safety state, probing, and pause hooks across domains.
type SafetyController interface {
	RunSafetyCheck() error
	CheckMacOSNetwork() error
	MacOSGuestObservation(ctx context.Context, input map[string]any) (MacOSGuestObservation, error)
	GuestSettingsOK(v MacOSGuestObservation, cfg cage.Config) bool
	MonitorSafety()
	CancelMonitor()
	MonitorNetwork(ctx context.Context)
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
	StartWindowsNetwork() error
	CloseWindowsNetwork()
	SafetySnapshot() SafetySnapshot
	ApplyWindowsGuestSettings(ctx context.Context, cfg cage.Config) error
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

// TailnetController exposes guest Tailscale state refresh hooks to env/safety.
type TailnetController interface {
	RefreshInstalledTailnet() error
}

// NativeBrowserClient abstracts an initialized native guest browser JSON-RPC child session.
type NativeBrowserClient interface {
	Request(ctx context.Context, method, path string, input any) ([]byte, error)
	Close()
}

// BrowserController exposes cross-domain browser audit, homepage, favorites, and host mapping hooks.
type BrowserController interface {
	Audit(ctx context.Context) ([]byte, error)
	AuditNativeBrowser(ctx context.Context, path string, body any) ([]byte, error)
	BrowserAction(ctx context.Context, action string, body any) ([]byte, error)
	SetBrowserHome(ctx context.Context, home string) error
	SyncNativeProfile(ctx context.Context) error
	NoteNativeBrowserUse()
	NewWindowsPhoneBrowser(ctx context.Context) (NativeBrowserClient, error)
	NewMacOSPhoneBrowser(ctx context.Context, start func(context.Context) (*exec.Cmd, error)) NativeBrowserClient
	Close()
	CloseWindowsBrowser()
	BrowserStateForHost(body []byte) ([]byte, error)
	ReadFavorites() (Favorites, error)
	ChangeFavorites(input *FavoriteChange) (Favorites, error)
	PhoneGuestRequest(ctx context.Context, token, path string, body []byte, limit int64) ([]byte, int, error)
}

// BrowserBridge is an alias for BrowserController.
type BrowserBridge = BrowserController

// DisplayViewController coordinates display demand and shared RFB WebSocket streaming.
type DisplayViewController interface {
	AcquireDesktopView() (release func(), err error)
	AcquireBrowserView() (release func(), err error)
	ResetDesktopViews()
	ResetBrowserViews()
	BackgroundDesktopViews()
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
	ClientWorkspace() string
	CLIWorkspace(raw string) string
	WindowsProjectHistory() map[string]string
	ConnectProject(workspace string, add bool) (string, error)
	EnsureProjectShare(path string) error
	RestoreProjectShares()
	CloseProjectShares()
	RetryMacOSProjectShares()
	CheckMacOSSetupProjects(ctx context.Context) error
	IsMacOSProjectApproved(hostPath string) bool
	WindowsVMLayoutProjectSharesValid(envDir string, allowedPaths []string) bool
	RecoverClientMounts(ctx context.Context) error
	RequireCurrentLinuxTransferMount() error
	WindowsProjectForHost(workspace string) (id, path, grant string, err error)
	WindowsProjectForGuest(guestPath string) (id, path, grant string, err error)
	MacOSProjectPath(user, hostPath string) string
	MacOSLegacyProjectPath(user, hostPath string) string
	IsClientMountPath(path string) bool
	IsClientMountLive(path string) bool
}

// NativeWindowConnection represents an active host-to-guest native window RPC pipe.
type NativeWindowConnection interface {
	Close()
	Request(input, output any) error
}

// NativeGuestBridge abstracts macOS/Windows native RPC helpers across domains.
type NativeGuestBridge interface {
	WindowsDesktopRequest(ctx context.Context, action string, input any, output any) error
	WindowsDesktopQuick(ctx context.Context, action string, input any, output any) error
	MacOSWindowCall(ctx context.Context, input MacOSWindowRequest) ([]byte, error)
	MacOSWindowQuick(ctx context.Context, input MacOSWindowRequest) ([]byte, error)
	MacOSDesktopFileCall(ctx context.Context, input MacOSWindowRequest) (map[string]any, error)
	InvalidateDesktopStatus()
}

// DesktopController extends NativeGuestBridge with full claudedesktop window/RFB/attachment helpers.
type DesktopController interface {
	NativeGuestBridge
	StartClaudeDesktop() error
	DeviceDesktopState(ctx context.Context) (*DesktopStatusSummary, error)
	WindowsWindowConnection(ctx context.Context) (NativeWindowConnection, error)
	StartWindowConnection(cmd *exec.Cmd, cancel context.CancelFunc) (NativeWindowConnection, error)
	ServeWindowRFB(stream io.ReadWriter, initial WindowsWindowFrame, request func(map[string]any, any) error) error
	TransientWindowFrame(code string) bool
	WindowsGuestKeysym(key uint32, keyboard string) uint32
	MacOSWindowRPC(c *gin.Context, input MacOSWindowRequest)
	MacOSPasteDesktopImage(ctx context.Context, data []byte, window MacOSWindowRequest) (map[string]any, error)
	ValidMacOSAttachmentPath(value, name string) bool
	WindowsSaveAttachment(ctx context.Context, name string, body io.Reader) (map[string]any, error)
	GuestDesktopDownloads(ctx context.Context, action, id string) ([]BrowserDownloadInfo, error)
}

// NativeWindowBridge is an alias for DesktopController.
type NativeWindowBridge = DesktopController

// FilesBridge exposes browser/desktop file transfer and saved-download hooks to sibling domains.
type FilesBridge interface {
	FileTargetReady(target, id string) bool
	GuestFiles(ctx context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error)
	DownloadInfo(ctx context.Context, id string) (BrowserDownloadInfo, error)
	RetryNativeDownload(id string) (bool, error)
	NativeDownloadForHost(item BrowserDownloadInfo) BrowserDownloadInfo
	DiscardMissingNativeDownloads(records []BrowserDownloadInfo)
	NativeDownloadRevision() uint64
	ServeSavedDownloads(c *gin.Context)
}

// ClipboardBridge exposes clipboard upload command construction to desktop file transfers.
type ClipboardBridge interface {
	ClipboardUploadCommand(ctx context.Context) (*exec.Cmd, error)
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
	StartWindowsGuestTerminalRequest(cmd *exec.Cmd, open any) (TerminalPTY, error)
	ReadClaudeGuestSnapshot(ctx context.Context, id string) (ClaudeGuestSnapshot, error)
	ReadClaudeGuestUsage(ctx context.Context, id, subject string) (ClaudeGuestSnapshot, error)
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

// AccountManager exposes full Claude account selection, switching, and guest probing across domains.
type AccountManager interface {
	AccountInspector
	SelectClaudeAccount(requestedID string, login bool, workspace string) (ClaudeSelection, error)
	SelectTerminalClaudeAccount(command, requested string, login bool, workspace string) (ClaudeSelection, error)
	DefaultManagedShellAccount(workspace string) ClaudeSelection
	DefaultAccountBindingError() error
	NoteClaudeSelection(id, workspace string)
	ReadWindowsClaudeAccount(ctx context.Context, mode, id, subject string) (ClaudeGuestSnapshot, error)
	ConfirmClaudeLogin(ctx context.Context, id string) error
	ClaudeExitBindingErrorByID(id string) error
	SwitchClaudeAccount(ctx context.Context, id string, input ClaudeSwitchInput, automatic bool) error
	CancelClaudeSwitch(ctx context.Context, id, requestID string) error
	MonitorClaudeAccount(terminal TerminalHandle, id string)
	DiscoverableGuestIDs() ([]string, error)
	MatchGuestConfigAccount(configPath string, windows bool) (selection ClaudeSelection, label string, ok bool)
	AccountLabel(id string) string
	DefaultClaudeSubject(ctx context.Context) string
	ValidateClaudeSelection(selection ClaudeSelection) error
	SwitchPolicy() (string, error)
}

// MobileCoordinator exposes mobile turn/pairing and conversation bridge hooks across domains.
type MobileCoordinator interface {
	HasActiveTurns() bool
	HasActiveAccountTurn(accountID string) bool
	AccountActiveCounts() map[string]int
	StopAllTurns()
	PairedPhoneRoom(c *gin.Context) context.Context
	RestorePhone() error
	StopPhone()
	PhoneStatusMessage() string
	MobileAuthorized(ctx context.Context) bool
	AuthorizedMobileSession(c *gin.Context) (MobileSession, bool)
	AuthorizedMobileSessionRecord(c *gin.Context) (MobileSession, bool, bool)
	ConversationLocker() sync.Locker
	MobileRecord(id string) (*MobileRecord, error)
	SaveMobileRecordTerminalID(id, terminalID string) error
	SaveMobileRecordSwitch(record *MobileRecord) error
	SetMobileSwitchPolicy(id, policy string) error
	RunCLIChannel(ctx context.Context, mode string, input any, output any) error
	WindowsConversationInput(record *MobileRecord, input map[string]any) error
	WindowsCLIRequest(ctx context.Context, req map[string]any, output any) error
	MacOSLegacyWorkspace(record *MobileRecord) string
	CreateWindowsCLITerminal(input TerminalRequest) (TerminalHandle, error)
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
