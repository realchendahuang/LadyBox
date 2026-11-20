package terminal

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os/exec"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.TerminalInspector = (*Service)(nil)

// Deps supplies external dependencies required by the terminal domain service.
type Deps struct {
	Runtime  core.RuntimeContext
	Prefs    core.PreferencesProvider
	Jobs     core.JobLauncher
	Guest    core.GuestExecutor
	GuestAPI core.GuestAPIExecutor
	Projects core.ProjectResolver
	Accounts core.AccountManager
	Mobile   core.MobileCoordinator
	Profile  string
	Origin   string
	Logger   *slog.Logger
}

// Service owns workbench PTY/ConPTY terminal creation, lifecycle, WebSocket streaming,
// login link handling, and guest Claude account snapshot/usage probing.
type Service struct {
	deps        Deps
	logger      *slog.Logger
	mu          sync.Mutex
	sessions    map[string]*TerminalSession
	sequence    int
	closed      bool
	workers     errgroup.Group
	loginLinkEG errgroup.Group
}

// New constructs a terminal domain Service with the given dependencies.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "terminal")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// RegisterRoutes mounts all /api/terminals HTTP and WebSocket routes onto registry.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	terminals := r.Group("/api/terminals")
	terminals.GET("", openapi.Operation{
		OperationID: "listTerminals",
		Summary:     "List active and exited workbench terminal sessions",
		Tags:        []string{"terminal"},
		Response:    []TerminalSummaryResponse{},
	}, s.listTerminals)
	terminals.POST("", openapi.Operation{
		OperationID: "createTerminal",
		Summary:     "Start a new shell, Claude, or Claude OAuth login terminal session",
		Tags:        []string{"terminal"},
		Request:     core.TerminalRequest{},
		Response:    TerminalSummaryResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.newTerminal)
	terminals.DELETE("/:id", openapi.Operation{
		OperationID: "closeTerminal",
		Summary:     "Close a standalone terminal session or archive a CLI-linked session",
		Tags:        []string{"terminal"},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.closeTerminal)
	terminals.POST("/:id/login-link", openapi.Operation{
		OperationID: "openTerminalLoginLink",
		Summary:     "Open a validated Claude OAuth authorization URL in the isolated login browser",
		Tags:        []string{"terminal"},
		Request:     LoginLinkRequest{},
		Response:    LoginLinkResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound, http.StatusBadGateway},
	}, s.terminalLoginLink)
	terminals.GET("/:id/stream", openapi.Operation{
		OperationID: "streamTerminal",
		Summary:     "Attach a WebSocket viewer for binary PTY output, history replay, resize, and input",
		Tags:        []string{"terminal"},
		WebSocket:   true,
		Errors:      []int{http.StatusNotFound},
	}, s.terminalStream)
}

func (s *Service) profile() string {
	if s.deps.Profile != "" {
		return s.deps.Profile
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) origin() string {
	if s.deps.Origin != "" {
		return s.deps.Origin
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Origin()
	}
	return ""
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext() != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return context.Background()
}

func (s *Service) ready() bool {
	return s.deps.Runtime == nil || s.deps.Runtime.IsReady()
}

func (s *Service) closing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) busy() bool {
	return s.deps.Jobs != nil && s.deps.Jobs.Busy()
}

func (s *Service) vmRunning() bool {
	return s.deps.Runtime == nil || s.deps.Runtime.IsVMRunning()
}

func (s *Service) guestUpdateRequired() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
}

func (s *Service) windowsProfile() *guestos.WindowsProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.WindowsProfile()
	}
	return nil
}

func (s *Service) macosProfile() *guestos.MacOSProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.MacOSProfile()
	}
	return nil
}

func (s *Service) workspace() string {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.Workspace()
	}
	return ""
}

func (s *Service) claudeTerminalCommand() string {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.ClaudeTerminalCommand()
	}
	return "claude"
}

func (s *Service) cliWorkspace(ws string) string {
	if s.deps.Projects != nil {
		return s.deps.Projects.CLIWorkspace(ws)
	}
	return core.GuestPath(ws)
}

func (s *Service) startSession(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func()) (*TerminalSession, error) {
	return s.startSessionWithPTY(cmd, workspace, kind, selection, finished, func() (core.TerminalPTY, error) {
		return startTerminal(cmd, 100, 30)
	})
}

// StartSessionWithPTY starts a session wrapping an existing PTY factory callback under admission control.
func (s *Service) StartSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func(), start func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return s.startSessionWithPTY(cmd, workspace, kind, selection, finished, start)
}

func (s *Service) startSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func(), start func() (core.TerminalPTY, error)) (*TerminalSession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.admissionErrorLocked(); err != nil {
		return nil, err
	}
	file, err := start()
	if err != nil {
		return nil, core.ErrTerminalStart
	}
	s.sequence++
	title := fmt.Sprintf("终端 %d", s.sequence)
	if kind == "claude" {
		title = fmt.Sprintf("Claude %d", s.sequence)
	} else if kind == "claude-login" {
		title = "Claude 账号登录"
	}
	session := newTerminalSession(file)
	session.id, session.title, session.workspace, session.cmd = core.RandomToken()[:16], title, workspace, cmd
	session.kind, session.claudeAccountID = kind, selection.ID
	if kind == "claude-login" {
		session.loginGuestID = selection.GuestID
	}
	if selection.GuestID == "default" {
		session.claudeAccountSource = "default"
	} else if selection.ID != "" {
		session.claudeAccountSource = "managed"
	}
	if s.sessions == nil {
		s.sessions = make(map[string]*TerminalSession)
	}
	s.sessions[session.id] = session
	s.workers.Go(func() error {
		session.run()
		if finished != nil {
			finished()
		}
		return nil
	})
	return session, nil
}

// StartWindowsGuestTerminalRequest launches a Windows guest ConPTY relay command with the provided open request.
func (s *Service) StartWindowsGuestTerminalRequest(cmd *exec.Cmd, open any) (core.TerminalPTY, error) {
	return startWindowsGuestTerminalRequest(cmd, open)
}

func (s *Service) admissionErrorLocked() error {
	if s.closed {
		return core.ErrTerminalsClosed
	}
	if len(s.sessions) >= 12 {
		return core.ErrTerminalLimit
	}
	return nil
}

// CanStart checks whether a new terminal session may currently be admitted.
func (s *Service) CanStart() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.admissionErrorLocked()
}

// TerminalSnapshots returns metadata maps for all known terminal sessions.
func (s *Service) TerminalSnapshots() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]map[string]any, 0, len(s.sessions))
	for _, session := range s.sessions {
		out = append(out, session.Summary())
	}
	return out
}

// HasLiveTerminals reports whether any session is currently running or finishing.
func (s *Service) HasLiveTerminals() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		session.mu.Lock()
		closed := session.closed
		session.mu.Unlock()
		if !closed {
			return true
		}
		if session.done != nil {
			select {
			case <-session.done:
			default:
				return true
			}
		}
	}
	return false
}

func (s *Service) getSession(id string) *TerminalSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessions[id]
}

// GetTerminal looks up a terminal session handle by ID, returning nil if absent.
func (s *Service) GetTerminal(id string) core.TerminalHandle {
	t := s.getSession(id)
	if t == nil {
		return nil
	}
	return t
}

// IsTerminalReady reports whether terminal id exists and is still open.
func (s *Service) IsTerminalReady(id string) bool {
	t := s.getSession(id)
	if t == nil {
		return false
	}
	t.mu.Lock()
	ready := !t.closed
	t.mu.Unlock()
	return ready
}

// SessionHistories returns a copy of buffered terminal outputs for diagnostic logging in tests.
func (s *Service) SessionHistories() []string {
	s.mu.Lock()
	sessions := make([]*TerminalSession, 0, len(s.sessions))
	for _, sess := range s.sessions {
		sessions = append(sessions, sess)
	}
	s.mu.Unlock()
	out := make([]string, 0, len(sessions))
	for _, sess := range sessions {
		sess.mu.Lock()
		out = append(out, string(sess.history))
		sess.mu.Unlock()
	}
	return out
}

// TerminalForConversation finds a currently open terminal bound to connectionID.
func (s *Service) TerminalForConversation(connection string) core.TerminalHandle {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		session.mu.Lock()
		matches := session.connectionID == connection && !session.closed
		session.mu.Unlock()
		if matches {
			return session
		}
	}
	return nil
}

// ExistingClaudeLogin reattaches an existing login PTY or blocks conflicting Claude/login runs on account id.
func (s *Service) ExistingClaudeLogin(id string, login bool) (core.TerminalHandle, error) {
	t, err := s.existingClaudeLogin(id, login)
	if t == nil {
		return nil, err
	}
	return t, err
}

func (s *Service) existingClaudeLogin(id string, login bool) (*TerminalSession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		if session.claudeAccountID != id {
			continue
		}
		select {
		case <-session.done:
			continue
		default:
		}
		if session.kind == "claude-login" && login {
			return session, nil
		}
		if login || session.kind == "claude-login" {
			return nil, errors.New("请先结束此账号的登录或运行中的终端，再更改登录身份")
		}
	}
	return nil, nil
}

// Remove stops and deletes terminal session id from the manager.
func (s *Service) Remove(id string) {
	s.mu.Lock()
	session := s.sessions[id]
	s.mu.Unlock()
	if session != nil {
		// Keep its Claude account reserved until the old PTY has exited.
		session.close()
		s.mu.Lock()
		delete(s.sessions, id)
		s.mu.Unlock()
	}
}

// CloseAll terminates all running PTYs while preserving ended session history entries.
func (s *Service) CloseAll() {
	s.mu.Lock()
	sessions := make([]*TerminalSession, 0, len(s.sessions))
	for _, session := range s.sessions {
		sessions = append(sessions, session)
	}
	s.mu.Unlock()
	for _, session := range sessions {
		session.close()
	}
}

// Close permanently shuts down terminal admission, kills active PTYs, and waits for background workers.
func (s *Service) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.CloseAll()
	// The final login-status observation also belongs to the session worker.
	_ = s.workers.Wait()
	_ = s.loginLinkEG.Wait()
	return nil
}

// CreateTerminal acquires the runtime operation lock and launches a new terminal session.
func (s *Service) CreateTerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		return nil, core.ErrTerminalBusy
	}
	defer s.deps.Runtime.OpUnlock()
	return s.CreateTerminalLocked(input)
}

// CreateTerminalLocked launches a new terminal session while the caller holds the operation lock.
func (s *Service) CreateTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	t, err := s.createTerminalLocked(input)
	if t == nil {
		return nil, err
	}
	return t, err
}

func (s *Service) createTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	if wg := s.windowsProfile(); wg != nil {
		if wg.Remote() {
			return s.createRemoteWindowsTerminal(input)
		}
		if s.deps.Mobile == nil {
			return nil, errors.New("Windows CLI 服务不可用")
		}
		return s.deps.Mobile.CreateWindowsCLITerminal(input)
	}
	var sharedRecord *core.MobileRecord
	if input.SharedID != "" {
		if s.deps.Mobile == nil {
			return nil, errors.New("移动会话管理不可用")
		}
		record, err := s.deps.Mobile.MobileRecord(input.SharedID)
		if err != nil {
			return nil, err
		}
		sharedRecord = record
		if record.Switch != nil && record.Switch.Phase == "preparing" {
			return nil, errors.New("账号交接尚未完成，请先重试或取消交接")
		}
		if record.Archived || record.Deleted {
			return nil, errors.New("此会话已归档或删除，请先从已归档会话恢复")
		}
		// The guest can be unreadable or not yet started while its host PTY
		// already owns this conversation. A stale snapshot cannot start a copy.
		if existing := s.GetTerminal(record.TerminalID); existing != nil && existing.OwnsConversation() {
			return existing, nil
		}
		if existing := s.GetTerminal(record.TerminalID); existing != nil && existing.Summary()["closed"] == true {
			s.Remove(record.TerminalID)
		}
	}
	closing := s.closing()
	componentUpdate := s.guestUpdateRequired()
	command := s.claudeTerminalCommand()
	if closing {
		return nil, core.ErrTerminalsClosed
	}
	if sharedRecord != nil && (!core.SharedCLILauncher(command) || (sharedRecord.Launcher != "" && sharedRecord.Launcher != command)) {
		return nil, errors.New("主机启动命令与原会话不一致，请恢复原配置后重试")
	}
	if mg := s.macosProfile(); mg != nil {
		if input.Kind == "claude" && !core.SharedCLILauncher(command) {
			return nil, errors.New("macOS 客机支持 claude 或 ccs 配置名启动命令")
		}
		if !s.ready() {
			return nil, core.ErrTerminalNotReady
		}
	}
	if !s.vmRunning() || s.busy() {
		return nil, core.ErrTerminalNotReady
	}
	// Reject a full manager before opening project shares. Start checks again
	// atomically with process publication because shutdown can race this work.
	if input.Kind != "claude-login" {
		if err := s.CanStart(); err != nil {
			return nil, err
		}
	}
	if input.Kind != "" && input.Kind != "shell" && input.Kind != "claude" && input.Kind != "claude-login" {
		return nil, errors.New("终端类型无效")
	}
	managed := input.Kind == "claude" || input.Kind == "claude-login"
	if !managed && input.ClaudeAccountID != "" {
		return nil, errors.New("普通终端不能指定 Claude 账号")
	}
	// Login works even when the last project is disconnected or has moved.
	// It always runs from the guest home, without loading project settings.
	workspace := s.workspace()
	var err error
	if input.Kind != "claude-login" && s.deps.Projects != nil {
		if s.deps.Mobile != nil && s.deps.Mobile.MacOSLegacyWorkspace(sharedRecord) != "" {
			workspace, err = s.deps.Projects.ProjectWorkspace(sharedRecord.Workspace)
		} else {
			workspace, err = s.deps.Projects.ConnectProject(input.Workspace, false)
		}
		if err != nil {
			return nil, err
		}
	} else if input.Workspace != "" {
		workspace = input.Workspace
	}
	launchCommand := command
	if input.Kind == "claude" && !core.SharedCLILauncher(command) && s.deps.Projects != nil {
		directories, err := s.deps.Projects.ProjectAdditionalDirectories(workspace)
		if err != nil {
			return nil, err
		}
		for _, directory := range directories {
			launchCommand += " --add-dir " + shellescape.Quote(directory)
		}
	}
	script := terminalScript(s.cliWorkspace(workspace), input.Kind, launchCommand)
	if !managed && s.macosProfile() == nil && s.windowsProfile() == nil && s.deps.Accounts != nil {
		if shellSel := s.deps.Accounts.DefaultManagedShellAccount(workspace); shellSel.GuestID != "" && shellSel.GuestID != "default" {
			script = managedShellTerminalScript(s.cliWorkspace(workspace), shellSel.GuestID, shellSel.Subject)
		}
	}
	if mg := s.macosProfile(); mg != nil {
		script = `cd -- "$HOME" && exec env TERM=xterm-256color COLORTERM=truecolor /bin/zsh -l`
		if input.Kind != "claude-login" {
			p := workspace
			if s.deps.Projects != nil {
				p = s.deps.Projects.MacOSProjectPath(mg.User, workspace)
			}
			script = "exec /usr/local/libexec/ws-macos-terminal " + shellescape.Quote(p)
		}
	}
	var selection core.ClaudeSelection
	var finished func()
	if managed && s.deps.Accounts != nil {
		login := input.Kind == "claude-login"
		if sharedRecord != nil && sharedRecord.Terminal {
			selection = sharedRecord.Account
			if selection.ID != "" {
				if bindErr := s.deps.Accounts.ClaudeExitBindingErrorByID(selection.ID); bindErr != nil {
					return nil, bindErr
				}
			} else if selection.GuestID == "default" {
				if bindErr := s.deps.Accounts.DefaultAccountBindingError(); bindErr != nil {
					return nil, bindErr
				}
			}
		} else {
			selection, err = s.selectTerminalClaudeAccount(command, input.ClaudeAccountID, login, workspace)
		}
		if err != nil {
			return nil, err
		}
		if selection.ID != "" {
			if componentUpdate {
				return nil, core.ErrGuestUpdateRequired
			}
			if !core.ValidClaudeID(selection.ID) || !core.ValidClaudeGuestID(selection.GuestID) || (login && selection.GuestID == "default") {
				return nil, errors.New("Claude 账号 ID 无效")
			}
			if login && s.deps.Mobile != nil && s.deps.Mobile.HasActiveAccountTurn(selection.ID) {
				return nil, errors.New("请先结束该账号正在执行的移动 CLI 轮次，再重新登录")
			}
			if existing, conflict := s.ExistingClaudeLogin(selection.ID, login); existing != nil || conflict != nil {
				return existing, conflict
			}
			if !login && selection.Subject == "" {
				return nil, errors.New("Claude 账号状态已变化，请重试")
			}
			script = managedClaudeTerminalScript(s.cliWorkspace(workspace), launchCommand, selection.GuestID, selection.Subject, login)
			if login {
				if s.macosProfile() != nil && s.deps.GuestAPI != nil {
					ctx, cancel := context.WithTimeout(s.lifetimeContext(), 20*time.Second)
					_, browserErr := s.deps.GuestAPI.GuestAPIWithToken(ctx, "", http.MethodGet, "/health", nil)
					cancel()
					if browserErr != nil {
						return nil, errors.New("客机登录浏览器尚未就绪，请恢复浏览器连接后重试")
					}
				}
				accounts := s.deps.Accounts
				lifetime := s.lifetimeContext()
				selID := selection.ID
				finished = func() {
					ctx, cancel := context.WithTimeout(lifetime, 12*time.Second)
					defer cancel()
					_ = accounts.ConfirmClaudeLogin(ctx, selID)
				}
			}
		}
	}
	var conversation *core.MobileRecord
	if input.Kind == "claude" && core.SharedCLILauncher(command) && s.deps.Mobile != nil {
		script, conversation, err = s.deps.Mobile.PrepareTerminalConversation(workspace, selection, input.SharedID)
		if err != nil {
			return nil, err
		}
	}
	cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-tt", s.deps.Guest.SSHTarget(), "--", script)
	if input.RequestContext != nil && s.deps.Mobile != nil && !s.deps.Mobile.MobileAuthorized(input.RequestContext) {
		return nil, core.ErrMobileLocked
	}
	session, err := s.startSession(cmd, workspace, input.Kind, selection, finished)
	if err == nil && conversation != nil {
		session.SetConversation(conversation.ID, conversation.Connection)
		if saveErr := s.deps.Mobile.SaveMobileRecordTerminalID(conversation.ID, session.id); saveErr != nil {
			s.Remove(session.id)
			return nil, saveErr
		}
		s.deps.Mobile.PrepareCLIConnection(session, conversation.ID)
		if s.deps.Accounts != nil {
			s.deps.Accounts.MonitorClaudeAccount(session, conversation.ID)
		}
	}
	if err == nil && input.Kind == "claude" && selection.ID != "" && s.deps.Accounts != nil {
		s.deps.Accounts.NoteClaudeSelection(selection.ID, workspace)
	}
	return session, err
}

func (s *Service) selectTerminalClaudeAccount(command, requested string, login bool, workspace string) (core.ClaudeSelection, error) {
	parts, valid := core.MobileLaunchArgs(command, core.ClaudeSelection{})
	if !login && valid == nil && len(parts) == 2 && parts[0] == "ccs" {
		if requested != "" && requested != "auto" {
			return core.ClaudeSelection{}, errors.New("CCS 使用自己的配置，不能指定 Cage 账号")
		}
		return core.ClaudeSelection{}, nil
	}
	if s.deps.Accounts == nil {
		return core.ClaudeSelection{}, nil
	}
	return s.deps.Accounts.SelectTerminalClaudeAccount(command, requested, login, workspace)
}

// ReadClaudeGuestSnapshot queries guest Claude account login/plan metadata for account id.
func (s *Service) ReadClaudeGuestSnapshot(ctx context.Context, id string) (core.ClaudeGuestSnapshot, error) {
	if s.windowsProfile() != nil && s.deps.Accounts != nil {
		return s.deps.Accounts.ReadWindowsClaudeAccount(ctx, "snapshot", id, "")
	}
	return s.readClaudeGuestReport(ctx, id, claudeSnapshotCommand(id))
}

// ReadClaudeGuestUsage queries guest Claude account quota windows for id and verified subject hash.
func (s *Service) ReadClaudeGuestUsage(ctx context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
	if _, err := hex.DecodeString(subject); err != nil || len(subject) != 64 {
		return core.ClaudeGuestSnapshot{}, errors.New("Claude 账号身份无效")
	}
	if s.windowsProfile() != nil && s.deps.Accounts != nil {
		return s.deps.Accounts.ReadWindowsClaudeAccount(ctx, "usage", id, subject)
	}
	return s.readClaudeGuestReport(ctx, id, claudeGuestReportCommand(id, subject))
}

func (s *Service) readClaudeGuestReport(ctx context.Context, id, command string) (core.ClaudeGuestSnapshot, error) {
	var snapshot core.ClaudeGuestSnapshot
	if !core.ValidClaudeGuestID(id) {
		return snapshot, errors.New("Claude 账号 ID 无效")
	}
	if s.deps.Guest == nil {
		return snapshot, errors.New("无法读取账号状态，请确认环境已启动并同步环境组件")
	}
	data, err := s.deps.Guest.Guest(ctx, command)
	if err != nil || json.Unmarshal(data, &snapshot) != nil {
		return snapshot, errors.New("无法读取账号状态，请确认环境已启动并同步环境组件")
	}
	return snapshot, nil
}

func claudeSnapshotCommand(id string) string {
	return claudeGuestReportCommand(id, "")
}

func claudeGuestReportCommand(id, subject string) string {
	command := "exec /usr/local/bin/ws-cli-account snapshot " + id
	if subject != "" {
		command = "exec /usr/local/bin/ws-cli-account usage " + id + " " + shellescape.Quote(subject)
	}
	if id == "default" {
		// Use the same login shell a regular terminal opens, including its
		// configured API/provider environment. Isolate startup banners from
		// the JSON output and keep the probe outside every shared project.
		command = `set -o pipefail; cd "$HOME" && env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 /bin/bash -lic ` +
			shellescape.Quote(`printf '\nWS_CLI_SNAPSHOT '; `+command) +
			` | sed -n 's/^WS_CLI_SNAPSHOT //p'`
	}
	return command
}

func managedShellTerminalScript(workspace, accountID, subject string) string {
	body := `export WS_CLI_ACCOUNT_ID=` + shellescape.Quote(accountID) +
		` WS_CLI_SUBJECT=` + shellescape.Quote(subject) + `; ` +
		`export CLAUDE_CONFIG_DIR="$HOME/.local/share/workbench/claude-accounts/$WS_CLI_ACCOUNT_ID/config"; ` +
		`export PATH="/usr/local/lib/ws-cli-bin:$PATH"; exec bash -i`
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 bash -lic " + shellescape.Quote(body)
}

func managedClaudeTerminalScript(workspace, command, accountID, subject string, login bool) string {
	if login {
		return "cd \"$HOME\" && exec /usr/local/bin/ws-cli-account login " + shellescape.Quote(accountID)
	}
	// The interactive shell still interprets the user's saved command and
	// remains useful when Claude exits. The shim scopes subsequent invocations
	// in this shell to the same official CLI profile.
	env := `export WS_CLI_ACCOUNT_ID=` + shellescape.Quote(accountID) +
		` WS_CLI_SUBJECT=` + shellescape.Quote(subject) + "; "
	if accountID != "default" {
		env += `export CLAUDE_CONFIG_DIR="$HOME/.local/share/workbench/claude-accounts/$WS_CLI_ACCOUNT_ID/config"; `
	}
	env += `export PATH="/usr/local/lib/ws-cli-bin:$PATH"; `
	body := env + `eval "$WS_TERMINAL_COMMAND"; unset WS_TERMINAL_COMMAND; exec bash -i`
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 WS_TERMINAL_COMMAND=" +
		shellescape.Quote(command) + " bash -lic " + shellescape.Quote(body)
}

// TerminalScript builds the guest shell script for opening a workspace terminal or Claude launcher.
// The saved command is interpreted only by the guest's interactive shell.
// Reconnecting a viewer never executes it again; exiting Claude leaves a shell.
func TerminalScript(workspace, kind, command string) string {
	return terminalScript(workspace, kind, command)
}

func terminalScript(workspace, kind, command string) string {
	prefix := "cd " + shellescape.Quote(workspace) + " && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 "
	if kind != "claude" {
		return prefix + "bash -l"
	}
	return prefix + "WS_TERMINAL_COMMAND=" + shellescape.Quote(command) + " bash -lic " + shellescape.Quote("eval \"$WS_TERMINAL_COMMAND\"; unset WS_TERMINAL_COMMAND; exec bash -il")
}
