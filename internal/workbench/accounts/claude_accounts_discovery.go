package accounts

import (
	"context"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ClaudeDetected describes an unregistered subscription signed into the default guest profile.
// The guest default directory is one mutable login slot. Every identity joined
// from it has its own registry ID, participation setting, and quota history.
type ClaudeDetected struct {
	Identity       string            `json:"identity"`
	Email          string            `json:"email"`
	Organization   string            `json:"organization,omitempty"`
	Plan           string            `json:"plan,omitempty"`
	Quota          *core.ClaudeQuota `json:"quota,omitempty"`
	CheckedAt      int64             `json:"checked_at"`
	UsageStatus    string            `json:"usage_status,omitempty"`
	UsageCheckedAt int64             `json:"usage_checked_at,omitempty"`
	UsageChecking  bool              `json:"usage_checking,omitempty"`
}

// ClaudeExitNodeOption lists an available proxy exit node for binding an account.
type ClaudeExitNodeOption struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ClaudePanel is the full account management view returned by /api/claude-accounts.
type ClaudePanel struct {
	Scheduling             ClaudeScheduling       `json:"scheduling"`
	UsagePanelRunning      bool                   `json:"usage_panel_running"`
	UsageUnavailableReason string                 `json:"usage_unavailable_reason,omitempty"`
	Accounts               []ClaudeAccount        `json:"accounts"`
	PendingLogin           string                 `json:"pending_login,omitempty"`
	Detected               *ClaudeDetected        `json:"detected,omitempty"`
	DetectionStatus        string                 `json:"detection_status"`
	DetectionError         string                 `json:"detection_error,omitempty"`
	LoginNotice            string                 `json:"login_notice,omitempty"`
	SharedExitWarning      string                 `json:"shared_exit_warning,omitempty"`
	ExitNodes              []ClaudeExitNodeOption `json:"exit_nodes,omitempty"`
	ActiveExitNode         string                 `json:"active_exit_node,omitempty"`
	ActiveBrowserAccount   string                 `json:"active_browser_account,omitempty"`
	ExitAlerts             []core.ExitLedgerAlert `json:"exit_alerts,omitempty"`
}

func (s *Service) probeClaude(ctx context.Context, guestID string) (core.ClaudeGuestSnapshot, error) {
	if probe := s.state.probe; probe != nil {
		return probe(ctx, guestID)
	}
	if s.deps.Terminals != nil {
		return s.deps.Terminals.ReadClaudeGuestSnapshot(ctx, guestID)
	}
	return core.ClaudeGuestSnapshot{}, errors.New("终端服务不可用")
}

func (list claudeAccountList) bySubject(subject string) *ClaudeAccount {
	if subject == "" {
		return nil
	}
	for i := range list.Accounts {
		a := &list.Accounts[i]
		if a.Email != "" && core.ClaudeIdentityHash(a.Email, a.Organization) == subject {
			return a
		}
	}
	return nil
}

// Panel reads coalesce for 60 seconds. A join or a launch verifies the
// identity again. The timeout covers both waiting for a probe and running it.
func (s *Service) inspectClaudeDefault(parent context.Context, force bool) (core.ClaudeGuestSnapshot, time.Time, error) {
	var empty core.ClaudeGuestSnapshot
	epoch := s.lifetimeContext()
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	stop := context.AfterFunc(epoch, cancel)
	defer func() { stop(); cancel() }()
	m := &s.state
	m.mu.Lock()
	if m.defaultGate == nil {
		m.defaultGate = make(chan struct{}, 1)
	}
	gate := m.defaultGate
	m.mu.Unlock()
	select {
	case gate <- struct{}{}:
		defer func() { <-gate }()
	case <-ctx.Done():
		return empty, time.Time{}, errors.New("默认登录检查未完成，请重试")
	}
	m.mu.Lock()
	listCheck, loadCheckErr := s.loadClaudeAccounts()
	if loadCheckErr == nil {
		if bindErr := s.defaultAccountBindingError(listCheck); bindErr != nil {
			m.mu.Unlock()
			return empty, time.Time{}, bindErr
		}
	}
	if !force && time.Since(m.defaultChecked) < 60*time.Second {
		reading, checked, err := m.defaultReading, m.defaultChecked, m.defaultError
		m.mu.Unlock()
		return reading, checked, err
	}
	m.mu.Unlock()
	reading, err := s.probeClaude(ctx, "default")
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if ctx.Err() != nil || epoch.Err() != nil || err != nil {
		reading = empty
		err = errors.New("暂时无法读取环境的默认登录，请确认 Claude Code 和环境组件可用后重试")
	} else {
		list, loadErr := s.loadClaudeAccounts()
		if loadErr != nil {
			err = loadErr
		} else {
			if subject := snapshotSubject(reading); subject != "" && list.bySubject(subject) == nil {
				m.rememberDetected(subject, reading, now)
			}
			changed := false
			for i := range list.Accounts {
				a := &list.Accounts[i]
				if a.Source != "default" {
					continue
				}
				if err = list.observe(a.ID, reading, now); err != nil {
					break
				}
				changed = true
			}
			if changed && err == nil {
				err = s.saveClaudeAccounts(list)
			}
		}
	}
	m.defaultReading, m.defaultChecked, m.defaultError = reading, now, err
	if epoch.Err() != nil || parent.Err() != nil {
		m.defaultChecked = time.Time{}
	}
	return reading, now, err
}

// Keep a small, process-local history for unjoined identities. Switching the
// default login cannot expose another identity's readings or erase a recent
// observation when the same user returns to the default directory.
func (m *claudeAccountManager) rememberDetected(subject string, reading core.ClaudeGuestSnapshot, now time.Time) {
	if m.detectedUsage == nil {
		m.detectedUsage = make(map[string]*ClaudeAccount)
	}
	a := m.detectedUsage[subject]
	if a == nil {
		if len(m.detectedUsage) >= 16 {
			oldest := ""
			for key, entry := range m.detectedUsage {
				if oldest == "" || entry.CheckedAt < m.detectedUsage[oldest].CheckedAt {
					oldest = key
				}
			}
			delete(m.detectedUsage, oldest)
		}
		a = &ClaudeAccount{Email: snapshotEmail(reading), Organization: reading.Organization}
		m.detectedUsage[subject] = a
	}
	a.CheckedAt = now.Unix()
	a.mergeQuota(reading.Quota, now)
}

func (s *Service) joinClaudeDefault(ctx context.Context, expected string) error {
	reading, now, err := s.inspectClaudeDefault(ctx, true)
	if err != nil {
		return err
	}
	if expected == "" || expected != snapshotSubject(reading) {
		return errors.New("环境中的登录身份已经变化，请刷新后确认要加入的账号")
	}
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	// Another completed discovery may have already observed a new identity.
	if snapshotSubject(m.defaultReading) != expected || m.defaultError != nil || ctx.Err() != nil {
		return errors.New("默认登录状态已变化，请刷新后重试")
	}
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return err
	}
	if list.bySubject(expected) != nil {
		return nil
	}
	id := core.RandomToken()[:24]
	list.Accounts = append(list.Accounts, ClaudeAccount{ID: id, Source: "default", Label: snapshotEmail(reading), Enabled: true})
	if err := list.observe(id, reading, now); err != nil {
		return err
	}
	if cached := m.detectedUsage[expected]; cached != nil {
		a := list.find(id)
		a.mergeQuota(cached.Quota, now)
		a.UsageCheckedAt, a.UsageStatus = cached.UsageCheckedAt, cached.UsageStatus
	}
	return s.saveClaudeAccounts(list)
}

func (s *Service) claudePanelView(ctx context.Context) (ClaudePanel, claudeAccountList, error) {
	ready := s.deps.Runtime != nil && s.deps.Runtime.IsReady()
	update := s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
	view := ClaudePanel{Accounts: []ClaudeAccount{}, DetectionStatus: "offline"}
	if unavailable := s.usageAvailability(); unavailable != nil {
		view.UsageUnavailableReason = unavailable.Error()
	}
	var reading core.ClaudeGuestSnapshot
	var checked time.Time
	detectionStatus := "offline"
	detectionError := ""
	if update {
		detectionStatus = "update_required"
		detectionError = "请同步环境组件后再检测普通终端的登录"
	} else if ready {
		var err error
		reading, checked, err = s.inspectClaudeDefault(ctx, false)
		if err != nil {
			detectionStatus, detectionError = "unavailable", err.Error()
		} else if snapshotSubject(reading) == "" {
			detectionStatus = "signed_out"
		} else {
			detectionStatus = "ready"
		}
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	m.mu.Unlock()
	if err != nil {
		view.DetectionStatus, view.DetectionError = detectionStatus, detectionError
		return view, list, err
	}
	if ready && !update && len(list.PendingGuestRemovals) > 0 {
		_ = s.FlushPendingGuestRemovals(ctx)
	}
	if ready && !update && list.PendingLogin != "" && !s.claudeLoginActive(list.PendingLogin) {
		_ = s.recoverClaudePending(ctx, list.PendingLogin, false)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err = s.loadClaudeAccounts()
	if err != nil {
		view.DetectionStatus, view.DetectionError = detectionStatus, detectionError
		return view, list, err
	}
	view = s.buildPanelFromState(list, reading, checked.Unix(), detectionStatus, detectionError, m.loginNotice, m.panelRunning)
	return view, list, nil
}

func (s *Service) buildPanelFromState(list claudeAccountList, reading core.ClaudeGuestSnapshot, checkedUnix int64, detectionStatus, detectionError, notice string, panelRunning bool) ClaudePanel {
	m := &s.state
	accounts := make([]ClaudeAccount, len(list.Accounts))
	copy(accounts, list.Accounts)
	view := ClaudePanel{
		Accounts:          accounts,
		PendingLogin:      list.PendingLogin,
		Scheduling:        list.Scheduling,
		UsagePanelRunning: panelRunning,
		DetectionStatus:   detectionStatus,
		DetectionError:    detectionError,
		LoginNotice:       notice,
	}
	if unavailable := s.usageAvailabilityLocked(); unavailable != nil {
		view.UsageUnavailableReason = unavailable.Error()
	}
	if subject := snapshotSubject(reading); view.DetectionStatus == "ready" && list.bySubject(subject) == nil {
		view.Detected = &ClaudeDetected{
			Identity:     subject,
			Email:        snapshotEmail(reading),
			Organization: strings.TrimSpace(reading.Organization),
			Plan:         reading.Plan,
			Quota:        reading.Quota,
			CheckedAt:    checkedUnix,
		}
	}
	for i := range view.Accounts {
		a := &view.Accounts[i]
		a.UsageChecking = m.usageActive[core.ClaudeIdentityHash(a.Email, a.Organization)] != nil
	}
	view.SharedExitWarning = evaluateSharedExitWarning(view.Accounts, s.profileDir())
	if m.activeBrowserAccount != "" {
		view.ActiveBrowserAccount = m.activeBrowserAccount
	} else {
		view.ActiveBrowserAccount = "default"
	}
	ledgerView := s.buildExitLedgerViewLocked(list, time.Now())
	if len(ledgerView.Alerts) > 0 {
		view.ExitAlerts = ledgerView.Alerts
	}
	if profile := s.profileDir(); profile != "" {
		if proxyStore, proxyErr := managedproxy.Load(profile); proxyErr == nil {
			view.ActiveExitNode = proxyStore.Selected
			for _, src := range proxyStore.Sources {
				for _, node := range src.Nodes {
					view.ExitNodes = append(view.ExitNodes, ClaudeExitNodeOption{ID: node.ID, Name: node.Name})
				}
			}
		}
	}
	if d := view.Detected; d != nil {
		if stored := m.detectedUsage[d.Identity]; stored != nil {
			d.Quota, d.UsageCheckedAt, d.UsageStatus = stored.Quota, stored.UsageCheckedAt, stored.UsageStatus
		}
		d.UsageChecking = m.usageActive[d.Identity] != nil
	}
	return view
}

func resolveBoundExitDisplay(profileDir, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if profileDir != "" {
		if p, err := managedproxy.Load(profileDir); err == nil {
			if node, ok := p.FindByIDOrName(trimmed); ok && strings.TrimSpace(node.Name) != "" {
				return node.Name
			}
		}
	}
	return trimmed
}

func evaluateSharedExitWarning(accounts []ClaudeAccount, profileDir ...string) string {
	var pdir string
	if len(profileDir) > 0 {
		pdir = profileDir[0]
	}
	readyCount := 0
	unboundCount := 0
	seenExit := map[string]int{}
	displayByKey := map[string]string{}
	for _, a := range accounts {
		if !a.Enabled || a.Banned || a.Archived || a.Status != "ready" {
			continue
		}
		readyCount++
		key := normalizeBoundExitKey(pdir, a.BoundExitNode)
		if key == "" {
			unboundCount++
		} else {
			seenExit[key]++
			if displayByKey[key] == "" {
				displayByKey[key] = resolveBoundExitDisplay(pdir, a.BoundExitNode)
			}
		}
	}
	if readyCount < 2 {
		return ""
	}
	if unboundCount > 0 {
		return "当前有多个启用的 Claude 账号未绑定独立出口节点，共用同一隔离环境出口 IP 与设备环境存在跨账号关联风险。"
	}
	keys := make([]string, 0, len(seenExit))
	for k := range seenExit {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if seenExit[key] > 1 {
			node := displayByKey[key]
			return "多个启用的 Claude 账号绑定了同一出口节点（" + node + "），共用出口 IP 存在跨账号关联风险。"
		}
	}
	return ""
}
