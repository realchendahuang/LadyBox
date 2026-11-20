package mobile

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/google/uuid"
	"github.com/klauspost/compress/gzip"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func compactPythonLine(line string) string {
	spaces := len(line) - len(strings.TrimLeft(line, " "))
	indent := ""
	if spaces > 0 {
		if spaces%4 == 0 {
			indent = strings.Repeat(" ", spaces/4)
		} else {
			indent = line[:spaces]
		}
	}
	rest := line[spaces:]
	var out strings.Builder
	out.WriteString(indent)
	var quote byte
	for i := 0; i < len(rest); i++ {
		ch := rest[i]
		if quote != 0 {
			out.WriteByte(ch)
			if ch == '\\' && i+1 < len(rest) {
				i++
				out.WriteByte(rest[i])
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			out.WriteByte(ch)
			continue
		}
		if ch == ' ' {
			prev := byte(0)
			if out.Len() > len(indent) {
				prev = out.String()[out.Len()-1]
			}
			next := byte(0)
			if i+1 < len(rest) {
				next = rest[i+1]
			}
			if strings.IndexByte(",:([{=", prev) >= 0 || strings.IndexByte(",:)]}=", next) >= 0 {
				continue
			}
		}
		out.WriteByte(ch)
	}
	return out.String()
}

// cliTransport85 encodes compressed bytes with Python's RFC 1924 base85 alphabet
// so no single quote appears inside Windows or POSIX shell payloads.
func cliTransport85(data []byte) string {
	const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~"
	var out strings.Builder
	for len(data) > 0 {
		n := min(4, len(data))
		var value uint64
		for i := 0; i < 4; i++ {
			value <<= 8
			if i < n {
				value |= uint64(data[i])
			}
		}
		var block [5]byte
		for i := 4; i >= 0; i-- {
			block[i] = alphabet[value%85]
			value /= 85
		}
		out.Write(block[:n+1])
		data = data[n:]
	}
	return out.String()
}

func packCLIChannelAssets(assets core.EmbeddedAssets) ([32]byte, string) {
	var helper strings.Builder
	inTriple := false
	for _, line := range strings.Split(assets.CLIChannelPy, "\n") {
		trimmed := strings.TrimSpace(line)
		if !inTriple && (trimmed == "" || strings.HasPrefix(trimmed, "#") || (strings.HasPrefix(trimmed, `"""`) && strings.HasSuffix(trimmed, `"""`) && len(trimmed) >= 6)) {
			continue
		}
		wasInTriple := inTriple
		if strings.Count(line, "'''")%2 == 1 {
			inTriple = !inTriple
		}
		if wasInTriple {
			helper.WriteString(line + "\n")
			continue
		}
		if inTriple {
			spaces := len(line) - len(strings.TrimLeft(line, " "))
			if spaces > 0 && spaces%4 == 0 {
				line = strings.Repeat(" ", spaces/4) + line[spaces:]
			}
			helper.WriteString(line + "\n")
			continue
		}
		helper.WriteString(compactPythonLine(line) + "\n")
	}
	bundle := []byte(strings.Join([]string{helper.String(), assets.CLIChannelResumeMD, assets.ClaudeAccountResumeMD}, "\x00"))
	var compressed bytes.Buffer
	writer, _ := gzip.NewWriterLevel(&compressed, gzip.BestCompression)
	_, _ = writer.Write(bundle)
	_ = writer.Close()
	sum := sha256.Sum256([]byte(assets.CLIChannelPy + assets.CLIChannelResumeMD + assets.ClaudeAccountResumeMD))
	return sum, cliTransport85(compressed.Bytes())
}

type terminalConversation struct {
	NativeCCSUnverified bool              `json:"native_ccs_unverified"`
	AccountFailure      string            `json:"account_failure"`
	ResumePending       bool              `json:"resume_pending"`
	NativeHistory       bool              `json:"native_history"`
	CLIID               string            `json:"cli_id"`
	Config              string            `json:"config"`
	Connection          string            `json:"connection"`
	Workspace           string            `json:"workspace"`
	Title               string            `json:"title"`
	UpdatedAt           float64           `json:"updated_at"`
	Turns               []core.MobileTurn `json:"turns"`
	CanSend             bool              `json:"can_send"`
	ChannelReady        bool              `json:"channel_ready"`
	HasHistory          bool              `json:"has_history"`
	Running             bool              `json:"running"`
	ClaudeDesktop       bool              `json:"claude_desktop"`
	Active              bool              `json:"active"`
	ConnectionNotice    string            `json:"connection_notice"`
	HistoryTruncated    bool              `json:"history_truncated"`
}

func (s *Service) cliChannelCommand(mode, argument string) string {
	// Versioned helpers let an open terminal keep its original protocol while a
	// rebuilt host begins new sessions. No account configuration is overwritten.
	s.cliBundleOnce.Do(func() {
		s.cliChannelSum, s.cliChannelPacked = packCLIChannelAssets(s.deps.Assets)
	})
	bootstrap := fmt.Sprintf(`import base64,gzip,os,pathlib,sys,tempfile
d=pathlib.Path.home()/".local/share/workbench/cli-channel-code"
d.mkdir(parents=True,exist_ok=True,mode=0o700)
n="%x"
a=gzip.decompress(base64.b85decode("%s")).decode().split("\0")
for s,v in zip((".py",".resume.md",".account-resume.md"),a):
 p=d/(n+s)
 if not p.exists():
  with tempfile.NamedTemporaryFile(dir=d,delete=False) as f:
   f.write(v.encode())
   t=f.name
  os.replace(t,p)
p=d/(n+".py")
os.execv(sys.executable,[sys.executable,"-I",str(p),*sys.argv[1:]])
`, s.cliChannelSum, s.cliChannelPacked)
	return shellescape.QuoteCommand([]string{"python3", "-I", "-c", bootstrap, mode, argument})
}

func (s *Service) runCLIChannel(ctx context.Context, mode string, input any, output any) error {
	started := time.Now()
	lifetime := s.lifetimeContext()
	if lifetime.Err() != nil {
		return core.ErrMobileLocked
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	stop := context.AfterFunc(lifetime, cancel)
	defer func() { stop(); cancel() }()
	if s.isWindowsGuest() {
		return s.windowsCLIRequest(ctx, map[string]any{"action": "channel", "mode": mode, "input": input}, output)
	}
	if s.deps.Guest == nil {
		return core.ErrTerminalNotReady
	}
	data, err := json.Marshal(input)
	if err != nil {
		return err
	}
	command := "exec /bin/bash -c " + shellescape.Quote("exec 3>&1 1>&2; exec /bin/bash -lc "+shellescape.Quote("exec 1>&3 3>&-; exec "+s.cliHelperCommand(mode, "-")))
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(string(data))
	var stderr core.BoundedStderr
	cmd.Stderr = &stderr
	cmd.WaitDelay = 2 * time.Second
	result, err := cmd.Output()
	if err != nil || len(result) > 4<<20 || json.Unmarshal(result, output) != nil {
		failure := "guest_response"
		message := "电脑未能读取会话状态，聊天记录已保留。"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			failure, message = "timeout", "电脑读取运行环境超时，暂时无法获取会话状态。"
		} else if err != nil {
			failure = "guest_command"
			if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 255 {
				failure, message = "ssh_connection", "电脑暂时无法连接运行环境，聊天记录已保留。"
			}
		}
		exit := -1
		if cmd.ProcessState != nil {
			exit = cmd.ProcessState.ExitCode()
		}
		// Record transport and protocol evidence without terminal output,
		// prompts, account paths, or raw SSH/Python error messages.
		s.logger.Warn("cli channel operation failed",
			slog.String("source", "cli-channel"),
			slog.String("operation", mode),
			slog.String("failure", failure),
			slog.Int("exit", exit),
			slog.Int64("elapsed_ms", time.Since(started).Milliseconds()),
			slog.Any("context", ctx.Err()),
			slog.Int("output_bytes", len(result)),
			slog.Int("stderr_bytes", len(stderr.Bytes())),
		)
		return errors.New(message)
	}
	return nil
}

func (s *Service) discoverTerminalConversations(ctx context.Context, paths []string) error {
	s.conversationMu.Lock()
	defer s.conversationMu.Unlock()
	if !s.isReadyAndOpen() {
		return nil
	}
	accounts := []string{"default"}
	if s.deps.Accounts != nil {
		ids, err := s.deps.Accounts.DiscoverableGuestIDs()
		if err != nil {
			return err
		}
		if len(ids) > 0 {
			accounts = ids
		}
	}
	workspaces := make(map[string]string, len(paths))
	isWin := s.isWindowsGuest()
	winRemote := isWin && s.deps.Runtime.WindowsProfile().Remote()
	for _, p := range paths {
		if isWin {
			if winRemote {
				if s.deps.Guest != nil {
					if home, err := s.deps.Guest.RemoteWindowsCLIWorkspace(p); err == nil {
						workspaces[home] = home
					}
				}
				continue
			}
			if s.deps.Projects != nil {
				_, guestPath, _, err := s.deps.Projects.WindowsProjectForHost(p)
				if err == nil {
					workspaces[guestPath] = p
				}
			}
		} else {
			workspaces[s.cliWorkspace(p)] = p
			if mac := s.deps.Runtime.MacOSProfile(); mac != nil && s.deps.Projects != nil {
				workspaces[s.deps.Projects.MacOSLegacyProjectPath(mac.User, p)] = p
			} else {
				workspaces[core.GuestPath(p)] = p
			}
		}
	}
	var found []terminalConversation
	if err := s.runCLIChannel(ctx, "discover", map[string]any{"accounts": accounts, "workspaces": workspaces}, &found); err != nil {
		return err
	}
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	known := map[string]*core.MobileRecord{}
	running := map[string]bool{}
	desktop := map[string]bool{}
	for id := range m.catalog {
		record, err := m.record(s.profile(), id)
		if err != nil {
			return err
		}
		known[record.CLIID] = record
		for _, execution := range record.Executions {
			known[execution.CLIID] = record
		}
	}
	for _, item := range found {
		var workspace, matched string
		for guest, hostPath := range workspaces {
			if core.CLIWorkspaceWithin(item.Workspace, guest, isWin) && len(guest) > len(matched) {
				workspace, matched = hostPath, guest
			}
		}
		if workspace == "" || !core.ValidCLIUUID(item.CLIID) {
			continue
		}
		record := known[item.CLIID]
		if record != nil && record.CLIID != item.CLIID {
			continue
		}
		if record != nil && (record.Deleted || record.Archived) {
			continue
		}
		if record != nil && !record.Terminal {
			continue
		}
		if record == nil {
			record = &core.MobileRecord{
				MobileSession: core.MobileSession{
					MobileSummary: core.MobileSummary{ID: uuid.NewString(), Workspace: workspace},
					Turns:         []core.MobileTurn{},
				},
				CLIID:    item.CLIID,
				Terminal: true,
				Resume:   true,
			}
			record.Generation = m.epochLocked()
			record.Account.GuestID = "default"
			if s.deps.Accounts != nil {
				if sel, _, ok := s.deps.Accounts.MatchGuestConfigAccount(item.Config, isWin); ok {
					record.Account = sel
				}
			}
		}
		record.Workspace = workspace
		record.Active = item.Active
		record.Title, record.GuestConfig, record.Connection = item.Title, item.Config, item.Connection
		record.GuestWorkspace = item.Workspace
		if item.Connection != "" && s.deps.Terminals != nil {
			if terminal := s.deps.Terminals.TerminalForConversation(item.Connection); terminal != nil {
				record.TerminalID = terminal.ID()
				terminal.SetConversation(record.ID, item.Connection)
			}
		}
		record.UpdatedAt = time.UnixMilli(int64(item.UpdatedAt * 1000)).UTC()
		if err := core.WritePrivate(mobileRecordPath(s.profile(), record.ID), record); err != nil {
			return err
		}
		m.catalog[record.ID] = mobileRecordSummary(record)
		running[record.ID] = running[record.ID] || item.Running
		desktop[record.ID] = desktop[record.ID] || item.Running && item.ClaudeDesktop
		known[record.CLIID] = record
	}
	m.running = running
	m.desktop = desktop
	return nil
}

func (s *Service) terminalConversationView(ctx context.Context, id string) (core.MobileSession, error) {
	s.conversationMu.Lock()
	defer s.conversationMu.Unlock()
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	m.mu.Unlock()
	if err != nil {
		return core.MobileSession{}, err
	}
	var current terminalConversation
	input := map[string]any{
		"cli_id":     record.CLIID,
		"config":     record.GuestConfig,
		"connection": record.Connection,
		"account":    record.Account.GuestID,
	}
	if err := s.windowsConversationInput(record, input); err != nil {
		return core.MobileSession{}, err
	}
	if err := s.runCLIChannel(ctx, "view", input, &current); err != nil {
		return core.MobileSession{}, err
	}
	root := s.cliWorkspace(record.Workspace)
	if legacy := s.macOSLegacyWorkspace(record); legacy != "" {
		root = legacy
	}
	isWin := s.isWindowsGuest()
	if isWin {
		root = record.GuestWorkspace
	}
	if current.Workspace == "" && !current.HasHistory && record.TerminalID != "" {
		if record.Switch != nil && record.Switch.Phase == "starting" && !current.Running {
			var owner core.TerminalHandle
			if s.deps.Terminals != nil {
				owner = s.deps.Terminals.GetTerminal(record.TerminalID)
			}
			if owner == nil || !owner.OwnsConversation() {
				m.mu.Lock()
				record.Switch.Phase, record.Switch.Error = "prepared", "目标账号未建立会话，请重试交接"
				touchMobileRecord(record)
				err = core.WritePrivate(mobileRecordPath(s.profile(), id), record)
				m.mu.Unlock()
				if err != nil {
					return core.MobileSession{}, err
				}
			}
		}
		return snapshotMobileRecord(record), nil
	}
	legacyRoot := core.GuestPath(record.Workspace)
	if mac := s.deps.Runtime.MacOSProfile(); mac != nil && s.deps.Projects != nil {
		legacyRoot = s.deps.Projects.MacOSLegacyProjectPath(mac.User, record.Workspace)
	}
	if !core.CLIWorkspaceWithin(current.Workspace, root, isWin) && (isWin || !core.CLIWorkspaceWithin(current.Workspace, legacyRoot, false)) {
		return core.MobileSession{}, errors.New("终端的项目已变化，请重新读取会话列表")
	}
	if s.deps.Terminals != nil && current.Connection != "" && current.Workspace != "" && !current.Running {
		if terminal := s.deps.Terminals.TerminalForConversation(current.Connection); terminal != nil && terminal.ID() == record.TerminalID {
			terminal.SetConversationEnded()
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// Reload after SSH so another request's identity and terminal attachment are
	// retained. The guest owns transcript content, the host owns the public ID.
	record, err = m.record(s.profile(), id)
	if err != nil {
		return core.MobileSession{}, err
	}
	if record.Deleted {
		return core.MobileSession{}, os.ErrNotExist
	}
	before, _ := json.Marshal(record)
	record.Turns = adoptedMobileTurns(record.LegacyTurns, current.Turns)
	if record.Turns == nil {
		record.Turns = []core.MobileTurn{}
	}
	record.Title, record.ConnectionNotice = current.Title, current.ConnectionNotice
	if s.macOSLegacyWorkspace(record) != "" {
		record.ConnectionNotice = strings.TrimSpace(record.ConnectionNotice + "\n" + macOSLegacyWorkspaceNotice)
	}
	record.CanSend, record.HistoryTruncated = &current.CanSend, current.HistoryTruncated
	record.GuestConfig, record.Connection = current.Config, current.Connection
	record.GuestWorkspace = current.Workspace
	record.Resume = record.Resume || current.HasHistory
	record.TerminalRunning = current.Running
	record.Active = current.Active
	record.AccountFailure = current.AccountFailure
	if current.NativeHistory {
		record.ResumeTranscript = ""
	}
	if record.Switch != nil && record.Switch.Phase == "starting" && current.CLIID == record.Switch.TargetID {
		if current.ChannelReady && !current.ResumePending || current.HasHistory && !current.Running {
			record.Switch.Phase, record.Switch.Error = "completed", ""
			if current.NativeHistory {
				record.ResumeTranscript = ""
			}
		} else if !current.Running {
			var owner core.TerminalHandle
			if s.deps.Terminals != nil {
				owner = s.deps.Terminals.GetTerminal(record.TerminalID)
			}
			if owner == nil || !owner.OwnsConversation() {
				record.Switch.Phase, record.Switch.Error = "prepared", "目标账号未建立会话，请重试交接"
			}
		}
	}
	after, _ := json.Marshal(record)
	if string(before) != string(after) {
		record.Revision++
		record.UpdatedAt = time.UnixMilli(int64(current.UpdatedAt * 1000)).UTC()
		if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
			return core.MobileSession{}, err
		}
		if m.catalog != nil {
			m.catalog[id] = mobileRecordSummary(record)
		}
	}
	return snapshotMobileRecord(record), nil
}

func (s *Service) terminalConversationAction(ctx context.Context, id string, input map[string]any) (core.MobileSession, error) {
	unlock, ok := s.tryLockOp()
	if !ok {
		return core.MobileSession{}, core.ErrTerminalBusy
	}
	defer unlock()
	if !s.mobileAuthorized(ctx) {
		return core.MobileSession{}, core.ErrMobileLocked
	}
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	m.mu.Unlock()
	if err != nil {
		return core.MobileSession{}, err
	}
	if record.Deleted {
		return core.MobileSession{}, os.ErrNotExist
	}
	if input["action"] == "send" {
		for _, previous := range record.LegacyTurns {
			if previous.ID == input["request_id"] {
				if previous.Prompt != input["text"] {
					return core.MobileSession{}, errors.New("同一发送编号已用于另一条消息")
				}
				view := snapshotMobileRecord(record)
				view.AcknowledgedRequestID = previous.ID
				return view, nil
			}
		}
	}
	if record.Connection == "" {
		return core.MobileSession{}, errors.New("会话连接尚未就绪，请稍后重试")
	}
	if record.Archived {
		return core.MobileSession{}, errors.New("此会话已归档，请先撤销归档")
	}
	input["cli_id"], input["connection"] = record.CLIID, record.Connection
	if err := s.windowsConversationInput(record, input); err != nil {
		return core.MobileSession{}, err
	}
	var response struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := s.runCLIChannel(ctx, "rpc", input, &response); err != nil {
		return core.MobileSession{}, err
	}
	if !response.OK {
		return core.MobileSession{}, errors.New(response.Error)
	}
	if input["action"] == "send" {
		// The guest already committed this message. Return its receipt now;
		// fetching the transcript is a separate read, not part of admission.
		if !s.mobileAuthorized(ctx) {
			return core.MobileSession{}, core.ErrMobileLocked
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		record, err = m.record(s.profile(), id)
		if err != nil {
			return core.MobileSession{}, err
		}
		view := snapshotMobileRecord(record)
		requestID, _ := input["request_id"].(string)
		if findMobileTurn(record, requestID) == nil {
			text, _ := input["text"].(string)
			view.Turns = append(view.Turns, core.MobileTurn{ID: requestID, Prompt: text, Status: "queued"})
		}
		view.AcknowledgedRequestID = requestID
		return view, nil
	}
	return s.terminalConversationView(ctx, id)
}

func (s *Service) prepareTerminalConversation(workspace string, selection core.ClaudeSelection, existing string) (string, *core.MobileRecord, error) {
	if s.deps.Projects == nil {
		return "", nil, core.ErrTerminalNotReady
	}
	directories, err := s.deps.Projects.ProjectAdditionalDirectories(workspace)
	if err != nil {
		return "", nil, err
	}
	launcher := ""
	if s.deps.Prefs != nil {
		launcher = s.deps.Prefs.ClaudeTerminalCommand()
	}
	switchPolicy := ""
	accountLabel := ""
	if s.deps.Accounts != nil {
		policy, loadErr := s.deps.Accounts.SwitchPolicy()
		if loadErr != nil {
			return "", nil, loadErr
		}
		switchPolicy = policy
		accountLabel = s.deps.Accounts.AccountLabel(selection.ID)
	}
	m := &s.mobileCLI
	id := existing
	if id == "" {
		id = uuid.NewString()
	}
	if _, err := m.create(s.profile(), workspace, id); err != nil {
		return "", nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		return "", nil, err
	}
	legacyWorkspace := ""
	if existing != "" {
		legacyWorkspace = s.macOSLegacyWorkspace(record)
	}
	if selection.ID == "" && selection.Subject == "" {
		selection.GuestID = ""
	}
	prefix, err := core.MobileLaunchArgs(launcher, selection)
	if err != nil {
		return "", nil, err
	}
	record.Terminal, record.Account, record.Launcher = true, selection, launcher
	if record.SwitchPolicy == "" {
		record.SwitchPolicy = switchPolicy
		if accountLabel != "" {
			record.AccountLabel = accountLabel
		}
	}
	record.TerminalID, record.TerminalRunning = "", true
	record.Connection = uuid.NewString()
	if record.ResumeTranscript != "" && record.Switch != nil {
		record.Connection = record.Switch.ID
	}
	payload := map[string]any{"id": record.Connection, "session_id": record.CLIID, "prefix": prefix, "config": record.GuestConfig}
	if len(directories) > 0 {
		payload["additional_directories"] = directories
	}
	if record.Resume {
		payload["resume"] = record.CLIID
	}
	if record.ResumeTranscript != "" {
		payload["resume_transcript"] = record.ResumeTranscript
		payload["resume"] = ""
		payload["switch_id"] = record.Switch.ID
		payload["continue_after_switch"] = record.Switch.Continue
	}
	if mac := s.deps.Runtime.MacOSProfile(); mac != nil && record.GuestWorkspace != "" {
		root := s.cliWorkspace(workspace)
		legacyMacRoot := s.deps.Projects.MacOSLegacyProjectPath(mac.User, workspace)
		if legacyWorkspace != "" {
			root = legacyWorkspace
		} else if !core.CLIWorkspaceWithin(record.GuestWorkspace, root, false) && core.CLIWorkspaceWithin(record.GuestWorkspace, legacyMacRoot, false) {
			// Migrate subdirectory relative to the new ~/Projects/<id> mount root.
			sub := strings.TrimPrefix(strings.TrimPrefix(record.GuestWorkspace, legacyMacRoot), "/")
			if sub == "" {
				record.GuestWorkspace = root
			} else {
				record.GuestWorkspace = root + "/" + sub
			}
		}
		if !core.CLIWorkspaceWithin(record.GuestWorkspace, root, false) {
			return "", nil, errors.New("会话目录不在已授权的 macOS 项目内")
		}
		payload["project_subdir"] = strings.TrimPrefix(strings.TrimPrefix(record.GuestWorkspace, root), "/")
	}
	data, _ := json.Marshal(payload)
	record.CanSend = new(bool)
	record.ConnectionNotice = ""
	if legacyWorkspace != "" {
		record.ConnectionNotice = macOSLegacyWorkspaceNotice
	}
	if s.isWindowsGuest() {
		if s.deps.Runtime.WindowsProfile().Remote() {
			if s.deps.Guest == nil {
				return "", nil, core.ErrTerminalNotReady
			}
			home, err := s.deps.Guest.RemoteWindowsCLIWorkspace(workspace)
			if err != nil {
				return "", nil, err
			}
			record.GuestWorkspace = home
			if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
				return "", nil, err
			}
			return string(data), record, nil
		}
		_, guestPath, _, err := s.deps.Projects.WindowsProjectForHost(workspace)
		if err != nil {
			return "", nil, err
		}
		record.GuestWorkspace = guestPath
		if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
			return "", nil, err
		}
		return string(data), record, nil
	}
	shellEnv := ""
	if selection.GuestID != "" && selection.GuestID != "default" && core.ValidClaudeID(selection.GuestID) && len(selection.Subject) == 64 {
		shellEnv = "export WS_CLI_ACCOUNT_ID=" + shellescape.Quote(selection.GuestID) +
			" WS_CLI_SUBJECT=" + shellescape.Quote(selection.Subject) + "; " +
			`export CLAUDE_CONFIG_DIR="$HOME/.local/share/workbench/claude-accounts/$WS_CLI_ACCOUNT_ID/config"; ` +
			`export PATH="/usr/local/lib/ws-cli-bin:$PATH"; `
	}
	body := shellEnv + s.cliHelperCommand("launch", string(data)) + "; exec bash -i"
	directory := record.GuestWorkspace
	if directory == "" {
		directory = s.cliWorkspace(workspace)
	}
	record.GuestWorkspace = directory
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
		return "", nil, err
	}
	if s.isMacOSGuest() {
		if legacyWorkspace != "" {
			return "cd -- " + shellescape.Quote(legacyWorkspace) + " && exec " + s.cliHelperCommand("macos-launch", string(data)), record, nil
		}
		return s.macOSClaudeLaunch(workspace, string(data)), record, nil
	}
	script := "cd " + shellescape.Quote(directory) + " && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 bash -lic " + shellescape.Quote(body)
	return script, record, nil
}

func (s *Service) isTerminalConversation(id string) bool {
	s.mobileCLI.mu.Lock()
	defer s.mobileCLI.mu.Unlock()
	record, err := s.mobileCLI.record(s.profile(), id)
	return err == nil && record.Terminal
}

func (s *Service) stopTerminalConversation(ctx context.Context, view core.MobileSession, turnID string) (core.MobileSession, error) {
	if len(view.Turns) == 0 || view.Turns[len(view.Turns)-1].ID != turnID || view.Turns[len(view.Turns)-1].Status != "running" {
		return view, errors.New("本轮运行状态已变化，请重新读取")
	}
	s.mobileCLI.mu.Lock()
	record, err := mRecordOrErr(&s.mobileCLI, s.profile(), view.ID)
	s.mobileCLI.mu.Unlock()
	if err != nil {
		return view, err
	}
	var terminal core.TerminalHandle
	if s.deps.Terminals != nil {
		terminal = s.deps.Terminals.GetTerminal(record.TerminalID)
	}
	if terminal == nil {
		return view, errors.New("请在电脑终端停止这次运行")
	}
	if !s.mobileAuthorized(ctx) {
		return view, core.ErrMobileLocked
	}
	if err := terminal.EnqueueInput(ctx, "\x1b"); err != nil {
		return view, err
	}
	return s.terminalConversationAction(ctx, view.ID, map[string]any{"action": "stop"})
}

func mRecordOrErr(m *mobileCLIStore, profile, id string) (*core.MobileRecord, error) {
	return m.record(profile, id)
}

func (s *Service) checkFoldersIdle(ctx context.Context, projects, folders []string, ready bool) error {
	if ready {
		granted := make(map[string]bool, len(projects))
		for _, p := range projects {
			granted[p] = true
		}
		_, err := s.mobileCLI.summaries(s.profile(), granted, false)
		if err == nil {
			err = s.discoverTerminalConversations(ctx, projects)
		}
		if err != nil {
			return errors.New("暂时无法核对运行中的会话。请恢复会话连接，或保存工作并停止环境后再移除项目。")
		}
	}
	s.mobileCLI.mu.Lock()
	active := false
	for _, run := range s.mobileCLI.active {
		active = active || slices.Contains(folders, run.record.Workspace)
	}
	for id, running := range s.mobileCLI.running {
		active = active || ready && running && slices.Contains(folders, s.mobileCLI.catalog[id].Workspace)
	}
	s.mobileCLI.mu.Unlock()
	if active {
		return errors.New("请先结束此项目正在运行的会话，再移除项目。会话历史会保留。")
	}
	return nil
}
