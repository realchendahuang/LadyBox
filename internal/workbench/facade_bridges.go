package workbench

import (
	"context"
	"io"
	"os/exec"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// serverAuth implements core.AuthProvider backed by the workbench session secret,
// launcher control token, and single-use launch tickets.
type serverAuth struct {
	mu      sync.Mutex
	origin  string
	token   string
	session string
	tickets map[string]time.Time
}

func (a *serverAuth) CookieName() string   { return core.SessionCookieName(a.origin) }
func (a *serverAuth) SessionToken() string { return a.session }
func (a *serverAuth) LauncherToken() string { return a.token }

func (a *serverAuth) HasTrustedView(c *gin.Context) bool {
	return core.HasTrustedView(c.Request, a.origin, a.token)
}

func (a *serverAuth) HasRemoteWindowsView(c *gin.Context) bool {
	return core.HasRemoteWindowsView(c.Request, a.origin, a.token)
}

func (a *serverAuth) IssueTicket() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.tickets == nil {
		a.tickets = map[string]time.Time{}
	}
	now := time.Now()
	for token, expires := range a.tickets {
		if now.After(expires) {
			delete(a.tickets, token)
		}
	}
	token := core.RandomToken()
	a.tickets[token] = now.Add(time.Minute)
	return token
}

func (a *serverAuth) ConsumeTicket(token string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	expires, ok := a.tickets[token]
	delete(a.tickets, token)
	return ok && time.Now().Before(expires)
}

// Lazy forwarding bridges allow domain services with bidirectional dependencies
// to receive valid non-nil interface values at New(deps) construction time.

type safetyBridge struct{ s *Server }

func (b *safetyBridge) RunSafetyCheck() error             { return b.s.safetySvc.RunSafetyCheck() }
func (b *safetyBridge) CheckMacOSNetwork() error          { return b.s.safetySvc.CheckMacOSNetwork() }
func (b *safetyBridge) MacOSGuestObservation(ctx context.Context, input map[string]any) (core.MacOSGuestObservation, error) {
	return b.s.safetySvc.MacOSGuestObservation(ctx, input)
}
func (b *safetyBridge) GuestSettingsOK(v core.MacOSGuestObservation, cfg cage.Config) bool {
	return b.s.safetySvc.GuestSettingsOK(v, cfg)
}
func (b *safetyBridge) MonitorSafety()                    { b.s.safetySvc.MonitorSafety() }
func (b *safetyBridge) CancelMonitor()                    { b.s.safetySvc.CancelMonitor() }
func (b *safetyBridge) MonitorNetwork(ctx context.Context) { b.s.safetySvc.MonitorNetwork(ctx) }
func (b *safetyBridge) MonitorNetworkTick()               { b.s.safetySvc.MonitorNetworkTick() }
func (b *safetyBridge) CheckNetworkIfWanted() error       { return b.s.safetySvc.CheckNetworkIfWanted() }
func (b *safetyBridge) CurrentExitIP() string             { return b.s.safetySvc.CurrentExitIP() }
func (b *safetyBridge) LocationSnapshot() *core.Location  { return b.s.safetySvc.LocationSnapshot() }
func (b *safetyBridge) NetworkPaused() bool               { return b.s.safetySvc.NetworkPaused() }
func (b *safetyBridge) ProxyNetworkLost() bool            { return b.s.safetySvc.ProxyNetworkLost() }
func (b *safetyBridge) PauseVersion() uint64              { return b.s.safetySvc.PauseVersion() }
func (b *safetyBridge) CurrentNetworkError() string       { return b.s.safetySvc.CurrentNetworkError() }
func (b *safetyBridge) ClearExitObservations()            { b.s.safetySvc.ClearExitObservations() }
func (b *safetyBridge) SetMonitorError(err string)        { b.s.safetySvc.SetMonitorError(err) }
func (b *safetyBridge) PauseNetworkNow(reason string) error {
	return b.s.safetySvc.PauseNetworkNow(reason)
}
func (b *safetyBridge) RevokeNetworkNow(reason string, pause bool) error {
	return b.s.safetySvc.RevokeNetworkNow(reason, pause)
}
func (b *safetyBridge) FinishLocationProbe(cfg cage.Config, loc core.Location, probeErr error) error {
	return b.s.safetySvc.FinishLocationProbe(cfg, loc, probeErr)
}
func (b *safetyBridge) GateClient() (*cage.GateClient, error) { return b.s.safetySvc.GateClient() }
func (b *safetyBridge) PublishGate(state cage.GateStatus)    { b.s.safetySvc.PublishGate(state) }
func (b *safetyBridge) RecoverNetwork()                      { b.s.safetySvc.RecoverNetwork() }
func (b *safetyBridge) SaveNetworkIntent(paused bool) error {
	return b.s.safetySvc.SaveNetworkIntent(paused)
}
func (b *safetyBridge) ResumeNetworkIntentAt(generation uint64) error {
	return b.s.safetySvc.ResumeNetworkIntentAt(generation)
}
func (b *safetyBridge) RestoreNetworkIntent() error { return b.s.safetySvc.RestoreNetworkIntent() }
func (b *safetyBridge) StartWindowsNetwork() error  { return b.s.safetySvc.StartWindowsNetwork() }
func (b *safetyBridge) CloseWindowsNetwork()        { b.s.safetySvc.CloseWindowsNetwork() }
func (b *safetyBridge) SafetySnapshot() core.SafetySnapshot {
	return b.s.safetySvc.SafetySnapshot()
}
func (b *safetyBridge) ApplyWindowsGuestSettings(ctx context.Context, cfg cage.Config) error {
	return b.s.safetySvc.ApplyWindowsGuestSettings(ctx, cfg)
}

type proxyBridge struct{ s *Server }

func (b *proxyBridge) CloseProxyGate(reason string) error { return b.s.proxySvc.CloseProxyGate(reason) }
func (b *proxyBridge) RebindProxyInterface()              { b.s.proxySvc.RebindProxyInterface() }
func (b *proxyBridge) MonitorProxyInterface()             { b.s.proxySvc.MonitorProxyInterface() }
func (b *proxyBridge) EnsureProxyActive(ctx context.Context, cfg cage.Config) (cage.Config, error) {
	return b.s.proxySvc.EnsureProxyActive(ctx, cfg)
}
func (b *proxyBridge) ActivateProxy(store managedproxy.Store, old cage.Config) error {
	return b.s.proxySvc.ActivateProxy(store, old)
}
func (b *proxyBridge) CheckProxyHealth(ctx context.Context) error {
	return b.s.proxySvc.CheckProxyHealth(ctx)
}
func (b *proxyBridge) RefreshProxySubscriptions(ctx context.Context) {
	b.s.proxySvc.RefreshProxySubscriptions(ctx)
}
func (b *proxyBridge) SaveExitPolicyConfig(cfg cage.Config) error {
	return b.s.proxySvc.SaveExitPolicyConfig(cfg)
}
func (b *proxyBridge) PhysicalProxyInterface(ctx context.Context) (string, error) {
	return b.s.proxySvc.PhysicalProxyInterface(ctx)
}
func (b *proxyBridge) AutoRegionSettings(cfg cage.Config, prefs core.Preferences, loc core.Location) cage.Config {
	return b.s.proxySvc.AutoRegionSettings(cfg, prefs, loc)
}
func (b *proxyBridge) ProbeLocation(ctx context.Context, cfg cage.Config) (core.Location, error) {
	return b.s.proxySvc.ProbeLocation(ctx, cfg)
}
func (b *proxyBridge) ProbeLocationForIP(ctx context.Context, cfg cage.Config, ip string) (core.Location, error) {
	return b.s.proxySvc.ProbeLocationForIP(ctx, cfg, ip)
}
func (b *proxyBridge) IncompleteExitSamples(hostIP string, hostErr error, terminal core.NetworkObservation, terminalErr error, browser core.NetworkObservation, browserErr error) string {
	return b.s.proxySvc.IncompleteExitSamples(hostIP, hostErr, terminal, terminalErr, browser, browserErr)
}

type tailnetBridge struct{ s *Server }

func (b *tailnetBridge) RefreshInstalledTailnet() error {
	return b.s.tailnetSvc.RefreshInstalledTailnet()
}

type browserBridge struct{ s *Server }

func (b *browserBridge) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	return b.s.browserSvc.GuestAPI(ctx, method, path, body)
}
func (b *browserBridge) GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	return b.s.browserSvc.GuestAPIWithToken(ctx, token, method, path, body)
}
func (b *browserBridge) Audit(ctx context.Context) ([]byte, error) {
	return b.s.browserSvc.Audit(ctx)
}
func (b *browserBridge) AuditNativeBrowser(ctx context.Context, path string, body any) ([]byte, error) {
	return b.s.browserSvc.AuditNativeBrowser(ctx, path, body)
}
func (b *browserBridge) BrowserAction(ctx context.Context, action string, body any) ([]byte, error) {
	return b.s.browserSvc.BrowserAction(ctx, action, body)
}
func (b *browserBridge) SetBrowserHome(ctx context.Context, home string) error {
	return b.s.browserSvc.SetBrowserHome(ctx, home)
}
func (b *browserBridge) SyncNativeProfile(ctx context.Context) error {
	return b.s.browserSvc.SyncNativeProfile(ctx)
}
func (b *browserBridge) NoteNativeBrowserUse() { b.s.browserSvc.NoteNativeBrowserUse() }
func (b *browserBridge) NewWindowsPhoneBrowser(ctx context.Context) (core.NativeBrowserClient, error) {
	return b.s.browserSvc.NewWindowsPhoneBrowser(ctx)
}
func (b *browserBridge) NewMacOSPhoneBrowser(ctx context.Context, start func(context.Context) (*exec.Cmd, error)) core.NativeBrowserClient {
	return b.s.browserSvc.NewMacOSPhoneBrowser(ctx, start)
}
func (b *browserBridge) Close()                     { b.s.browserSvc.Close() }
func (b *browserBridge) CloseWindowsBrowser()       { b.s.browserSvc.CloseWindowsBrowser() }
func (b *browserBridge) BrowserStateForHost(body []byte) ([]byte, error) {
	return b.s.browserSvc.BrowserStateForHost(body)
}
func (b *browserBridge) ReadFavorites() (core.Favorites, error) {
	return b.s.browserSvc.ReadFavorites()
}
func (b *browserBridge) ChangeFavorites(input *core.FavoriteChange) (core.Favorites, error) {
	return b.s.browserSvc.ChangeFavorites(input)
}
func (b *browserBridge) PhoneGuestRequest(ctx context.Context, token, path string, body []byte, limit int64) ([]byte, int, error) {
	return b.s.browserSvc.PhoneGuestRequest(ctx, token, path, body, limit)
}

type displayBridge struct{ s *Server }

func (b *displayBridge) AcquireDesktopView() (func(), error) {
	return b.s.displaySvc.AcquireDesktopView()
}
func (b *displayBridge) AcquireBrowserView() (func(), error) {
	return b.s.displaySvc.AcquireBrowserView()
}
func (b *displayBridge) ResetDesktopViews()      { b.s.displaySvc.ResetDesktopViews() }
func (b *displayBridge) ResetBrowserViews()      { b.s.displaySvc.ResetBrowserViews() }
func (b *displayBridge) BackgroundDesktopViews() { b.s.displaySvc.BackgroundDesktopViews() }
func (b *displayBridge) BackgroundBrowserViews() { b.s.displaySvc.BackgroundBrowserViews() }
func (b *displayBridge) StreamVNC(c *gin.Context, reader io.Reader, writer io.Writer, closeTransport func()) {
	b.s.displaySvc.StreamVNC(c, reader, writer, closeTransport)
}

type filesBridge struct{ s *Server }

func (b *filesBridge) FileTargetReady(target, id string) bool {
	return b.s.filesSvc.FileTargetReady(target, id)
}
func (b *filesBridge) GuestFiles(ctx context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error) {
	return b.s.filesSvc.GuestFiles(ctx, target, method, path, body, name)
}
func (b *filesBridge) DownloadInfo(ctx context.Context, id string) (core.BrowserDownloadInfo, error) {
	return b.s.filesSvc.DownloadInfo(ctx, id)
}
func (b *filesBridge) RetryNativeDownload(id string) (bool, error) {
	return b.s.filesSvc.RetryNativeDownload(id)
}
func (b *filesBridge) NativeDownloadForHost(item core.BrowserDownloadInfo) core.BrowserDownloadInfo {
	return b.s.filesSvc.NativeDownloadForHost(item)
}
func (b *filesBridge) DiscardMissingNativeDownloads(records []core.BrowserDownloadInfo) {
	b.s.filesSvc.DiscardMissingNativeDownloads(records)
}
func (b *filesBridge) NativeDownloadRevision() uint64 { return b.s.filesSvc.NativeDownloadRevision() }
func (b *filesBridge) ServeSavedDownloads(c *gin.Context) {
	b.s.filesSvc.ServeSavedDownloads(c)
}

type clipboardBridge struct{ s *Server }

func (b *clipboardBridge) ClipboardUploadCommand(ctx context.Context) (*exec.Cmd, error) {
	return b.s.clipboardSvc.ClipboardUploadCommand(ctx)
}

type projectBridge struct{ s *Server }

func (b *projectBridge) ProjectPaths() ([]string, error) { return b.s.projectsSvc.ProjectPaths() }
func (b *projectBridge) ProjectWorkspace(path string) (string, error) {
	return b.s.projectsSvc.ProjectWorkspace(path)
}
func (b *projectBridge) ProjectGroups() ([]core.ProjectGroup, error) {
	return b.s.projectsSvc.ProjectGroups()
}
func (b *projectBridge) ProjectFolders(workspace string) ([]string, error) {
	return b.s.projectsSvc.ProjectFolders(workspace)
}
func (b *projectBridge) ProjectAdditionalDirectories(workspace string) ([]string, error) {
	return b.s.projectsSvc.ProjectAdditionalDirectories(workspace)
}
func (b *projectBridge) ProjectErrors() []core.ProjectShareError {
	return b.s.projectsSvc.ProjectErrors()
}
func (b *projectBridge) ProjectShareCount() int        { return b.s.projectsSvc.ProjectShareCount() }
func (b *projectBridge) ClientWorkspace() string       { return b.s.projectsSvc.ClientWorkspace() }
func (b *projectBridge) CLIWorkspace(raw string) string { return b.s.projectsSvc.CLIWorkspace(raw) }
func (b *projectBridge) WindowsProjectHistory() map[string]string {
	return b.s.projectsSvc.WindowsProjectHistory()
}
func (b *projectBridge) ConnectProject(workspace string, add bool) (string, error) {
	return b.s.projectsSvc.ConnectProject(workspace, add)
}
func (b *projectBridge) EnsureProjectShare(path string) error {
	return b.s.projectsSvc.EnsureProjectShare(path)
}
func (b *projectBridge) RestoreProjectShares()   { b.s.projectsSvc.RestoreProjectShares() }
func (b *projectBridge) CloseProjectShares()     { b.s.projectsSvc.CloseProjectShares() }
func (b *projectBridge) RetryMacOSProjectShares() { b.s.projectsSvc.RetryMacOSProjectShares() }
func (b *projectBridge) CheckMacOSSetupProjects(ctx context.Context) error {
	return b.s.projectsSvc.CheckMacOSSetupProjects(ctx)
}
func (b *projectBridge) IsMacOSProjectApproved(hostPath string) bool {
	return b.s.projectsSvc.IsMacOSProjectApproved(hostPath)
}
func (b *projectBridge) WindowsVMLayoutProjectSharesValid(envDir string, allowedPaths []string) bool {
	return b.s.projectsSvc.WindowsVMLayoutProjectSharesValid(envDir, allowedPaths)
}
func (b *projectBridge) RecoverClientMounts(ctx context.Context) error {
	return b.s.projectsSvc.RecoverClientMounts(ctx)
}
func (b *projectBridge) RequireCurrentLinuxTransferMount() error {
	return b.s.projectsSvc.RequireCurrentLinuxTransferMount()
}
func (b *projectBridge) WindowsProjectForHost(workspace string) (string, string, string, error) {
	return b.s.projectsSvc.WindowsProjectForHost(workspace)
}
func (b *projectBridge) WindowsProjectForGuest(guestPath string) (string, string, string, error) {
	return b.s.projectsSvc.WindowsProjectForGuest(guestPath)
}
func (b *projectBridge) MacOSProjectPath(user, hostPath string) string {
	return b.s.projectsSvc.MacOSProjectPath(user, hostPath)
}
func (b *projectBridge) MacOSLegacyProjectPath(user, hostPath string) string {
	return b.s.projectsSvc.MacOSLegacyProjectPath(user, hostPath)
}
func (b *projectBridge) IsClientMountPath(path string) bool {
	return b.s.projectsSvc.IsClientMountPath(path)
}
func (b *projectBridge) IsClientMountLive(path string) bool {
	return b.s.projectsSvc.IsClientMountLive(path)
}

// claudedesktopNativeBridge breaks any NativeGuestBridge recursion cleanly by sending
// quick probes through env.Service's persistent native control relays and file calls through files.Service.
type claudedesktopNativeBridge struct{ s *Server }

func (b *claudedesktopNativeBridge) WindowsDesktopRequest(ctx context.Context, action string, input any, output any) error {
	return b.s.claudedesktopSvc.WindowsDesktopRequest(ctx, action, input, output)
}
func (b *claudedesktopNativeBridge) WindowsDesktopQuick(ctx context.Context, action string, input any, output any) error {
	payload, _ := input.(map[string]any)
	return b.s.envSvc.WindowsDesktopQuick(ctx, action, payload, output)
}
func (b *claudedesktopNativeBridge) MacOSWindowCall(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return b.s.claudedesktopSvc.MacOSWindowCall(ctx, input)
}
func (b *claudedesktopNativeBridge) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return b.s.envSvc.MacOSWindowQuick(ctx, input)
}
func (b *claudedesktopNativeBridge) MacOSDesktopFileCall(ctx context.Context, input core.MacOSWindowRequest) (map[string]any, error) {
	return b.s.filesSvc.MacOSDesktopFileCall(ctx, input)
}
func (b *claudedesktopNativeBridge) InvalidateDesktopStatus() {
	b.s.claudedesktopSvc.InvalidateDesktopStatus()
}

type desktopBridge struct{ s *Server }

func (b *desktopBridge) WindowsDesktopRequest(ctx context.Context, action string, input any, output any) error {
	return b.s.claudedesktopSvc.WindowsDesktopRequest(ctx, action, input, output)
}
func (b *desktopBridge) WindowsDesktopQuick(ctx context.Context, action string, input any, output any) error {
	return b.s.claudedesktopSvc.WindowsDesktopQuick(ctx, action, input, output)
}
func (b *desktopBridge) MacOSWindowCall(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return b.s.claudedesktopSvc.MacOSWindowCall(ctx, input)
}
func (b *desktopBridge) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return b.s.claudedesktopSvc.MacOSWindowQuick(ctx, input)
}
func (b *desktopBridge) MacOSDesktopFileCall(ctx context.Context, input core.MacOSWindowRequest) (map[string]any, error) {
	return b.s.filesSvc.MacOSDesktopFileCall(ctx, input)
}
func (b *desktopBridge) InvalidateDesktopStatus() {
	b.s.claudedesktopSvc.InvalidateDesktopStatus()
}
func (b *desktopBridge) StartClaudeDesktop() error {
	return b.s.claudedesktopSvc.StartClaudeDesktop()
}
func (b *desktopBridge) DeviceDesktopState(ctx context.Context) (*core.DesktopStatusSummary, error) {
	return b.s.claudedesktopSvc.DeviceDesktopState(ctx)
}
func (b *desktopBridge) WindowsWindowConnection(ctx context.Context) (core.NativeWindowConnection, error) {
	return b.s.claudedesktopSvc.WindowsWindowConnection(ctx)
}
func (b *desktopBridge) StartWindowConnection(cmd *exec.Cmd, cancel context.CancelFunc) (core.NativeWindowConnection, error) {
	return b.s.claudedesktopSvc.StartWindowConnection(cmd, cancel)
}
func (b *desktopBridge) ServeWindowRFB(stream io.ReadWriter, initial core.WindowsWindowFrame, request func(map[string]any, any) error) error {
	return b.s.claudedesktopSvc.ServeWindowRFB(stream, initial, request)
}
func (b *desktopBridge) TransientWindowFrame(code string) bool {
	return core.TransientWindowFrame(code)
}
func (b *desktopBridge) WindowsGuestKeysym(key uint32, keyboard string) uint32 {
	return b.s.claudedesktopSvc.WindowsGuestKeysym(key, keyboard)
}
func (b *desktopBridge) MacOSWindowRPC(c *gin.Context, input core.MacOSWindowRequest) {
	b.s.claudedesktopSvc.MacOSWindowRPC(c, input)
}
func (b *desktopBridge) MacOSPasteDesktopImage(ctx context.Context, data []byte, window core.MacOSWindowRequest) (map[string]any, error) {
	return b.s.filesSvc.MacOSPasteDesktopImage(ctx, data, window)
}
func (b *desktopBridge) ValidMacOSAttachmentPath(value, name string) bool {
	return b.s.filesSvc.ValidMacOSAttachmentPath(value, name)
}
func (b *desktopBridge) WindowsSaveAttachment(ctx context.Context, name string, body io.Reader) (map[string]any, error) {
	return b.s.filesSvc.WindowsSaveAttachment(ctx, name, body)
}
func (b *desktopBridge) GuestDesktopDownloads(ctx context.Context, action, id string) ([]core.BrowserDownloadInfo, error) {
	return b.s.claudedesktopSvc.GuestDesktopDownloads(ctx, action, id)
}

type terminalBridge struct{ s *Server }

func (b *terminalBridge) HasLiveTerminals() bool { return b.s.terminalSvc.HasLiveTerminals() }
func (b *terminalBridge) TerminalSnapshots() []map[string]any {
	return b.s.terminalSvc.TerminalSnapshots()
}
func (b *terminalBridge) CanStart() error                 { return b.s.terminalSvc.CanStart() }
func (b *terminalBridge) IsTerminalReady(id string) bool  { return b.s.terminalSvc.IsTerminalReady(id) }
func (b *terminalBridge) GetTerminal(id string) core.TerminalHandle {
	return b.s.terminalSvc.GetTerminal(id)
}
func (b *terminalBridge) TerminalForConversation(connID string) core.TerminalHandle {
	return b.s.terminalSvc.TerminalForConversation(connID)
}
func (b *terminalBridge) ExistingClaudeLogin(accountID string, login bool) (core.TerminalHandle, error) {
	return b.s.terminalSvc.ExistingClaudeLogin(accountID, login)
}
func (b *terminalBridge) CreateTerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	return b.s.terminalSvc.CreateTerminal(input)
}
func (b *terminalBridge) CreateTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	return b.s.terminalSvc.CreateTerminalLocked(input)
}
func (b *terminalBridge) StartSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func(), start func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return b.s.terminalSvc.StartSessionWithPTY(cmd, workspace, kind, selection, finished, start)
}
func (b *terminalBridge) StartWindowsGuestTerminalRequest(cmd *exec.Cmd, open any) (core.TerminalPTY, error) {
	return b.s.terminalSvc.StartWindowsGuestTerminalRequest(cmd, open)
}
func (b *terminalBridge) ReadClaudeGuestSnapshot(ctx context.Context, id string) (core.ClaudeGuestSnapshot, error) {
	return b.s.terminalSvc.ReadClaudeGuestSnapshot(ctx, id)
}
func (b *terminalBridge) ReadClaudeGuestUsage(ctx context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
	return b.s.terminalSvc.ReadClaudeGuestUsage(ctx, id, subject)
}
func (b *terminalBridge) Remove(id string) { b.s.terminalSvc.Remove(id) }
func (b *terminalBridge) CloseAll()        { b.s.terminalSvc.CloseAll() }
func (b *terminalBridge) Close() error     { return b.s.terminalSvc.Close() }

type accountBridge struct{ s *Server }

func (b *accountBridge) ActiveAccounts() []string { return b.s.accountsSvc.ActiveAccounts() }
func (b *accountBridge) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	return b.s.accountsSvc.LoadClaudeAccountsForDeviceCheck()
}
func (b *accountBridge) EvaluateSharedExitWarningForAccounts() string {
	return b.s.accountsSvc.EvaluateSharedExitWarningForAccounts()
}
func (b *accountBridge) SelectClaudeAccount(requestedID string, login bool, workspace string) (core.ClaudeSelection, error) {
	return b.s.accountsSvc.SelectClaudeAccount(requestedID, login, workspace)
}
func (b *accountBridge) SelectTerminalClaudeAccount(command, requested string, login bool, workspace string) (core.ClaudeSelection, error) {
	return b.s.accountsSvc.SelectTerminalClaudeAccount(command, requested, login, workspace)
}
func (b *accountBridge) DefaultManagedShellAccount(workspace string) core.ClaudeSelection {
	return b.s.accountsSvc.DefaultManagedShellAccount(workspace)
}
func (b *accountBridge) DefaultAccountBindingError() error {
	return b.s.accountsSvc.DefaultAccountBindingError()
}
func (b *accountBridge) NoteClaudeSelection(id, workspace string) {
	b.s.accountsSvc.NoteClaudeSelection(id, workspace)
}
func (b *accountBridge) ReadWindowsClaudeAccount(ctx context.Context, mode, id, subject string) (core.ClaudeGuestSnapshot, error) {
	return b.s.accountsSvc.ReadWindowsClaudeAccount(ctx, mode, id, subject)
}
func (b *accountBridge) ConfirmClaudeLogin(ctx context.Context, id string) error {
	return b.s.accountsSvc.ConfirmClaudeLogin(ctx, id)
}
func (b *accountBridge) ClaudeExitBindingErrorByID(id string) error {
	return b.s.accountsSvc.ClaudeExitBindingErrorByID(id)
}
func (b *accountBridge) SwitchClaudeAccount(ctx context.Context, id string, input core.ClaudeSwitchInput, automatic bool) error {
	return b.s.accountsSvc.SwitchClaudeAccount(ctx, id, input, automatic)
}
func (b *accountBridge) CancelClaudeSwitch(ctx context.Context, id, requestID string) error {
	return b.s.accountsSvc.CancelClaudeSwitch(ctx, id, requestID)
}
func (b *accountBridge) MonitorClaudeAccount(terminal core.TerminalHandle, id string) {
	b.s.accountsSvc.MonitorClaudeAccount(terminal, id)
}
func (b *accountBridge) DiscoverableGuestIDs() ([]string, error) {
	return b.s.accountsSvc.DiscoverableGuestIDs()
}
func (b *accountBridge) MatchGuestConfigAccount(configPath string, windows bool) (core.ClaudeSelection, string, bool) {
	return b.s.accountsSvc.MatchGuestConfigAccount(configPath, windows)
}
func (b *accountBridge) AccountLabel(id string) string { return b.s.accountsSvc.AccountLabel(id) }
func (b *accountBridge) DefaultClaudeSubject(ctx context.Context) string {
	return b.s.accountsSvc.DefaultClaudeSubject(ctx)
}
func (b *accountBridge) ValidateClaudeSelection(selection core.ClaudeSelection) error {
	return b.s.accountsSvc.ValidateClaudeSelection(selection)
}
func (b *accountBridge) SwitchPolicy() (string, error) { return b.s.accountsSvc.SwitchPolicy() }

type mobileBridge struct{ s *Server }

func (b *mobileBridge) HasActiveTurns() bool { return b.s.mobileSvc.HasActiveTurns() }
func (b *mobileBridge) HasActiveAccountTurn(accountID string) bool {
	return b.s.mobileSvc.HasActiveAccountTurn(accountID)
}
func (b *mobileBridge) AccountActiveCounts() map[string]int {
	return b.s.mobileSvc.AccountActiveCounts()
}
func (b *mobileBridge) StopAllTurns() { b.s.mobileSvc.StopAllTurns() }
func (b *mobileBridge) PairedPhoneRoom(c *gin.Context) context.Context {
	return b.s.mobileSvc.PairedPhoneRoom(c)
}
func (b *mobileBridge) RestorePhone() error       { return b.s.mobileSvc.RestorePhone() }
func (b *mobileBridge) StopPhone()                { b.s.mobileSvc.StopPhone() }
func (b *mobileBridge) PhoneStatusMessage() string { return b.s.mobileSvc.PhoneStatusMessage() }
func (b *mobileBridge) MobileAuthorized(ctx context.Context) bool {
	return b.s.mobileSvc.MobileAuthorized(ctx)
}
func (b *mobileBridge) AuthorizedMobileSession(c *gin.Context) (core.MobileSession, bool) {
	return b.s.mobileSvc.AuthorizedMobileSession(c)
}
func (b *mobileBridge) AuthorizedMobileSessionRecord(c *gin.Context) (core.MobileSession, bool, bool) {
	return b.s.mobileSvc.AuthorizedMobileSessionRecord(c)
}
func (b *mobileBridge) ConversationLocker() sync.Locker {
	return b.s.mobileSvc.ConversationLocker()
}
func (b *mobileBridge) MobileRecord(id string) (*core.MobileRecord, error) {
	return b.s.mobileSvc.MobileRecord(id)
}
func (b *mobileBridge) SaveMobileRecordTerminalID(id, terminalID string) error {
	return b.s.mobileSvc.SaveMobileRecordTerminalID(id, terminalID)
}
func (b *mobileBridge) SaveMobileRecordSwitch(record *core.MobileRecord) error {
	return b.s.mobileSvc.SaveMobileRecordSwitch(record)
}
func (b *mobileBridge) SetMobileSwitchPolicy(id, policy string) error {
	return b.s.mobileSvc.SetMobileSwitchPolicy(id, policy)
}
func (b *mobileBridge) RunCLIChannel(ctx context.Context, mode string, input any, output any) error {
	return b.s.mobileSvc.RunCLIChannel(ctx, mode, input, output)
}
func (b *mobileBridge) WindowsConversationInput(record *core.MobileRecord, input map[string]any) error {
	return b.s.mobileSvc.WindowsConversationInput(record, input)
}
func (b *mobileBridge) WindowsCLIRequest(ctx context.Context, req map[string]any, output any) error {
	return b.s.mobileSvc.WindowsCLIRequest(ctx, req, output)
}
func (b *mobileBridge) MacOSLegacyWorkspace(record *core.MobileRecord) string {
	return b.s.mobileSvc.MacOSLegacyWorkspace(record)
}
func (b *mobileBridge) CreateWindowsCLITerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	return b.s.mobileSvc.CreateWindowsCLITerminal(input)
}
func (b *mobileBridge) CheckFoldersIdle(ctx context.Context, projects, folders []string, ready bool) error {
	return b.s.mobileSvc.CheckFoldersIdle(ctx, projects, folders, ready)
}
func (b *mobileBridge) PrepareCLIConnection(terminal core.TerminalHandle, id string) {
	b.s.mobileSvc.PrepareCLIConnection(terminal, id)
}
func (b *mobileBridge) TerminalConversationView(ctx context.Context, id string) (core.MobileSession, error) {
	return b.s.mobileSvc.TerminalConversationView(ctx, id)
}
func (b *mobileBridge) TerminalConversationAction(ctx context.Context, id string, input map[string]any) (core.MobileSession, error) {
	return b.s.mobileSvc.TerminalConversationAction(ctx, id, input)
}
func (b *mobileBridge) PrepareTerminalConversation(workspace string, selection core.ClaudeSelection, existing string) (string, *core.MobileRecord, error) {
	return b.s.mobileSvc.PrepareTerminalConversation(workspace, selection, existing)
}
func (b *mobileBridge) StopTerminalConversation(ctx context.Context, view core.MobileSession, turnID string) (core.MobileSession, error) {
	return b.s.mobileSvc.StopTerminalConversation(ctx, view, turnID)
}
func (b *mobileBridge) SetSessionArchived(id string, archived bool, requestContext context.Context) error {
	return b.s.mobileSvc.SetSessionArchived(id, archived, requestContext)
}
func (b *mobileBridge) TerminalSummaries() []map[string]any {
	return b.s.mobileSvc.TerminalSummaries()
}

var (
	_ core.AuthProvider         = (*serverAuth)(nil)
	_ core.SafetyController     = (*safetyBridge)(nil)
	_ core.ProxyGateController  = (*proxyBridge)(nil)
	_ core.TailnetController    = (*tailnetBridge)(nil)
	_ core.GuestAPIExecutor     = (*browserBridge)(nil)
	_ core.BrowserController    = (*browserBridge)(nil)
	_ core.DisplayViewController = (*displayBridge)(nil)
	_ core.FilesBridge          = (*filesBridge)(nil)
	_ core.ClipboardBridge      = (*clipboardBridge)(nil)
	_ core.ProjectResolver      = (*projectBridge)(nil)
	_ core.NativeGuestBridge    = (*claudedesktopNativeBridge)(nil)
	_ core.DesktopController    = (*desktopBridge)(nil)
	_ core.TerminalInspector    = (*terminalBridge)(nil)
	_ core.AccountManager       = (*accountBridge)(nil)
	_ core.MobileCoordinator    = (*mobileBridge)(nil)
)
