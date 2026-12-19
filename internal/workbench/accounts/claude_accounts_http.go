package accounts

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var errClaudeAccessLost = errors.New("LadyBox 已锁定，请先解锁")

type badRequestError struct {
	err error
}

func (e badRequestError) Error() string { return e.err.Error() }
func (e badRequestError) Unwrap() error { return e.err }

func badRequest(msg string) error {
	return badRequestError{err: errors.New(msg)}
}

func isLikelyChineseUserMessage(msg string) bool {
	if msg == "" {
		return false
	}
	for _, noise := range []string{"exit status", "ssh:", "dial tcp", "dial unix", "EOF", "broken pipe", "connection refused", "context deadline", "context canceled"} {
		if strings.Contains(strings.ToLower(msg), strings.ToLower(noise)) {
			return false
		}
	}
	for _, r := range msg {
		if r >= 0x4E00 && r <= 0x9FFF {
			return true
		}
	}
	return false
}

func userFacingError(prefix string, err error) error {
	if err == nil {
		return errors.New(prefix)
	}
	msg := strings.TrimSpace(err.Error())
	if isLikelyChineseUserMessage(msg) {
		return errors.New(prefix + "：" + msg)
	}
	return errors.New(prefix + "，请确认隔离环境与代理状态后重试")
}

// ClaudeAccountInput carries account panel mutation parameters.
type ClaudeAccountInput struct {
	Action        string            `json:"action"`
	Identity      string            `json:"identity"`
	ID            string            `json:"id"`
	Label         string            `json:"label"`
	Enabled       *bool             `json:"enabled"`
	BoundExitNode *string           `json:"bound_exit_node"`
	Scheduling    *ClaudeScheduling `json:"scheduling"`
	Order         []string          `json:"order"`
}

func (s *Service) listClaudeAccounts(c *gin.Context) {
	if c.Query("panel") == "visible" {
		m := &s.state
		m.mu.Lock()
		if m.panelRunning {
			m.panelUntil = time.Now().Add(claudePanelLease)
		}
		m.mu.Unlock()
	}
	view, list, err := s.claudePanelView(c.Request.Context())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	s.publishPanel(view)
	c.JSON(http.StatusOK, view)
	s.pollClaudeAccounts(list)
}

func (s *Service) mutateClaudeAccounts(c *gin.Context) {
	var input ClaudeAccountInput
	if !core.ReadJSON(c, &input) {
		return
	}
	var err error
	switch input.Action {
	case "join":
		err = s.joinClaudeDefault(c.Request.Context(), input.Identity)
	case "cancel":
		_, err = s.cancelClaudeDraft(c.Request.Context(), input.ID)
	case "usage_panel":
		view, list, viewErr := s.claudePanelView(c.Request.Context())
		if viewErr != nil {
			core.RequestError(c, s.logger, viewErr)
			return
		}
		s.startClaudePanelUsage(list, view.Detected)
		m := &s.state
		m.mu.Lock()
		view.UsagePanelRunning = m.panelRunning
		m.mu.Unlock()
		s.publishPanel(view)
		c.JSON(http.StatusOK, view)
		return
	case "refresh", "refresh_default":
		err = s.refreshClaudeUsage(c.Request.Context(), input)
	case "update", "scheduling":
		s.deps.Runtime.OpLocker().Lock()
		defer s.deps.Runtime.OpLocker().Unlock()
		m := &s.state
		m.mu.Lock()
		list, loadErr := s.loadClaudeAccounts()
		err = loadErr
		if err == nil && input.Action == "scheduling" {
			if input.Scheduling == nil || !input.Scheduling.valid() {
				err = badRequest("请选择有效的调度模式")
			} else {
				list.Scheduling = *input.Scheduling
			}
			if err == nil && input.Order != nil {
				if len(input.Order) != len(list.Accounts) {
					err = errors.New("账号列表已变化，请刷新后排序")
				} else {
					ordered := make([]ClaudeAccount, 0, len(input.Order))
					seen := map[string]bool{}
					for _, id := range input.Order {
						if seen[id] {
							err = badRequest("账号顺序包含重复项")
							break
						}
						a := list.find(id)
						if a == nil {
							err = errors.New("账号顺序无效，列表可能已变化，请刷新后重试")
							break
						}
						seen[id] = true
						ordered = append(ordered, *a)
					}
					if err == nil {
						list.Accounts = ordered
					}
				}
			}
		} else if err == nil {
			err = list.change(input, s.profileDir())
		}
		if err == nil {
			err = s.saveClaudeAccounts(list)
		}
		m.mu.Unlock()
		if err == nil && input.Action == "update" && (input.BoundExitNode != nil || input.Enabled != nil) {
			_, _ = s.SyncConcurrentAccountExits(c.Request.Context())
		}
	case "mark_banned", "unmark_banned", "archive", "restore", "remove":
		err = s.mutateAccountLifecycle(c.Request.Context(), input.Action, input.ID)
		if err == nil {
			_, _ = s.SyncConcurrentAccountExits(c.Request.Context())
		}
	case "atomic_switch":
		err = s.atomicSwitchAccount(c.Request.Context(), input.ID)
	case "prepare_login":
		err = s.prepareWorkspaceLogin(c.Request.Context(), input.ID)
	default:
		err = badRequest("未知 Claude 账号操作")
	}
	if err != nil {
		var badReq badRequestError
		if errors.As(err, &badReq) {
			core.AbortError(c, http.StatusBadRequest, err.Error())
			return
		}
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	s.listClaudeAccounts(c)
}

// prepareWorkspaceLogin ensures a target Claude account slot exists and atomically
// switches guest ws-ide + browser onto it so the user can sign in directly inside code-server.
func (s *Service) prepareWorkspaceLogin(ctx context.Context, requestedID string) error {
	targetID := strings.TrimSpace(requestedID)
	if targetID == "" {
		m := &s.state
		m.mu.Lock()
		list, err := s.loadClaudeAccounts()
		if err != nil {
			m.mu.Unlock()
			return err
		}
		if len(list.Accounts) == 0 && strings.TrimSpace(m.defaultReading.Email) == "" {
			m.mu.Unlock()
			return s.atomicSwitchAccount(ctx, "default")
		}
		// Reuse an existing pending draft if one already exists; otherwise create a fresh managed slot.
		for i := range list.Accounts {
			if list.Accounts[i].Source == "managed" && list.Accounts[i].Status == "pending" && list.Accounts[i].Email == "" && !list.Accounts[i].Archived && !list.Accounts[i].Banned {
				targetID = list.Accounts[i].ID
				break
			}
		}
		if targetID == "" {
			targetID = core.RandomToken()[:24]
			list.Accounts = append(list.Accounts, ClaudeAccount{
				ID:      targetID,
				Label:   "新账号",
				Source:  "managed",
				Status:  "pending",
				Enabled: true,
			})
			if saveErr := s.saveClaudeAccounts(list); saveErr != nil {
				m.mu.Unlock()
				return saveErr
			}
		}
		m.mu.Unlock()
	}
	return s.atomicSwitchAccount(ctx, targetID)
}

// Terminal admission holds op through publication. Cancellation must not
// remove a draft between selecting the login profile and publishing its PTY.
func (s *Service) cancelClaudeDraft(ctx context.Context, id string) (claudeAccountList, error) {
	if !core.ValidClaudeID(id) {
		return claudeAccountList{}, errors.New("未找到待撤销的账号")
	}
	if !s.deps.Runtime.OpTryLock() {
		return claudeAccountList{}, errors.New("环境正在处理其他操作，请稍后重试")
	}
	defer s.deps.Runtime.OpUnlock()
	if ctx == nil {
		ctx = s.lifetimeContext()
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return list, err
	}
	a := list.find(id)
	if a == nil {
		m.mu.Unlock()
		return list, nil
	}
	if a.Email != "" {
		m.mu.Unlock()
		return list, errors.New("已绑定的账号可以暂停参与分配，不能撤销添加")
	}
	if m.refreshing[id] != nil {
		m.mu.Unlock()
		return list, errors.New("账号状态检查尚未结束，请稍后重试")
	}
	if s.deps.Terminals != nil {
		for _, session := range s.deps.Terminals.TerminalSnapshots() {
			if session["claude_account_id"] == id && session["closed"] == false {
				m.mu.Unlock()
				return list, errors.New("请先结束该账号的登录或工作终端，再撤销添加")
			}
		}
	}
	removedSource := a.Source
	removedGuestID := a.guestID()
	wasActiveBrowser := removedGuestID != "" && removedGuestID != "default" && m.activeBrowserAccount == removedGuestID
	list.Accounts = slices.DeleteFunc(list.Accounts, func(a ClaudeAccount) bool { return a.ID == id })
	err = s.saveClaudeAccounts(list)
	if err == nil {
		delete(m.attempted, id)
		delete(m.accountExitIP, id)
		if m.lastPick == id {
			m.lastPick = ""
		}
		for ws, pick := range m.recent {
			if pick.id == id {
				delete(m.recent, ws)
			}
		}
		if wasActiveBrowser {
			m.activeBrowserAccount = "default"
		}
		s.removeAccountFromLedgerLocked(id, removedGuestID, a.Banned, list.Accounts, time.Now())
	}
	m.mu.Unlock()
	if err != nil {
		return list, err
	}

	if removedSource != "default" && core.ValidClaudeID(removedGuestID) {
		if hb := s.hostBrowser(); hb != nil {
			if wasActiveBrowser {
				switchCtx, switchCancel := context.WithTimeout(ctx, 8*time.Second)
				_ = hb.SwitchHostAccount(switchCtx, "default")
				switchCancel()
			}
			cleanHostCtx, cleanHostCancel := context.WithTimeout(ctx, 8*time.Second)
			if cleanErr := hb.CleanupHostAccount(cleanHostCtx, removedGuestID); cleanErr != nil {
				s.logger.Warn("cleanup cancelled draft host browser partition failed", "guest_id", removedGuestID, "err", cleanErr)
			}
			cleanHostCancel()
		}
		if s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
			if s.deps.IDEAccountSwitcher != nil && (s.ideActiveAccountID() == id || s.ideActiveAccountID() == removedGuestID) {
				_ = s.deps.IDEAccountSwitcher(ctx, "default")
			}
			if _, cleanErr := s.cleanupRemovedAccountGuestDirs(ctx, removedGuestID); cleanErr != nil {
				s.logger.Warn("cleanup cancelled draft guest dirs failed", "guest_id", removedGuestID, "err", cleanErr)
			}
		}
	}
	return list, nil
}

func (s *Service) claudeLoginActive(id string) bool {
	if s.deps.Terminals == nil {
		return false
	}
	for _, session := range s.deps.Terminals.TerminalSnapshots() {
		if session["kind"] == "claude-login" && session["claude_account_id"] == id && session["closed"] == false {
			return true
		}
	}
	return false
}

func (s *Service) recoverClaudePending(ctx context.Context, id string, force bool) error {
	m := &s.state
	m.mu.Lock()
	recent := time.Since(m.attempted[id]) < time.Minute
	m.mu.Unlock()
	if !force && recent {
		return nil
	}
	return s.refreshClaudeAccount(ctx, id)
}

func (s *Service) pollClaudeAccounts(list claudeAccountList) {
	ready := s.deps.Runtime != nil && s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing()
	epoch := s.lifetimeContext()
	if epoch.Err() != nil || !ready || (len(list.Accounts) == 0 && list.PendingLogin == "") {
		return
	}
	now := time.Now()
	m := &s.state
	m.mu.Lock()
	if m.panelRunning || len(m.usageActive) > 0 || len(m.refreshing) > 0 {
		m.mu.Unlock()
		return
	}
	id := ""
	var oldest time.Time
	for _, a := range list.Accounts {
		attempt := m.attempted[a.ID]
		candidate := a
		if m.usageActive[core.ClaudeIdentityHash(a.Email, a.Organization)] == nil && a.Source != "default" && a.Enabled && !a.Banned && !a.Archived && s.claudeExitBindingError(&candidate) == nil && now.Sub(attempt) >= claudeUsageIntervalFor(a.ID) && (id == "" || attempt.Before(oldest)) {
			id, oldest = a.ID, attempt
		}
	}
	if pending := list.PendingLogin; pending != "" && !s.claudeLoginActive(pending) {
		at := m.attempted[pending]
		if now.Sub(at) >= time.Minute && (id == "" || at.Before(oldest)) {
			id = pending
		}
	}
	if id == "" {
		m.mu.Unlock()
		return
	}
	guestID := id
	if a := list.find(id); a != nil {
		guestID = a.guestID()
	}
	call := m.claim(id)
	m.mu.Unlock()
	if !s.spawnBackground(epoch, func(ctx context.Context) {
		s.runClaudeRefresh(ctx, id, guestID, call, false)
	}) {
		m.finish(id, call, errClaudeAccessLost)
	}
}

func (m *claudeAccountManager) claim(id string) *claudeRefresh {
	if m.refreshing == nil {
		m.refreshing = make(map[string]*claudeRefresh)
		m.attempted = make(map[string]time.Time)
	}
	m.attempted[id] = time.Now()
	call := &claudeRefresh{done: make(chan struct{})}
	m.refreshing[id] = call
	return call
}

func (m *claudeAccountManager) finish(id string, call *claudeRefresh, err error) {
	m.finishRefresh(id, call, err, false)
}

func (m *claudeAccountManager) finishRefresh(id string, call *claudeRefresh, err error, clearBackoff bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if errors.Is(err, errClaudeAccessLost) || clearBackoff {
		delete(m.attempted, id)
	}
	delete(m.refreshing, id)
	call.err = err
	close(call.done)
}

// ConfirmClaudeLogin finalizes a CLI login terminal's account enrollment or recovery.
func (s *Service) ConfirmClaudeLogin(ctx context.Context, id string) error {
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return err
	}
	for _, a := range list.Accounts {
		if a.ProfileID == id && id != "" {
			id = a.ID
			break
		}
	}
	prior := m.refreshing[id]
	m.mu.Unlock()
	if prior != nil {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-prior.done:
		}
	}
	return s.refreshClaude(ctx, id, true)
}

func (s *Service) refreshClaudeAccount(ctx context.Context, id string) error {
	return s.refreshClaude(ctx, id, false)
}

func (s *Service) refreshClaude(ctx context.Context, id string, finished bool) error {
	m := &s.state
	m.mu.Lock()
	if call := m.refreshing[id]; call != nil {
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-call.done:
			return call.err
		}
	}
	list, err := s.loadClaudeAccounts()
	if err == nil {
		if a := list.find(id); a != nil && a.Source == "default" {
			m.mu.Unlock()
			_, _, err := s.inspectClaudeDefault(ctx, true)
			return err
		}
	}
	if err == nil && list.find(id) == nil && (id == "" || list.PendingLogin != id) {
		err = errors.New("未找到 Claude 账号")
	}
	if err != nil {
		m.mu.Unlock()
		return err
	}
	guestID := id
	if a := list.find(id); a != nil {
		if bindErr := s.claudeExitBindingError(a); bindErr != nil {
			m.mu.Unlock()
			return bindErr
		}
		guestID = a.guestID()
	}
	call := m.claim(id)
	m.mu.Unlock()
	s.runClaudeRefresh(ctx, id, guestID, call, finished)
	return call.err
}

func (s *Service) runClaudeRefresh(parent context.Context, id, guestID string, call *claudeRefresh, finished bool) {
	m := &s.state
	var err error
	var notice string
	var updated bool
	var abandonedPendingID string
	defer func() {
		if abandonedPendingID != "" {
			if hb := s.hostBrowser(); hb != nil {
				cleanCtx, cleanCancel := context.WithTimeout(context.WithoutCancel(parent), 8*time.Second)
				_ = hb.CleanupHostAccount(cleanCtx, abandonedPendingID)
				cleanCancel()
			}
		}
		// ConfirmClaudeLogin (finished == true) failures must not enter the 1-minute poll backoff.
		m.finishRefresh(id, call, err, finished && err != nil)
		if updated {
			s.publishSnapshot()
		}
	}()
	epoch := s.lifetimeContext()
	if epoch.Err() != nil {
		err = errClaudeAccessLost
		return
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	stop := context.AfterFunc(epoch, cancel)
	defer func() { stop(); cancel() }()
	reading, probeErr := s.probeClaude(ctx, guestID)
	if epoch.Err() != nil {
		err = errClaudeAccessLost
		return
	}
	if probeErr != nil {
		err = errors.New("无法读取账号状态，请确认环境已启动并检查 Claude Code")
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if epoch.Err() != nil {
		err = errClaudeAccessLost
		return
	}
	if ctx.Err() != nil {
		err = errors.New("账号状态检查已取消")
		return
	}
	list, err := s.loadClaudeAccounts()
	if err == nil {
		if id != "" && id == list.PendingLogin {
			switch {
			case snapshotSubject(reading) != "":
				if existing := list.bySubject(snapshotSubject(reading)); existing != nil {
					if existing.Source == "default" {
						// Keep the identity and terminal labels stable while future
						// sessions use this independently authenticated directory.
						existing.Source, existing.ProfileID = "managed", id
						err = list.observe(existing.ID, reading, time.Now())
						notice = "已为已有账号绑定独立登录，保留原备注和参与设置"
					} else {
						// Rebinding ProfileID would strand conversations pinned to
						// the old directory. Recover its missing login in the guest.
						recovered, recoveryErr := s.recoverClaudeLogin(ctx, existing.ID, existing.guestID(), id, snapshotSubject(reading))
						if epoch.Err() != nil {
							err = errClaudeAccessLost
							return
						}
						if ctx.Err() != nil {
							err = errors.New("账号状态检查已取消")
							return
						}
						if recoveryErr == nil && snapshotSubject(recovered) == snapshotSubject(reading) {
							err = list.observe(existing.ID, recovered, time.Now())
							notice = "已恢复已有账号的登录，保留原目录、会话和参与设置"
						} else {
							notice = "此身份已在账号列表中，本次登录未更新原账号。请先等待该账号的手机任务结束，并关闭仍使用它的终端，再从原账号卡片重新登录。"
						}
					}
				} else {
					list.Accounts = append(list.Accounts, ClaudeAccount{ID: id, Source: "managed", Label: snapshotEmail(reading), Enabled: true})
					err = list.observe(id, reading, time.Now())
					notice = "已将登录成功的 Claude 账号加入自动分配"
				}
				list.PendingLogin = ""
				if list.findByIDOrGuestID(id) == nil && core.ValidClaudeID(id) {
					abandonedPendingID = id
				}
			case finished:
				notice = "本次登录未完成，没有添加账号"
				// A new attempt may already be entering this guest profile.
				// Keep its ID unless terminal admission is certainly idle.
				if s.deps.Runtime.OpTryLock() {
					if !s.claudeLoginActive(id) {
						list.PendingLogin = ""
						if list.findByIDOrGuestID(id) == nil && core.ValidClaudeID(id) {
							abandonedPendingID = id
						}
					}
					s.deps.Runtime.OpUnlock()
				}
			}
		} else {
			err = list.observe(id, reading, time.Now())
		}
	}
	if err == nil {
		err = s.saveClaudeAccounts(list)
		if err == nil {
			updated = true
			if notice != "" {
				m.loginNotice = notice
			}
		}
	}
}

func (s *Service) recoverClaudeLogin(ctx context.Context, accountID, target, source, subject string) (core.ClaudeGuestSnapshot, error) {
	// Refresh holds the account lock. TryLock preserves terminal admission's
	// op -> account lock order and keeps the original login exclusion in force.
	if !s.deps.Runtime.OpTryLock() {
		return core.ClaudeGuestSnapshot{}, core.ErrTerminalBusy
	}
	defer s.deps.Runtime.OpUnlock()
	if s.deps.Mobile != nil && s.deps.Mobile.AccountActiveCounts()[accountID] > 0 {
		return core.ClaudeGuestSnapshot{}, errors.New("请先结束该账号正在执行的移动 CLI 轮次，再重新登录")
	}
	if s.deps.Terminals != nil {
		if login, err := s.deps.Terminals.ExistingClaudeLogin(accountID, true); err != nil {
			return core.ClaudeGuestSnapshot{}, err
		} else if login != nil {
			return core.ClaudeGuestSnapshot{}, errors.New("请先完成原账号的登录")
		}
	}
	if recover := s.state.recoverLogin; recover != nil {
		return recover(ctx, target, source, subject)
	}
	if !core.ValidClaudeID(target) || !core.ValidClaudeID(source) || len(subject) != 64 || strings.Trim(subject, "0123456789abcdef") != "" {
		return core.ClaudeGuestSnapshot{}, errors.New("Claude 登录恢复参数无效")
	}
	return s.readClaudeGuestReport(ctx, target, "exec /usr/local/bin/ws-cli-account recover-login "+target+" "+source+" "+subject)
}
