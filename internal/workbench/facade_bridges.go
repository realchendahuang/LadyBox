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

func (a *serverAuth) CookieName() string    { return core.SessionCookieName(a.origin) }
func (a *serverAuth) SessionToken() string  { return a.session }
func (a *serverAuth) LauncherToken() string { return a.token }

func (a *serverAuth) HasTrustedView(c *gin.Context) bool {
	return core.HasTrustedView(c.Request, a.origin, a.token)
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

func (b *safetyBridge) RunSafetyCheck() error            { return b.s.safetySvc.RunSafetyCheck() }
func (b *safetyBridge) MonitorSafety()                   { b.s.safetySvc.MonitorSafety() }
func (b *safetyBridge) CancelMonitor()                   { b.s.safetySvc.CancelMonitor() }
func (b *safetyBridge) MonitorNetworkTick()              { b.s.safetySvc.MonitorNetworkTick() }
func (b *safetyBridge) CheckNetworkIfWanted() error      { return b.s.safetySvc.CheckNetworkIfWanted() }
func (b *safetyBridge) CurrentExitIP() string            { return b.s.safetySvc.CurrentExitIP() }
func (b *safetyBridge) LocationSnapshot() *core.Location { return b.s.safetySvc.LocationSnapshot() }
func (b *safetyBridge) NetworkPaused() bool              { return b.s.safetySvc.NetworkPaused() }
func (b *safetyBridge) ProxyNetworkLost() bool           { return b.s.safetySvc.ProxyNetworkLost() }
func (b *safetyBridge) PauseVersion() uint64             { return b.s.safetySvc.PauseVersion() }
func (b *safetyBridge) CurrentNetworkError() string      { return b.s.safetySvc.CurrentNetworkError() }
func (b *safetyBridge) ClearExitObservations()           { b.s.safetySvc.ClearExitObservations() }
func (b *safetyBridge) SetMonitorError(err string)       { b.s.safetySvc.SetMonitorError(err) }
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
func (b *safetyBridge) PublishGate(state cage.GateStatus)     { b.s.safetySvc.PublishGate(state) }
func (b *safetyBridge) RecoverNetwork()                       { b.s.safetySvc.RecoverNetwork() }
func (b *safetyBridge) SaveNetworkIntent(paused bool) error {
	return b.s.safetySvc.SaveNetworkIntent(paused)
}
func (b *safetyBridge) ResumeNetworkIntentAt(generation uint64) error {
	return b.s.safetySvc.ResumeNetworkIntentAt(generation)
}
func (b *safetyBridge) RestoreNetworkIntent() error { return b.s.safetySvc.RestoreNetworkIntent() }
func (b *safetyBridge) SafetySnapshot() core.SafetySnapshot {
	return b.s.safetySvc.SafetySnapshot()
}
func (b *safetyBridge) ClearHardRevoke() {
	if b.s.safetySvc != nil {
		b.s.safetySvc.ClearHardRevoke()
	}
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
func (b *browserBridge) BrowserAction(ctx context.Context, action string, body any) ([]byte, error) {
	return b.s.browserSvc.BrowserAction(ctx, action, body)
}
func (b *browserBridge) SetBrowserHome(ctx context.Context, home string) error {
	return b.s.browserSvc.SetBrowserHome(ctx, home)
}
func (b *browserBridge) Close() { b.s.browserSvc.Close() }
func (b *browserBridge) BrowserStateForHost(body []byte) ([]byte, error) {
	return b.s.browserSvc.BrowserStateForHost(body)
}
func (b *browserBridge) IsHostBrowserMode() bool {
	return b.s.browserSvc != nil && b.s.browserSvc.IsHostBrowserMode()
}
func (b *browserBridge) BrowserMode() string {
	if b.s.browserSvc == nil {
		return "vnc"
	}
	return b.s.browserSvc.BrowserMode()
}
func (b *browserBridge) SetHostBrowser(rawURL, token, mode string) error {
	return b.s.browserSvc.SetHostBrowser(rawURL, token, mode)
}
func (b *browserBridge) PushRuntimePolicy(ctx context.Context) error {
	if b.s.browserSvc == nil {
		return nil
	}
	return b.s.browserSvc.PushRuntimePolicy(ctx)
}
func (b *browserBridge) SwitchHostAccount(ctx context.Context, accountID string) error {
	if b.s.browserSvc == nil {
		return nil
	}
	return b.s.browserSvc.SwitchHostAccount(ctx, accountID)
}
func (b *browserBridge) CleanupHostAccount(ctx context.Context, accountID string) error {
	if b.s.browserSvc == nil {
		return nil
	}
	return b.s.browserSvc.CleanupHostAccount(ctx, accountID)
}
func (b *browserBridge) SyncGuestOpenReverseBridge(ctx context.Context) error {
	if b.s.browserSvc == nil {
		return nil
	}
	return b.s.browserSvc.SyncGuestOpenReverseBridge(ctx)
}
func (b *browserBridge) ClearGuestOpenReverseBridge(ctx context.Context) {
	if b.s.browserSvc == nil {
		return
	}
	b.s.browserSvc.ClearGuestOpenReverseBridge(ctx)
}
func (b *browserBridge) CloseActiveProxyConnections() {
	if b.s.browserSvc == nil {
		return
	}
	b.s.browserSvc.CloseActiveProxyConnections()
}
func (b *browserBridge) RevokeAccountProxyEgress(accountID, reason string) {
	if b.s.browserSvc == nil {
		return
	}
	b.s.browserSvc.RevokeAccountProxyEgress(accountID, reason)
}
func (b *browserBridge) ClearAccountProxyEgressRevoke(accountID string) {
	if b.s.browserSvc == nil {
		return
	}
	b.s.browserSvc.ClearAccountProxyEgressRevoke(accountID)
}

type displayBridge struct{ s *Server }

func (b *displayBridge) target() any {
	if b == nil || b.s == nil || b.s.displaySvc == nil {
		return nil
	}
	return b.s.displaySvc
}

func (b *displayBridge) AcquireBrowserView() (func(), error) {
	return b.s.displaySvc.AcquireBrowserView()
}
func (b *displayBridge) ResetBrowserViews()      { b.s.displaySvc.ResetBrowserViews() }
func (b *displayBridge) BackgroundBrowserViews() { b.s.displaySvc.BackgroundBrowserViews() }
func (b *displayBridge) StreamVNC(c *gin.Context, reader io.Reader, writer io.Writer, closeTransport func()) {
	b.s.displaySvc.StreamVNC(c, reader, writer, closeTransport)
}
func (b *displayBridge) HasActiveBrowserViews() bool {
	return core.InspectActiveBrowserViews(b.target())
}
func (b *displayBridge) ActiveBrowserViewCount() int {
	return core.CountActiveBrowserViews(b.target())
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
func (b *filesBridge) ServeSavedDownloads(c *gin.Context) {
	b.s.filesSvc.ServeSavedDownloads(c)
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
func (b *projectBridge) ProjectShareCount() int { return b.s.projectsSvc.ProjectShareCount() }
func (b *projectBridge) ProjectMountModes() map[string]string {
	return b.s.projectsSvc.ProjectMountModes()
}
func (b *projectBridge) CLIWorkspace(raw string) string { return b.s.projectsSvc.CLIWorkspace(raw) }
func (b *projectBridge) ConnectProject(workspace string, add bool) (string, error) {
	return b.s.projectsSvc.ConnectProject(workspace, add)
}
func (b *projectBridge) EnsureProjectShare(path string) error {
	return b.s.projectsSvc.EnsureProjectShare(path)
}
func (b *projectBridge) RestoreProjectShares() { b.s.projectsSvc.RestoreProjectShares() }
func (b *projectBridge) CloseProjectShares()   { b.s.projectsSvc.CloseProjectShares() }
func (b *projectBridge) RequireCurrentLinuxTransferMount() error {
	return b.s.projectsSvc.RequireCurrentLinuxTransferMount()
}

type terminalBridge struct{ s *Server }

func (b *terminalBridge) HasLiveTerminals() bool { return b.s.terminalSvc.HasLiveTerminals() }
func (b *terminalBridge) TerminalSnapshots() []map[string]any {
	return b.s.terminalSvc.TerminalSnapshots()
}
func (b *terminalBridge) CanStart() error                { return b.s.terminalSvc.CanStart() }
func (b *terminalBridge) IsTerminalReady(id string) bool { return b.s.terminalSvc.IsTerminalReady(id) }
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
func (b *terminalBridge) ReadClaudeGuestSnapshot(ctx context.Context, id string) (core.ClaudeGuestSnapshot, error) {
	return b.s.terminalSvc.ReadClaudeGuestSnapshot(ctx, id)
}
func (b *terminalBridge) ReadClaudeGuestUsage(ctx context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
	return b.s.terminalSvc.ReadClaudeGuestUsage(ctx, id, subject)
}
func (b *terminalBridge) RestorePersistedTerminals(ctx context.Context) {
	b.s.terminalSvc.RestorePersistedTerminals(ctx)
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
func (b *accountBridge) ConfirmClaudeLogin(ctx context.Context, id string) error {
	return b.s.accountsSvc.ConfirmClaudeLogin(ctx, id)
}
func (b *accountBridge) ClaudeExitBindingErrorByID(id string) error {
	return b.s.accountsSvc.ClaudeExitBindingErrorByID(id)
}
func (b *accountBridge) ResolveActiveGuestAccount(id string) (string, error) {
	return b.s.accountsSvc.ResolveActiveGuestAccount(id)
}
func (b *accountBridge) DiscoverableGuestIDs() ([]string, error) {
	return b.s.accountsSvc.DiscoverableGuestIDs()
}
func (b *accountBridge) MatchGuestConfigAccount(configPath string) (core.ClaudeSelection, string, bool) {
	return b.s.accountsSvc.MatchGuestConfigAccount(configPath)
}
func (b *accountBridge) AccountLabel(id string) string { return b.s.accountsSvc.AccountLabel(id) }
func (b *accountBridge) DefaultClaudeSubject(ctx context.Context) string {
	return b.s.accountsSvc.DefaultClaudeSubject(ctx)
}
func (b *accountBridge) ValidateClaudeSelection(selection core.ClaudeSelection) error {
	return b.s.accountsSvc.ValidateClaudeSelection(selection)
}
func (b *accountBridge) ExitLedgerAlerts() []core.ExitLedgerAlert {
	if b.s.accountsSvc == nil {
		return nil
	}
	return b.s.accountsSvc.ExitLedgerAlerts()
}
func (b *accountBridge) RecordAccountLiveExit(accountID, ip, country, asn string, isHosting bool) (bool, bool, string) {
	if b.s.accountsSvc == nil {
		return false, false, ""
	}
	return b.s.accountsSvc.RecordAccountLiveExit(accountID, ip, country, asn, isHosting)
}
func (b *accountBridge) IsBannedExitIP(ip string) bool {
	if b.s.accountsSvc == nil {
		return false
	}
	return b.s.accountsSvc.IsBannedExitIP(ip)
}

type mobileBridge struct{ s *Server }

func (b *mobileBridge) HasActiveTurns() bool { return b.s.mobileSvc.HasActiveTurns() }
func (b *mobileBridge) HasActiveAccountTurn(accountID string) bool {
	return b.s.mobileSvc.HasActiveAccountTurn(accountID)
}
func (b *mobileBridge) AccountActiveCounts() map[string]int {
	return b.s.mobileSvc.AccountActiveCounts()
}
func (b *mobileBridge) StopAllTurns() { b.s.mobileSvc.StopAllTurns() }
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
func (b *mobileBridge) RunCLIChannel(ctx context.Context, mode string, input any, output any) error {
	return b.s.mobileSvc.RunCLIChannel(ctx, mode, input, output)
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
	_ core.AuthProvider          = (*serverAuth)(nil)
	_ core.SafetyController      = (*safetyBridge)(nil)
	_ core.ProxyGateController   = (*proxyBridge)(nil)
	_ core.GuestAPIExecutor      = (*browserBridge)(nil)
	_ core.BrowserController     = (*browserBridge)(nil)
	_ core.HostBrowserProvider   = (*browserBridge)(nil)
	_ core.DisplayViewController = (*displayBridge)(nil)
	_ core.BrowserViewInspector  = (*displayBridge)(nil)
	_ core.BrowserViewCounter    = (*displayBridge)(nil)
	_ core.FilesBridge           = (*filesBridge)(nil)
	_ core.ProjectResolver       = (*projectBridge)(nil)
	_ core.TerminalInspector     = (*terminalBridge)(nil)
	_ core.AccountManager        = (*accountBridge)(nil)
	_ core.MobileCoordinator     = (*mobileBridge)(nil)
)
