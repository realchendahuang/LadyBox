package terminal

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// The remote adapter starts only a fixed home PowerShell in the paired ordinary
// account's AppContainer. It does not expose an administrative host terminal.
func (s *Service) createRemoteWindowsTerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	if input.Kind == "claude" || input.Kind == "claude-login" {
		if s.deps.Mobile == nil {
			return nil, errors.New("Windows CLI 服务不可用")
		}
		return s.deps.Mobile.CreateWindowsCLITerminal(input)
	}
	if (input.Kind != "" && input.Kind != "shell") || input.ClaudeAccountID != "" || input.SharedID != "" {
		return nil, errors.New("普通 PowerShell 终端不能指定 Claude 账号、会话或其他终端类型")
	}
	if s.closing() {
		return nil, core.ErrTerminalsClosed
	}
	if !s.ready() {
		return nil, core.ErrTerminalNotReady
	}
	if s.busy() {
		return nil, core.ErrTerminalBusy
	}
	if err := s.CanStart(); err != nil {
		return nil, err
	}
	if s.deps.Guest == nil {
		return nil, core.ErrTerminalStart
	}
	ctx, cancel := context.WithTimeout(s.lifetimeContext(), 10*time.Second)
	defer cancel()
	home, err := s.deps.Guest.WindowsStatusHome(ctx)
	if err != nil {
		return nil, err
	}
	if input.Workspace != "" && !strings.EqualFold(input.Workspace, home) {
		return nil, errors.New("Windows 云端目前仅开放沙箱工作目录，外部项目尚未授权")
	}
	cmd, err := guestos.WindowsRelayCommand(s.lifetimeContext(), s.profile(), "headless-terminal")
	if err != nil {
		return nil, err
	}
	if input.RequestContext != nil && s.deps.Mobile != nil && !s.deps.Mobile.MobileAuthorized(input.RequestContext) {
		return nil, core.ErrMobileLocked
	}
	return s.StartSessionWithPTY(cmd, home, "shell", core.ClaudeSelection{}, nil,
		func() (core.TerminalPTY, error) { return startWindowsGuestTerminal(cmd, 100, 30) })
}
