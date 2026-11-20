package mobile

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cliconversation"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) mobileAuthorized(ctx context.Context) bool {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext().Err() != nil {
		return false
	}
	return s.lifetimeContext().Err() == nil && (ctx == nil || ctx.Err() == nil)
}

func (s *Service) mobileRunner(prefix []string) cliconversation.Runner {
	supervisor := s.deps.Assets.MobileCLISupervisorPy
	return cliconversation.Runner{
		SupervisedStdin: true,
		Command: func(ctx context.Context, workspace string, args []string) (*exec.Cmd, error) {
			if s.deps.Projects == nil || s.deps.Guest == nil {
				return nil, core.ErrTerminalNotReady
			}
			directories, err := s.deps.Projects.ProjectAdditionalDirectories(workspace)
			if err != nil {
				return nil, err
			}
			args = slices.Clone(args)
			for _, directory := range directories {
				args = append(args, "--add-dir", directory)
			}
			// The login shell supplies the guest's PATH and Claude provider configuration.
			// Shell startup output goes to stderr so stdout contains only CLI JSON.
			guestWS := s.cliWorkspace(workspace)
			login := `exec 3>&1 1>&2; exec /bin/bash -lc ` + shellescape.Quote(`exec 1>&3 3>&-; cd -- "$1" && shift && exec "$@"`) + ` "$0" "$@"`
			argv := []string{"/usr/bin/python3", "-I", "-c", supervisor, guestWS, "/bin/bash", "-c",
				login, "mobile-cli", guestWS}
			argv = append(argv, s.mobileIdentityCommand(prefix, args)...)
			command := "exec " + shellescape.QuoteCommand(argv)
			return s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command), nil
		},
	}
}

// prepareMobileLaunch runs with the environment operation lock held. The mobile
// request selects only a previously granted workspace. Account identity and the
// launcher are fixed on the first accepted turn, including subsequent resumes.
func (s *Service) prepareMobileLaunch(record *core.MobileRecord) (core.ClaudeSelection, string, cliconversation.Runner, error) {
	var empty cliconversation.Runner
	if s.isWindowsGuest() {
		return core.ClaudeSelection{}, "", empty, errWindowsLegacyMobile
	}
	configured := ""
	if s.deps.Prefs != nil {
		configured = s.deps.Prefs.ClaudeTerminalCommand()
	}
	update := s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
	busy := s.deps.Jobs != nil && s.deps.Jobs.Busy()
	if !s.isReadyAndOpen() || s.deps.Runtime == nil || !s.deps.Runtime.IsVMRunning() || busy {
		return core.ClaudeSelection{}, "", empty, core.ErrTerminalNotReady
	}
	if s.deps.Projects == nil {
		return core.ClaudeSelection{}, "", empty, core.ErrTerminalNotReady
	}
	if _, err := s.deps.Projects.ConnectProject(record.Workspace, false); err != nil {
		return core.ClaudeSelection{}, "", empty, err
	}
	selection, launcher := record.Account, record.Launcher
	if launcher == "" {
		launcher = configured
		if s.deps.Accounts == nil {
			return selection, "", empty, core.ErrTerminalNotReady
		}
		var err error
		selection, err = s.deps.Accounts.SelectTerminalClaudeAccount(launcher, "", false, record.Workspace)
		if err != nil {
			return selection, "", empty, err
		}
		// An existing default subscription can use the same guest-side subject
		// check as a registered account, without enrolling it in scheduling.
		if launcher == "claude" && selection.ID == "" && !update {
			if subject := s.deps.Accounts.DefaultClaudeSubject(s.lifetimeContext()); subject != "" {
				selection = core.ClaudeSelection{GuestID: "default", Subject: subject}
			}
		}
	} else if launcher != configured {
		return selection, "", empty, errors.New("主机已更改 Claude 启动命令。请恢复原配置或新建会话")
	}
	if selection.ID != "" {
		if update {
			return selection, "", empty, core.ErrGuestUpdateRequired
		}
		if s.deps.Accounts == nil {
			return selection, "", empty, core.ErrTerminalNotReady
		}
		if err := s.deps.Accounts.ValidateClaudeSelection(selection); err != nil {
			return selection, "", empty, err
		}
		if s.deps.Terminals != nil {
			if _, err := s.deps.Terminals.ExistingClaudeLogin(selection.ID, false); err != nil {
				return selection, "", empty, err
			}
		}
	}
	prefix, err := core.MobileLaunchArgs(launcher, selection)
	return selection, launcher, s.mobileRunner(prefix), err
}

func findMobileTurn(record *core.MobileRecord, id string) *core.MobileTurn {
	for i := range record.Turns {
		if record.Turns[i].ID == id {
			return &record.Turns[i]
		}
	}
	return nil
}

func (s *Service) submitMobileTurn(ctx context.Context, id, requestID, prompt string) (core.MobileSession, error) {
	var empty core.MobileSession
	unlock, ok := s.tryLockOp()
	if !ok {
		return empty, core.ErrTerminalBusy
	}
	defer unlock()
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		m.mu.Unlock()
		return empty, err
	}
	if record.Deleted {
		m.mu.Unlock()
		return empty, os.ErrNotExist
	}
	if record.Archived {
		m.mu.Unlock()
		return empty, errors.New("此会话已归档，请先撤销归档")
	}
	if previous := findMobileTurn(record, requestID); previous != nil {
		view := snapshotMobileRecord(record)
		m.mu.Unlock()
		if previous.Prompt != prompt {
			return empty, errors.New("同一发送编号已用于另一条消息")
		}
		return view, nil
	}
	if m.active[id] != nil || len(m.active) >= 4 {
		m.mu.Unlock()
		return empty, errors.New("已有轮次在运行，请等待或停止后重试")
	}
	size := len(prompt) + mobileReplyLimit
	if record.SingleTurn {
		m.mu.Unlock()
		return empty, errors.New("此配置只能进行单轮对话，请新建会话")
	}
	for _, t := range record.Turns {
		size += len(t.Prompt) + len(t.Text)
		for _, tool := range t.Tools {
			size += len(tool.ID) + len(tool.Name) + len(tool.Detail) + 64
		}
	}
	if size > mobileHistoryLimit || len(record.Turns) >= 256 {
		m.mu.Unlock()
		return empty, errors.New("会话已达到移动历史容量，请新建会话继续")
	}
	m.mu.Unlock()

	selection, launcher, runner, err := s.prepareMobileLaunch(record)
	if err != nil {
		return empty, err
	}
	return s.admitMobileTurn(ctx, record, requestID, prompt, selection, launcher, runner)
}

// Called under the operation lock. A disconnected viewer only stops polling.
// The accepted process belongs to the service and environment lifecycle.
func (s *Service) admitMobileTurn(request context.Context, record *core.MobileRecord, requestID, prompt string, selection core.ClaudeSelection, launcher string, runner cliconversation.Runner) (core.MobileSession, error) {
	var empty core.MobileSession
	if err := request.Err(); err != nil {
		return empty, err
	}
	var parent context.Context
	var finish func()
	var err error
	if s.deps.Runtime != nil {
		parent, finish, err = s.deps.Runtime.BeginActivity(context.Background())
		if err != nil {
			return empty, err
		}
	} else {
		parent, finish = context.Background(), func() {}
	}
	ctx, cancel := context.WithCancel(parent)
	stopOnClose := context.AfterFunc(s.lifetimeContext(), cancel)
	m := &s.mobileCLI
	if !s.mobileAuthorized(request) {
		stopOnClose()
		cancel()
		finish()
		return empty, core.ErrMobileLocked
	}
	m.mu.Lock()
	record.Account, record.Launcher = selection, launcher
	resume := record.Resume
	// If the service exits before receiving a result, only try resuming the
	// assigned CLI UUID. Do not create and rerun a new conversation silently.
	record.Resume = true
	if len(record.Turns) == 0 {
		title := []rune(strings.Join(strings.Fields(prompt), " "))
		record.Title = string(title[:min(len(title), 40)])
	}
	record.Turns = append(record.Turns, core.MobileTurn{ID: requestID, Prompt: prompt, Status: "running"})
	touchMobileRecord(record)
	if err = core.WritePrivate(mobileRecordPath(s.profile(), record.ID), record); err != nil {
		m.mu.Unlock()
		stopOnClose()
		cancel()
		finish()
		return empty, errors.New("无法保存消息，未启动执行")
	}
	run := &mobileRun{record: record, cancel: cancel, done: make(chan struct{}), approvalGate: make(chan struct{}, 1)}
	if m.active == nil {
		m.active = make(map[string]*mobileRun)
	}
	m.active[record.ID] = run
	view := snapshotMobileRecord(record)
	m.mu.Unlock()
	if selection.ID != "" && s.deps.Accounts != nil {
		s.deps.Accounts.NoteClaudeSelection(selection.ID, record.Workspace)
	}
	s.bg.Go(func() error {
		defer finish()
		defer close(run.done)
		defer stopOnClose()
		defer cancel()
		turn := &record.Turns[len(record.Turns)-1]
		runner.Approve = func(ctx context.Context, request cliconversation.PermissionRequest) bool {
			return m.awaitMobileDecision(ctx, run, turn, request)
		}
		runner.OnTools = func(tools []cliconversation.ToolActivity) {
			m.mu.Lock()
			defer m.mu.Unlock()
			turn.Tools = tools
			touchMobileRecord(record)
		}
		result, runErr := runner.Run(ctx, cliconversation.Turn{Workspace: record.Workspace, SessionID: record.CLIID, Prompt: prompt, Resume: resume}, func(delta string) {
			m.mu.Lock()
			defer m.mu.Unlock()
			if turn.Status != "running" || turn.Truncated || delta == "" {
				return
			}
			remain := mobileReplyLimit - len(turn.Text)
			part := mobileTrim(delta, remain)
			turn.Text += part
			turn.Truncated = len(part) < len(delta)
			touchMobileRecord(record)
		})
		m.mu.Lock()
		defer m.mu.Unlock()
		record.Resume = resume || result.Started
		record.SingleTurn = result.SingleTurn && result.Started
		turn.Approval = nil
		run.pending = nil
		switch {
		case ctx.Err() != nil || turn.Status == "stopping":
			turn.Status = "stopped"
		case runErr != nil:
			turn.Status, turn.Error = "failed", runErr.Error()
		default:
			turn.Status = "completed"
		}
		if result.Text != "" {
			turn.Text = mobileTrim(result.Text, mobileReplyLimit)
			turn.Truncated = len(turn.Text) < len(result.Text)
		}
		turn.DeniedTools = slices.Clone(result.DeniedTools)
		touchMobileRecord(record)
		if err := core.WritePrivate(mobileRecordPath(s.profile(), record.ID), record); err != nil {
			// Keep the error and result available in this process. The pre-launch
			// marker remains on disk to prevent replay after a restart.
			turn.Error = "本轮结果未能保存，请检查主机磁盘后重新读取会话"
			turn.Status = "failed"
			run.cancel = nil
		} else {
			delete(m.active, record.ID)
		}
		if m.catalog != nil {
			m.catalog[record.ID] = mobileRecordSummary(record)
		}
		return nil
	})
	return view, nil
}

func (s *Service) stopMobileTurn(id, requestID string) (core.MobileSession, error) {
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		return core.MobileSession{}, err
	}
	turn := findMobileTurn(record, requestID)
	if turn == nil {
		return core.MobileSession{}, os.ErrNotExist
	}
	run := m.active[id]
	if run != nil && run.cancel != nil && turn.Status == "running" && turn == &record.Turns[len(record.Turns)-1] {
		turn.Status = "stopping"
		turn.Approval = nil
		run.pending = nil
		touchMobileRecord(record)
		run.cancel()
	}
	return snapshotMobileRecord(record), nil
}

func (m *mobileCLIStore) awaitMobileDecision(ctx context.Context, run *mobileRun, turn *core.MobileTurn, request cliconversation.PermissionRequest) bool {
	// Parallel tool calls retain their own identities. Expose one complete
	// request at a time so an answer cannot migrate to a competing operation.
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	select {
	case run.approvalGate <- struct{}{}:
	case <-ctx.Done():
		return false
	}
	defer func() { <-run.approvalGate }()
	pending := &mobileDecision{ctx: ctx, reply: make(chan bool, 1)}
	m.mu.Lock()
	if ctx.Err() != nil || turn.Status != "running" {
		m.mu.Unlock()
		return false
	}
	run.pending = pending
	turn.Approval = &core.MobileApproval{ID: uuid.NewString(), Tool: request.Tool, Input: request.Input}
	touchMobileRecord(run.record)
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if run.pending == pending {
			run.pending = nil
			turn.Approval = nil
			touchMobileRecord(run.record)
		}
	}()
	select {
	case <-ctx.Done():
		return false
	case allow := <-pending.reply:
		return allow && ctx.Err() == nil
	}
}
