package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Older phones created headless sessions. Reuse their CLI UUID only after the
// original provider binding has been checked, without sending a model request.
func (s *Service) promoteMobileConversation(ctx context.Context, id string) error {
	unlock, ok := s.tryLockOp()
	if !ok {
		return core.ErrTerminalBusy
	}
	defer unlock()
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	active := m.active[id] != nil
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if record.Terminal {
		return nil
	}
	if active || mobileRecordTurnActive(record) {
		return errors.New("会话仍在运行，请等待本轮完成后打开")
	}
	selection, launcher, _, err := s.prepareMobileLaunch(record)
	if err != nil {
		return err
	}
	if record.SingleTurn {
		return errors.New("此会话的原账号与上游无法验证，请核对原配置后新建会话")
	}
	config := ""
	if record.Resume {
		if s.deps.Guest == nil {
			return core.ErrTerminalNotReady
		}
		prefix, err := core.MobileLaunchArgs(launcher, selection)
		if err != nil {
			return err
		}
		args := s.mobileIdentityCommand(prefix, []string{"--cage-verify", "--setting-sources", "user", "--resume", record.CLIID})
		// Match the login environment and project of the original mobile turn.
		body := "exec 1>&3 3>&-; cd -- " + shellescape.Quote(s.cliWorkspace(record.Workspace)) + " && exec " + shellescape.QuoteCommand(args)
		command := "exec /bin/bash -c " + shellescape.Quote("exec 3>&1 1>&2; exec /bin/bash -lc "+shellescape.Quote(body))
		check, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		cmd := s.deps.Guest.SSHCommand(check, "-T", s.deps.Guest.SSHTarget(), "--", command)
		cmd.Stderr = io.Discard
		cmd.WaitDelay = 2 * time.Second
		out, err := cmd.Output()
		var result struct {
			Config string `json:"config"`
		}
		if err != nil || len(out) > 4096 || json.Unmarshal(out, &result) != nil || !strings.HasPrefix(result.Config, "/") {
			return errors.New("无法验证本会话原先使用的账号与上游，请检查原配置后重试")
		}
		config = result.Config
	}
	if !s.mobileAuthorized(ctx) {
		return core.ErrMobileLocked
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// Metadata operations can run while the guest verifies the identity.
	record, err = m.record(s.profile(), id)
	if err != nil {
		return err
	}
	if record.Archived || record.Deleted {
		return errors.New("此会话已归档或删除，请先恢复会话")
	}
	record.LegacyTurns = append([]core.MobileTurn(nil), record.Turns...)
	record.Terminal, record.Account, record.Launcher = true, selection, launcher
	record.GuestConfig, record.GuestWorkspace = config, s.cliWorkspace(record.Workspace)
	touchMobileRecord(record)
	return core.WritePrivate(mobileRecordPath(s.profile(), id), record)
}

// Preserve preflight failures that never reached the CLI transcript. Completed
// turns come from the original JSONL, with their mobile request IDs retained.
func adoptedMobileTurns(legacy, current []core.MobileTurn) []core.MobileTurn {
	if len(legacy) == 0 {
		return current
	}
	result := make([]core.MobileTurn, 0, len(legacy)+len(current))
	position := 0
	for _, old := range legacy {
		if position < len(current) && old.Prompt == current[position].Prompt {
			turn := current[position]
			turn.ID = old.ID
			result = append(result, turn)
			position++
		} else {
			result = append(result, old)
		}
	}
	return append(result, current[position:]...)
}
