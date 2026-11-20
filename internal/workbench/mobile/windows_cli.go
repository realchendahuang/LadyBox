package mobile

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var windowsCLIRelayStage = regexp.MustCompile(`Windows guest channel unavailable \((profile|pairing|connect|server_proof|client_proof|hello|transfer):[A-Za-z0-9_]+\)`)

type windowsCLIStderr struct{ buffer bytes.Buffer }

func (w *windowsCLIStderr) Write(data []byte) (int, error) {
	n := len(data)
	// Keep the stage marker and drain all remaining output without failing a
	// successful request because a helper wrote a long warning.
	_, _ = w.buffer.Write(data[:min(n, 4096-w.buffer.Len())])
	return n, nil
}

// The relay reports a fixed stage/type marker. Never expose arbitrary stderr,
// which can contain paths, credentials, or untranslated runtime output.
func windowsCLIProcessError(ctx context.Context, stderr string) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return errors.New("等待 Windows 会话服务响应超时，请稍后重试；持续失败时在设置中导出诊断包")
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return errors.New("Windows 会话请求已取消")
	}
	stage := windowsCLIRelayStage.FindStringSubmatch(stderr)
	if len(stage) == 2 {
		switch stage[1] {
		case "profile":
			return errors.New("无法读取 Windows 环境配置，请在设置中检查环境状态")
		case "pairing", "server_proof", "client_proof":
			return errors.New("Windows 环境的安全配对校验未完成，请在设置中检查环境连接")
		case "connect":
			return errors.New("未能连接 Windows 会话服务，请确认 Windows 环境已启动；持续失败时在设置中导出诊断包")
		case "hello", "transfer":
			return errors.New("Windows 会话服务的通信未完成，请确认 Windows 桌面已登录后重试；持续失败时在设置中导出诊断包")
		}
	}
	return errors.New("未能读取 Windows 会话服务的响应，请稍后重试；持续失败时在设置中导出诊断包")
}

func windowsCLIProfileID(profile string) string {
	sum := sha256.Sum256([]byte(profile))
	return hex.EncodeToString(sum[:8])
}

// windowsCLIRequest relays signed CLI/channel requests to the Windows guest agent.
// Paths and commands from a client never select executables in the native guest.
func (s *Service) windowsCLIRequest(ctx context.Context, request map[string]any, output any) error {
	if !s.isWindowsGuest() {
		return errors.New("Windows 会话请求无效")
	}
	winRemote := s.deps.Runtime.WindowsProfile().Remote()
	request["profile"] = windowsCLIProfileID(s.profile())
	if request["action"] == "channel" {
		encoded, err := json.Marshal(request["input"])
		if err != nil {
			return err
		}
		var input map[string]any
		if err := json.Unmarshal(encoded, &input); err != nil {
			return err
		}
		if guestPath, ok := input["workspace"].(string); ok && guestPath != "" {
			if winRemote {
				if s.deps.Guest == nil {
					return core.ErrTerminalNotReady
				}
				if _, err := s.deps.Guest.RemoteWindowsCLIWorkspace(guestPath); err != nil {
					return err
				}
			} else {
				if s.deps.Projects == nil {
					return core.ErrTerminalNotReady
				}
				projID, _, grant, err := s.deps.Projects.WindowsProjectForGuest(guestPath)
				if err != nil {
					return err
				}
				input["project_id"], input["grant"] = projID, grant
			}
		}
		request["input"] = input
	}
	data, err := json.Marshal(request)
	if err != nil || len(data) > 4<<20 {
		return errors.New("Windows Claude 请求无效")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	operation := "cli"
	if winRemote {
		operation = "headless-cli"
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile(), operation)
	if err != nil {
		return err
	}
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	var stderr windowsCLIStderr
	cmd.Stderr = &stderr
	cmd.WaitDelay = 2 * time.Second
	var result bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &result, Remaining: 4 << 20}
	if err := cmd.Run(); err != nil {
		return windowsCLIProcessError(ctx, stderr.buffer.String())
	}
	raw := json.RawMessage(result.Bytes())
	var wrapper map[string]json.RawMessage
	if json.Unmarshal(raw, &wrapper) != nil {
		return errors.New("Windows Claude Code 响应无效")
	}
	if wrapper["error"] != nil {
		var reason string
		if json.Unmarshal(wrapper["error"], &reason) == nil && reason == "requires_gui_login" {
			return errors.New("Windows 桌面尚未登录或已锁定，请登录并解锁 Windows 桌面后重试")
		}
		return errors.New("Windows Claude Code 操作未能完成，原账号与聊天记录已保留")
	}
	if value, ok := wrapper["result"]; ok {
		raw = value
	}
	if json.Unmarshal(raw, output) != nil {
		return errors.New("Windows Claude Code 响应无效")
	}
	return nil
}

func (s *Service) createWindowsCLITerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	kind := input.Kind
	if kind == "" {
		kind = "shell"
	}
	if kind != "shell" && kind != "claude" && kind != "claude-login" {
		return nil, errors.New("终端类型无效")
	}
	if kind == "shell" && (input.ClaudeAccountID != "" || input.SharedID != "") {
		return nil, errors.New("普通终端不能指定 Claude 账号或会话")
	}
	if s.deps.Runtime != nil && s.deps.Runtime.IsClosing() {
		return nil, core.ErrTerminalsClosed
	}
	busy := s.deps.Jobs != nil && s.deps.Jobs.Busy()
	if !s.isReadyAndOpen() || busy {
		return nil, core.ErrTerminalNotReady
	}
	command := ""
	if s.deps.Prefs != nil {
		command = s.deps.Prefs.ClaudeTerminalCommand()
	}
	if s.deps.Terminals == nil {
		return nil, core.ErrTerminalNotReady
	}
	var record *core.MobileRecord
	if input.SharedID != "" {
		s.mobileCLI.mu.Lock()
		found, err := s.mobileCLI.record(s.profile(), input.SharedID)
		s.mobileCLI.mu.Unlock()
		if err != nil {
			return nil, err
		}
		record = found
		if record.Switch != nil && record.Switch.Phase == "preparing" {
			return nil, errors.New("账号交接尚未完成，请先重试或取消交接")
		}
		if record.Archived || record.Deleted {
			return nil, errors.New("此会话已归档或删除，请先从已归档会话恢复")
		}
		if existing := s.deps.Terminals.GetTerminal(record.TerminalID); existing != nil {
			if existing.OwnsConversation() {
				return existing, nil
			}
			if existing.Summary()["closed"] == true {
				s.deps.Terminals.Remove(record.TerminalID)
			}
		}
	}
	if kind != "claude-login" {
		if err := s.deps.Terminals.CanStart(); err != nil {
			return nil, err
		}
	}
	if kind == "claude" && (!core.SharedCLILauncher(command) || record != nil && record.Launcher != "" && record.Launcher != command) {
		return nil, errors.New("Windows 原生共享会话支持 claude 或 ccs 配置名启动命令")
	}
	workspace := ""
	if s.deps.Prefs != nil {
		workspace = s.deps.Prefs.Workspace()
	}
	winRemote := s.isWindowsGuest() && s.deps.Runtime.WindowsProfile().Remote()
	var projID, projGrant string
	hasProject := false
	var err error
	if winRemote {
		if s.deps.Guest == nil {
			return nil, core.ErrTerminalNotReady
		}
		workspace, err = s.deps.Guest.RemoteWindowsCLIWorkspace(input.Workspace)
		if err != nil {
			return nil, err
		}
	} else if kind != "claude-login" {
		if s.deps.Projects == nil {
			return nil, core.ErrTerminalNotReady
		}
		workspace, err = s.deps.Projects.ConnectProject(input.Workspace, false)
		if err != nil {
			return nil, err
		}
		projID, _, projGrant, err = s.deps.Projects.WindowsProjectForHost(workspace)
		if err != nil {
			return nil, err
		}
		hasProject = true
	}
	var selection core.ClaudeSelection
	var finished func()
	var conversation *core.MobileRecord
	if kind != "shell" {
		if s.deps.Accounts == nil {
			return nil, core.ErrTerminalNotReady
		}
		login := kind == "claude-login"
		if record != nil && record.Terminal {
			selection = record.Account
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
			selection, err = s.deps.Accounts.SelectTerminalClaudeAccount(command, input.ClaudeAccountID, login, workspace)
		}
		if err != nil {
			return nil, err
		}
		if selection.ID != "" {
			if !core.ValidClaudeID(selection.ID) || !core.ValidClaudeGuestID(selection.GuestID) || login && selection.GuestID == "default" {
				return nil, errors.New("Claude 账号 ID 无效")
			}
			if login && s.mobileCLI.activeAccounts()[selection.ID] > 0 {
				return nil, errors.New("请先结束该账号正在执行的移动 CLI 轮次，再重新登录")
			}
			if existing, conflict := s.deps.Terminals.ExistingClaudeLogin(selection.ID, login); existing != nil || conflict != nil {
				return existing, conflict
			}
			if !login && selection.Subject == "" {
				return nil, errors.New("Claude 账号状态已变化，请重试")
			}
			if login {
				finished = func() {
					ctx, cancel := context.WithTimeout(s.lifetimeContext(), 12*time.Second)
					defer cancel()
					_ = s.deps.Accounts.ConfirmClaudeLogin(ctx, selection.ID)
				}
			}
		}
	}
	operation := "terminal"
	request := map[string]any{"action": "open", "cols": 100, "rows": 30, "workspace": "project", "shell": "powershell"}
	if kind != "shell" {
		operation = "cli"
		account := selection.GuestID
		if account == "" {
			account = "default"
		}
		request = map[string]any{
			"action":  "terminal",
			"profile": windowsCLIProfileID(s.profile()),
			"kind":    kind,
			"cols":    100,
			"rows":    30,
			"account": account,
			"subject": selection.Subject,
		}
		if kind == "claude" {
			parts, _ := core.MobileLaunchArgs(command, selection)
			if len(parts) == 2 && parts[0] == "ccs" {
				request["ccs_profile"] = parts[1]
			}
			payload, found, err := s.prepareTerminalConversation(workspace, selection, input.SharedID)
			if err != nil {
				return nil, err
			}
			conversation = found
			var value map[string]any
			if json.Unmarshal([]byte(payload), &value) != nil {
				return nil, errors.New("Claude 会话请求无效")
			}
			request["conversation"] = value
			if s.deps.Projects == nil {
				return nil, core.ErrTerminalNotReady
			}
			folders, err := s.deps.Projects.ProjectFolders(workspace)
			if err != nil {
				return nil, err
			}
			additional := []map[string]string{}
			for _, folder := range folders {
				if folder == workspace {
					continue
				}
				addID, _, addGrant, err := s.deps.Projects.WindowsProjectForHost(folder)
				if err != nil {
					return nil, err
				}
				additional = append(additional, map[string]string{"id": addID, "grant": addGrant})
			}
			request["additional_projects"] = additional
		}
	}
	if hasProject {
		request["project_id"], request["grant"] = projID, projGrant
	}
	if winRemote {
		operation = "headless-cli"
	}
	cmd, err := guestos.WindowsRelayCommand(s.lifetimeContext(), s.profile(), operation)
	if err != nil {
		return nil, err
	}
	if input.RequestContext != nil && !s.mobileAuthorized(input.RequestContext) {
		return nil, core.ErrMobileLocked
	}
	session, err := s.deps.Terminals.StartSessionWithPTY(
		cmd,
		workspace,
		input.Kind,
		selection,
		finished,
		func() (core.TerminalPTY, error) {
			return s.deps.Terminals.StartWindowsGuestTerminalRequest(cmd, request)
		},
	)
	if err == nil && conversation != nil {
		session.SetConversation(conversation.ID, conversation.Connection)
		s.mobileCLI.mu.Lock()
		conversation.TerminalID = session.ID()
		err = core.WritePrivate(mobileRecordPath(s.profile(), conversation.ID), conversation)
		s.mobileCLI.mu.Unlock()
		if err != nil {
			s.deps.Terminals.Remove(session.ID())
			return nil, err
		}
		s.prepareCLIConnection(session, conversation.ID)
		if s.deps.Accounts != nil {
			s.deps.Accounts.MonitorClaudeAccount(session, conversation.ID)
		}
	}
	if err == nil && kind == "claude" && selection.ID != "" && s.deps.Accounts != nil {
		s.deps.Accounts.NoteClaudeSelection(selection.ID, workspace)
	}
	return session, err
}
