package accounts

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const defaultClaudeSwitchCooldown = 120 * time.Second

// ClaudeSwitchOption describes an eligible target account for mid-session handoff.
type ClaudeSwitchOption struct {
	ID           string `json:"id"`
	Label        string `json:"label"`
	SameExitRisk bool   `json:"same_exit_risk,omitempty"`
}

// SessionAccountResponse returns session account handoff status and eligible candidates.
type SessionAccountResponse struct {
	Session      core.MobileSession   `json:"session"`
	SourceID     string               `json:"source_id"`
	SwitchPolicy string               `json:"switch_policy"`
	Candidates   []ClaudeSwitchOption `json:"candidates"`
	Supported    bool                 `json:"supported"`
	ExitWarning  string               `json:"exit_warning,omitempty"`
}

func sameExitWarning(source, target *ClaudeAccount) string {
	if source == nil || target == nil {
		return ""
	}
	if source.BoundExitNode == "" || target.BoundExitNode == "" {
		return "源账号与目标账号未绑定独立出口节点，在同一出口 IP 下接续存在跨账号风控关联风险"
	}
	if source.BoundExitNode == target.BoundExitNode {
		return "源账号与目标账号绑定了同一出口节点（" + target.BoundExitNode + "），共用出口 IP 接续存在关联风险"
	}
	return ""
}

func validSwitchPolicy(policy string) bool {
	return policy == "ask" || policy == "allow" || policy == "wait"
}

// Explicit groups prevent a work transcript from silently moving to a personal
// identity. Empty groups never authorize a cross-account transfer.
func switchCandidates(list claudeAccountList, record *core.MobileRecord) []ClaudeSwitchOption {
	options := []ClaudeSwitchOption{}
	source := list.find(record.Account.ID)
	if source == nil || source.HandoffGroup == "" || source.guestID() != record.Account.GuestID || core.ClaudeIdentityHash(source.Email, source.Organization) != record.Account.Subject {
		return options
	}
	for _, a := range list.Accounts {
		_, available := a.headroom(time.Now())
		if a.ID != source.ID && a.Enabled && a.Status == "ready" && a.HandoffGroup == source.HandoffGroup && available {
			candidate := a
			options = append(options, ClaudeSwitchOption{
				ID:           a.ID,
				Label:        a.Label,
				SameExitRisk: sameExitWarning(source, &candidate) != "",
			})
		}
	}
	return options
}

func recordTurnActive(record *core.MobileRecord) bool {
	if len(record.Turns) == 0 {
		return false
	}
	status := record.Turns[len(record.Turns)-1].Status
	return status == "running" || status == "stopping" || status == "queued"
}

func recordSnapshot(record *core.MobileRecord) core.MobileSession {
	view := record.MobileSession
	view.AccountID = record.Account.ID
	if sw := record.Switch; sw != nil {
		view.AccountSwitch = &core.ClaudeSwitchView{
			ID:          sw.ID,
			Phase:       sw.Phase,
			TargetLabel: sw.TargetLabel,
			Error:       sw.Error,
			Warning:     sw.Warning,
		}
	}
	if !record.Terminal {
		view.Active = recordTurnActive(record)
	}
	view.MediaWorkingDir = record.GuestWorkspace
	view.TerminalAvailable = record.Terminal
	view.DesktopTerminalID = record.TerminalID
	if record.CustomTitle != "" {
		view.Title = record.CustomTitle
	}
	view.Turns = append([]core.MobileTurn{}, record.Turns...)
	return view
}

func (s *Service) mobileSessionAccount(c *gin.Context) {
	if s.deps.Mobile == nil {
		core.AbortError(c, http.StatusServiceUnavailable, "移动会话服务不可用")
		return
	}
	view, terminal, ok := s.deps.Mobile.AuthorizedMobileSessionRecord(c)
	if !ok {
		return
	}
	var input core.ClaudeSwitchInput
	if !core.ReadJSON(c, &input) {
		return
	}
	switch input.Action {
	case "switch":
		if !input.Confirm || !core.ValidMobileID(input.RequestID) || !core.ValidCLIUUID(input.SourceID) {
			core.AbortError(c, http.StatusBadRequest, "请确认本次账号接续并提供当前会话标识")
			return
		}
		if err := s.SwitchClaudeAccount(c.Request.Context(), view.ID, input, false); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
	case "cancel":
		if err := s.CancelClaudeSwitch(c.Request.Context(), view.ID, input.RequestID); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
	case "policy":
		if !validSwitchPolicy(input.Policy) {
			core.AbortError(c, http.StatusBadRequest, "切换授权无效")
			return
		}
		if !s.deps.Runtime.OpTryLock() {
			core.AbortError(c, http.StatusConflict, core.ErrTerminalBusy.Error())
			return
		}
		defer s.deps.Runtime.OpUnlock()
		if !s.deps.Mobile.MobileAuthorized(c.Request.Context()) {
			core.AbortError(c, http.StatusForbidden, core.ErrMobileLocked.Error())
			return
		}
		if err := s.deps.Mobile.SetMobileSwitchPolicy(view.ID, input.Policy); err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
	case "inspect":
	default:
		core.AbortError(c, http.StatusBadRequest, "未知账号操作")
		return
	}
	if terminal {
		if _, err := s.deps.Mobile.TerminalConversationView(c.Request.Context(), view.ID); err != nil && input.Action != "inspect" {
			core.AbortError(c, http.StatusServiceUnavailable, err.Error())
			return
		}
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	record, err := s.deps.Mobile.MobileRecord(view.ID)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if a := list.find(record.Account.ID); a != nil {
		record.AccountLabel = a.Label
	}
	snapshot := recordSnapshot(record)
	policy := record.SwitchPolicy
	if policy == "" {
		policy = list.Scheduling.SwitchPolicy
	}
	options := switchCandidates(list, record)
	supported := record.Terminal && record.Launcher == "claude" && record.Account.ID != ""
	exitWarning := evaluateSharedExitWarning(list.Accounts)
	reply := SessionAccountResponse{
		Session:      snapshot,
		SourceID:     record.CLIID,
		SwitchPolicy: policy,
		Candidates:   options,
		Supported:    supported,
		ExitWarning:  exitWarning,
	}
	c.JSON(http.StatusOK, reply)
}

// SwitchClaudeAccount hands off a conversation's transcript summary to another account.
func (s *Service) SwitchClaudeAccount(ctx context.Context, id string, input core.ClaudeSwitchInput, automatic bool) error {
	if s.deps.Mobile == nil || !s.deps.Runtime.OpTryLock() {
		return core.ErrTerminalBusy
	}
	defer s.deps.Runtime.OpUnlock()
	convLock := s.deps.Mobile.ConversationLocker()
	convLock.Lock()
	defer convLock.Unlock()
	if !s.deps.Mobile.MobileAuthorized(ctx) {
		return core.ErrMobileLocked
	}
	ready := s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing() && !s.deps.Runtime.IsGuestUpdateRequired() &&
		s.deps.Prefs != nil && s.deps.Prefs.ClaudeTerminalCommand() == "claude"
	if !ready {
		return core.ErrTerminalNotReady
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return err
	}
	record, err := s.deps.Mobile.MobileRecord(id)
	if err != nil {
		return err
	}
	if record.Archived || record.Deleted || !record.Terminal || record.Launcher != "claude" {
		return errors.New("此会话不能进行账号接续")
	}
	if sw := record.Switch; sw != nil && sw.ID == input.RequestID && sw.Phase == "completed" {
		return nil
	}
	if record.Switch != nil && record.Switch.Phase != "completed" && record.Switch.ID != input.RequestID {
		return errors.New("已有账号交接待恢复，请重试原操作")
	}
	if input.SourceID != record.CLIID && (record.Switch == nil || record.Switch.ID != input.RequestID || record.Switch.Source.CLIID != input.SourceID) {
		return errors.New("会话账号已变化，请刷新后确认")
	}
	if record.Switch == nil || record.Switch.ID != input.RequestID {
		s.state.mu.Lock()
		cooldown := s.state.switchCooldown
		if cooldown == 0 {
			cooldown = defaultClaudeSwitchCooldown
		}
		coolingDown := cooldown > 0 && !s.state.lastSwitchAt.IsZero() && time.Since(s.state.lastSwitchAt) < cooldown
		sourceExitIP := s.state.accountExitIP[record.Account.ID]
		s.state.mu.Unlock()
		if coolingDown {
			return errors.New("账号接续处于防风控冷却保护期，请稍等片刻后再切换")
		}
		if automatic {
			policy := record.SwitchPolicy
			if policy == "" {
				policy = list.Scheduling.SwitchPolicy
			}
			a := list.find(record.Account.ID)
			if policy != "allow" || record.AccountFailure != "rate_limit" || a == nil {
				return errors.New("当前会话需要手动确认切换")
			}
			if _, available := a.headroom(time.Now()); available {
				return errors.New("尚未确认订阅额度耗尽，保留原账号")
			}
		}
		found := false
		for _, option := range switchCandidates(list, record) {
			if option.ID == input.Target {
				found = true
			}
		}
		if !found {
			return errors.New("目标账号不可用，请将允许接续的账号设置为同一分组并检查额度")
		}
		a := list.find(input.Target)
		sourceAccount := list.find(record.Account.ID)
		if bindErr := s.claudeExitBindingError(a); bindErr != nil {
			return bindErr
		}
		liveIP := ""
		if s.deps.Safety != nil {
			liveIP = s.deps.Safety.CurrentExitIP()
		}
		sameLiveIP := liveIP != "" && (sourceExitIP == "" || sourceExitIP == liveIP)
		if automatic {
			if warning := sameExitWarning(sourceAccount, a); warning != "" {
				return errors.New("自动账号接续已阻止：" + warning)
			}
			if sameLiveIP {
				return errors.New("自动账号接续已阻止：当前公网出口 IP 未变更，禁止在同一出口 IP 下自动换号接力")
			}
		}
		switchWarning := sameExitWarning(sourceAccount, a)
		if switchWarning == "" && sameLiveIP {
			switchWarning = "当前公网出口 IP 与原账号会话一致，同一出口 IP 下换号存在跨账号风控关联风险"
		}
		if !automatic && switchWarning != "" && !input.AcknowledgeSameExit {
			return errors.New("手动账号接续已阻止：" + switchWarning + "；如确认承担连坐风险，请先勾选风险确认后再继续")
		}
		selection := core.ClaudeSelection{ID: a.ID, GuestID: a.guestID(), Subject: core.ClaudeIdentityHash(a.Email, a.Organization)}
		// Check the official CLI identity before stopping any existing work.
		status, probeErr := s.probeClaude(ctx, selection.GuestID)
		if probeErr != nil || snapshotSubject(status) != selection.Subject {
			return errors.New("无法确认目标账号登录，请先检查账号状态")
		}
		if s.claudeExitBindingError(sourceAccount) == nil {
			sourceStatus, sourceErr := s.probeClaude(ctx, record.Account.GuestID)
			if sourceErr != nil || snapshotSubject(sourceStatus) != record.Account.Subject {
				return errors.New("原账号身份已改变，请先检查原会话登录")
			}
		}
		record.Switch = &core.ClaudeAccountSwitch{
			ID:          input.RequestID,
			Phase:       "preparing",
			Source:      core.ClaudeExecution{CLIID: record.CLIID, Account: record.Account, Config: record.GuestConfig},
			Target:      selection,
			TargetLabel: a.Label,
			TargetID:    uuid.NewString(),
			Connection:  record.Connection,
			Warning:     switchWarning,
			Continue:    input.Continue,
		}
		if err := s.deps.Mobile.SaveMobileRecordSwitch(record); err != nil {
			return err
		}
	}
	sw := record.Switch
	fail := func(err error) error { sw.Error = err.Error(); _ = s.deps.Mobile.SaveMobileRecordSwitch(record); return err }
	win := s.deps.Runtime.WindowsProfile() != nil
	if sw.Phase == "preparing" {
		// Authorization can be revoked or the target identity can change while
		// an interrupted preparation is waiting for a retry.
		target := list.find(sw.Target.ID)
		eligible := false
		for _, option := range switchCandidates(list, record) {
			eligible = eligible || option.ID == sw.Target.ID
		}
		if !eligible || target == nil || target.guestID() != sw.Target.GuestID || core.ClaudeIdentityHash(target.Email, target.Organization) != sw.Target.Subject {
			return fail(errors.New("目标账号或接续分组已变化，请取消本次交接后重新选择"))
		}
		status, err := s.probeClaude(ctx, sw.Target.GuestID)
		if err != nil || snapshotSubject(status) != sw.Target.Subject {
			return fail(errors.New("目标账号登录已变化，请取消交接后检查账号"))
		}
		var result struct {
			Transcript string `json:"transcript"`
			Error      string `json:"error"`
		}
		if sw.Source.Config == "" || sw.Connection == "" {
			return fail(errors.New("原会话连接尚未就绪，请先打开原会话"))
		}
		query := map[string]any{"cli_id": sw.Source.CLIID, "config": sw.Source.Config, "connection": sw.Connection, "workspace": record.GuestWorkspace, "target_cli_id": sw.TargetID, "switch_id": sw.ID}
		if err := s.deps.Mobile.WindowsConversationInput(record, query); err != nil {
			return fail(err)
		}
		err = s.deps.Mobile.RunCLIChannel(ctx, "account-switch", query, &result)
		if err != nil {
			return fail(err)
		}
		if result.Error != "" {
			return fail(errors.New(result.Error))
		}
		validSummary := (strings.HasPrefix(result.Transcript, "/") || (win && core.WindowsCLIAbsolutePath(result.Transcript))) &&
			(strings.HasSuffix(result.Transcript, "/context-summary.md") || strings.HasSuffix(result.Transcript, `\context-summary.md`))
		if !validSummary {
			return fail(errors.New("原会话历史摘要未确认，未启动目标账号"))
		}
		if s.deps.Terminals != nil {
			if old := s.deps.Terminals.GetTerminal(record.TerminalID); old != nil {
				s.deps.Terminals.Remove(old.ID())
			}
		}
		if len(record.Turns) > 0 {
			record.LegacyTurns = append([]core.MobileTurn(nil), record.Turns...)
		}
		record.Executions = append(record.Executions, sw.Source)
		record.CLIID, record.Account, record.AccountLabel = sw.TargetID, sw.Target, sw.TargetLabel
		record.GuestConfig, record.Connection, record.TerminalID = "", "", ""
		record.Resume, record.TerminalRunning, record.Active = false, false, false
		record.ResumeTranscript = result.Transcript
		record.AccountFailure = ""
		sw.Phase, sw.Error = "prepared", ""
		s.state.mu.Lock()
		s.state.lastSwitchAt = time.Now()
		s.state.mu.Unlock()
		if err := s.deps.Mobile.SaveMobileRecordSwitch(record); err != nil {
			return err
		}
	}
	if sw.Phase == "prepared" {
		// Treat a previous launch with unknown HTTP outcome as owned until its
		// PTY or the guest registry proves otherwise.
		var state struct {
			Running bool `json:"running"`
		}
		query := map[string]any{"cli_id": record.CLIID, "config": record.GuestConfig, "account": record.Account.GuestID}
		if err := s.deps.Mobile.WindowsConversationInput(record, query); err != nil {
			return fail(err)
		}
		if err := s.deps.Mobile.RunCLIChannel(ctx, "active", query, &state); err != nil {
			return fail(err)
		}
		if state.Running {
			sw.Phase = "starting"
			return s.deps.Mobile.SaveMobileRecordSwitch(record)
		}
		status, err := s.probeClaude(ctx, record.Account.GuestID)
		if err != nil || snapshotSubject(status) != record.Account.Subject {
			return fail(errors.New("目标账号身份无法确认，保留待恢复历史"))
		}
		if s.deps.Terminals == nil {
			return fail(errors.New("终端服务不可用"))
		}
		_, err = s.deps.Terminals.CreateTerminalLocked(core.TerminalRequest{
			Workspace:      record.Workspace,
			Kind:           "claude",
			SharedID:       id,
			RequestContext: ctx,
		})
		if err != nil {
			return fail(err)
		}
		// A launched process may outlive the HTTP request. Never launch it again
		// while its published PTY or guest registry can still own this execution.
		latest, loadErr := s.deps.Mobile.MobileRecord(id)
		if loadErr != nil {
			return loadErr
		}
		record = latest
		record.Switch.Phase = "starting"
		if err := s.deps.Mobile.SaveMobileRecordSwitch(record); err != nil {
			return err
		}
	}
	return nil
}

// CancelClaudeSwitch aborts an unstarted preparation phase of a session account handoff.
func (s *Service) CancelClaudeSwitch(ctx context.Context, id, requestID string) error {
	if s.deps.Mobile == nil || !s.deps.Runtime.OpTryLock() {
		return core.ErrTerminalBusy
	}
	defer s.deps.Runtime.OpUnlock()
	convLock := s.deps.Mobile.ConversationLocker()
	convLock.Lock()
	defer convLock.Unlock()
	if !s.deps.Mobile.MobileAuthorized(ctx) {
		return core.ErrMobileLocked
	}
	record, err := s.deps.Mobile.MobileRecord(id)
	if err != nil {
		return err
	}
	if record.Switch == nil {
		return nil
	}
	sw := record.Switch
	if sw.ID != requestID || sw.Phase != "preparing" {
		return errors.New("目标账号已接管历史，请在当前会话继续")
	}
	var response struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	query := map[string]any{"cli_id": sw.Source.CLIID, "connection": sw.Connection, "switch_id": sw.ID}
	if err := s.deps.Mobile.WindowsConversationInput(record, query); err != nil {
		return err
	}
	if err := s.deps.Mobile.RunCLIChannel(ctx, "account-switch-cancel", query, &response); err != nil {
		return err
	}
	if !response.OK {
		return errors.New(response.Error)
	}
	record.Switch = nil
	return s.deps.Mobile.SaveMobileRecordSwitch(record)
}

// MonitorClaudeAccount polls a running terminal's conversation for rate-limit handoffs.
func (s *Service) MonitorClaudeAccount(terminal core.TerminalHandle, id string) {
	if terminal == nil {
		return
	}
	epoch := s.lifetimeContext()
	s.spawnBackground(epoch, func(ctx context.Context) {
		var lastUsageCheck time.Time
		var rateLimitObservedAt time.Time
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-terminal.Done():
				return
			case <-ticker.C:
			}
			attempt, finish := context.WithCancel(ctx)
			if s.deps.Mobile == nil {
				finish()
				continue
			}
			view, viewErr := s.deps.Mobile.TerminalConversationView(attempt, id)
			if viewErr != nil || view.AccountFailure != "rate_limit" {
				rateLimitObservedAt = time.Time{}
				finish()
				continue
			}
			if rateLimitObservedAt.IsZero() {
				rateLimitObservedAt = time.Now()
			}
			s.state.mu.Lock()
			cooldown := s.state.switchCooldown
			if cooldown == 0 {
				cooldown = defaultClaudeSwitchCooldown
			}
			s.state.mu.Unlock()
			if cooldown > 0 && time.Since(rateLimitObservedAt) < cooldown {
				finish()
				continue
			}
			s.maybeSwitchClaudeAccount(attempt, id, &lastUsageCheck)
			finish()
		}
	})
}

// MaybeSwitchClaudeAccount checks and initiates an eligible automatic account handoff.
func (s *Service) MaybeSwitchClaudeAccount(ctx context.Context, id string, lastUsageCheck *time.Time) {
	s.maybeSwitchClaudeAccount(ctx, id, lastUsageCheck)
}

func (s *Service) maybeSwitchClaudeAccount(ctx context.Context, id string, lastUsageCheck *time.Time) {
	if s.deps.Mobile == nil {
		return
	}
	view, err := s.deps.Mobile.TerminalConversationView(ctx, id)
	if err != nil || view.AccountFailure != "rate_limit" || view.SwitchPolicy != "allow" || view.AccountSwitch != nil && view.AccountSwitch.Phase != "completed" {
		return
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return
	}
	record, err := s.deps.Mobile.MobileRecord(id)
	if err != nil {
		return
	}
	options := switchCandidates(list, record)
	if len(options) == 0 {
		return
	}
	// One bounded quota refresh on the failure path.
	if time.Since(*lastUsageCheck) >= claudeUsageInterval {
		*lastUsageCheck = time.Now()
		_ = s.refreshClaudeUsage(ctx, ClaudeAccountInput{Action: "refresh", ID: record.Account.ID})
	}
	candidates := claudeAccountList{Scheduling: list.Scheduling}
	for _, a := range list.Accounts {
		for _, option := range options {
			if option.ID == a.ID {
				candidates.Accounts = append(candidates.Accounts, a)
			}
		}
	}
	active := map[string]int{}
	for k, v := range s.deps.Mobile.AccountActiveCounts() {
		active[k] = v
	}
	logins := make(map[string]bool)
	if s.deps.Terminals != nil {
		for _, terminal := range s.deps.Terminals.TerminalSnapshots() {
			if terminal["closed"] == true {
				continue
			}
			account, _ := terminal["claude_account_id"].(string)
			if terminal["kind"] == "claude-login" {
				logins[account] = true
			} else {
				active[account]++
			}
		}
	}
	s.state.mu.Lock()
	last := s.state.lastPick
	s.state.mu.Unlock()
	target := pickClaudeAccount(candidates, active, logins, last, "", time.Now())
	if target == "" {
		return
	}
	_ = s.SwitchClaudeAccount(ctx, id, core.ClaudeSwitchInput{
		RequestID: uuid.NewString(),
		SourceID:  record.CLIID,
		Target:    target,
		Continue:  true,
	}, true)
}
