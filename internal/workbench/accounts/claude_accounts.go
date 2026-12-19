package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/mail"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ClaudeAccount stores public metadata and observed quotas for a registered account.
// Only public status fields enter this registry; the official CLI owns auth in the VM.
type ClaudeAccount struct {
	ID             string            `json:"id"`
	Label          string            `json:"label"`
	Source         string            `json:"source"`
	ProfileID      string            `json:"profile_id,omitempty"`
	Enabled        bool              `json:"enabled"`
	Status         string            `json:"status"`
	Email          string            `json:"email,omitempty"`
	Organization   string            `json:"organization,omitempty"`
	Plan           string            `json:"plan,omitempty"`
	BoundExitNode  string            `json:"bound_exit_node,omitempty"`
	Banned         bool              `json:"banned,omitempty"`
	BannedAt       int64             `json:"banned_at,omitempty"`
	Archived       bool              `json:"archived,omitempty"`
	ArchivedAt     int64             `json:"archived_at,omitempty"`
	Quota          *core.ClaudeQuota `json:"quota,omitempty"`
	CheckedAt      int64             `json:"checked_at,omitempty"`
	UsageStatus    string            `json:"usage_status,omitempty"`
	UsageCheckedAt int64             `json:"usage_checked_at,omitempty"`
	UsageChecking  bool              `json:"usage_checking,omitempty"`
}

// ClaudeAccountList stores configured Claude accounts and scheduling policy in claude-accounts.json.
type ClaudeAccountList = claudeAccountList

type claudeAccountList struct {
	Accounts             []ClaudeAccount  `json:"accounts"`
	PendingLogin         string           `json:"pending_login,omitempty"`
	PendingGuestRemovals []string         `json:"pending_guest_removals,omitempty"`
	Scheduling           ClaudeScheduling `json:"scheduling"`
}

// ClaudeScheduling controls account allocation order for new sessions.
type ClaudeScheduling struct {
	Mode string `json:"mode"`
}

func (p ClaudeScheduling) defaults() ClaudeScheduling {
	if p.Mode == "" {
		p.Mode = "balanced"
	}
	return p
}

func (p ClaudeScheduling) valid() bool {
	return p.Mode == "balanced" || p.Mode == "sequential"
}

type claudeAccountManager struct {
	usageProbe           func(context.Context, string, string) (core.ClaudeGuestSnapshot, error)
	usageActive          map[string]*claudeUsageCall
	panelRunning         bool
	panelUntil           time.Time
	detectedUsage        map[string]*ClaudeAccount
	defaultGate          chan struct{}
	loginNotice          string
	defaultChecked       time.Time
	defaultReading       core.ClaudeGuestSnapshot
	defaultError         error
	probe                func(context.Context, string) (core.ClaudeGuestSnapshot, error)
	recoverLogin         func(context.Context, string, string, string) (core.ClaudeGuestSnapshot, error)
	mu                   sync.Mutex
	lastPick             string
	activeBrowserAccount string
	accountExitIP        map[string]string
	recent               map[string]claudeProjectPick
	refreshing           map[string]*claudeRefresh
	attempted            map[string]time.Time
}

type claudeRefresh struct {
	done chan struct{}
	err  error
}

func defaultClaudeAccountList() claudeAccountList {
	return claudeAccountList{Accounts: []ClaudeAccount{}, Scheduling: (ClaudeScheduling{}).defaults()}
}

const maxClaudeAccountsFileSize = 4 << 20

func quarantineCorruptAccountsJSON(path string, expected os.FileInfo) (string, error) {
	return cage.QuarantineCorruptJSONFile(path, expected)
}

func normalizePendingGuestRemovals(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, id := range raw {
		trimmed := strings.TrimSpace(id)
		if !core.ValidClaudeID(trimmed) || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *Service) loadClaudeAccounts() (claudeAccountList, error) {
	profile := s.profileDir()
	path := filepath.Join(profile, "claude-accounts.json")
	for attempt := 0; attempt < 2; attempt++ {
		list := defaultClaudeAccountList()
		lstatInfo, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return list, nil
		}
		if err != nil {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		if err := host.CheckPrivateFile(path); err != nil {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		f, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			return list, nil
		}
		if err != nil {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		openInfo, statErr := f.Stat()
		if statErr != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
			_ = f.Close()
			if attempt == 0 {
				continue
			}
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		data, readErr := io.ReadAll(io.LimitReader(f, maxClaudeAccountsFileSize+1))
		_ = f.Close()
		if readErr != nil || len(data) > maxClaudeAccountsFileSize {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		empty := len(bytes.TrimSpace(data)) == 0
		var unmarshalErr error
		if !empty {
			unmarshalErr = json.Unmarshal(data, &list)
		}
		if empty || (unmarshalErr != nil && cage.IsCorruptJSON(unmarshalErr)) {
			backup, qErr := quarantineCorruptAccountsJSON(path, openInfo)
			if qErr != nil && !errors.Is(qErr, os.ErrNotExist) {
				return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
			}
			if backup == "" && attempt == 0 {
				if _, checkErr := os.Lstat(path); checkErr == nil {
					continue
				}
			}
			if backup != "" && s.logger != nil {
				s.logger.Warn("quarantined corrupt claude-accounts.json, falling back to default empty state",
					"backup", filepath.Base(backup))
			}
			return defaultClaudeAccountList(), nil
		}
		if unmarshalErr != nil {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		if list.Accounts == nil {
			return list, errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
		}
		list.PendingGuestRemovals = normalizePendingGuestRemovals(list.PendingGuestRemovals)
		list.Scheduling = list.Scheduling.defaults()
		if !list.Scheduling.valid() {
			return list, errors.New("Claude 调度设置无效，请检查配置文件")
		}
		ids := make(map[string]bool)
		profiles := make(map[string]bool)
		for i := range list.Accounts {
			a := &list.Accounts[i]
			if a.Source == "" {
				a.Source = "managed"
			}
			if !core.ValidClaudeID(a.ID) || ids[a.ID] || a.Source != "managed" && a.Source != "default" || a.Source == "default" && (a.Email == "" || a.ProfileID != "") || a.ProfileID != "" && !core.ValidClaudeID(a.ProfileID) || len(a.BoundExitNode) > 128 || strings.IndexFunc(a.BoundExitNode, unicode.IsControl) >= 0 {
				return list, errors.New("Claude 账号文件含无效或重复的记录，请从备份恢复")
			}
			ids[a.ID] = true
			if a.Source == "managed" {
				if profiles[a.guestID()] {
					return list, errors.New("多个账号引用了同一个独立登录目录，请从备份恢复")
				}
				profiles[a.guestID()] = true
			}
		}
		if list.PendingLogin != "" && (!core.ValidClaudeID(list.PendingLogin) || ids[list.PendingLogin] || profiles[list.PendingLogin]) {
			return list, errors.New("Claude 登录记录损坏，请恢复备份")
		}
		return list, nil
	}
	return defaultClaudeAccountList(), errors.New("Claude 账号文件无法读取，请检查配置目录或恢复备份")
}

// SaveClaudeAccounts persists list to claude-accounts.json.
func (s *Service) SaveClaudeAccounts(list ClaudeAccountList) error { return s.saveClaudeAccounts(list) }

// SetProbeForTest replaces the guest Claude probe callback during integration tests.
func (s *Service) SetProbeForTest(fn func(context.Context, string) (core.ClaudeGuestSnapshot, error)) {
	s.state.mu.Lock()
	s.state.probe = fn
	s.state.mu.Unlock()
}

func (s *Service) saveClaudeAccounts(list claudeAccountList) error {
	if list.Accounts == nil {
		list.Accounts = []ClaudeAccount{}
	}
	if err := core.WritePrivate(filepath.Join(s.profileDir(), "claude-accounts.json"), list); err != nil {
		return errors.New("Claude 账号设置未保存，请检查配置目录权限和磁盘空间")
	}
	return nil
}

func (a ClaudeAccount) guestID() string {
	if a.Source == "default" {
		return "default"
	}
	if a.ProfileID != "" {
		return a.ProfileID
	}
	return a.ID
}

func (list claudeAccountList) find(id string) *ClaudeAccount {
	for i := range list.Accounts {
		if list.Accounts[i].ID == id {
			return &list.Accounts[i]
		}
	}
	return nil
}

func (list claudeAccountList) findByIDOrGuestID(id string) *ClaudeAccount {
	if a := list.find(id); a != nil {
		return a
	}
	if id == "" || id == "default" {
		return nil
	}
	for i := range list.Accounts {
		if list.Accounts[i].guestID() == id {
			return &list.Accounts[i]
		}
	}
	return nil
}

func validClaudeLabel(label string) bool {
	return label != "" && utf8.RuneCountInString(label) <= 64 && strings.IndexFunc(label, unicode.IsControl) < 0
}

func normalizeBoundExitKey(profileDir, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if profileDir != "" {
		if p, err := managedproxy.Load(profileDir); err == nil {
			if node, ok := p.FindByIDOrName(trimmed); ok {
				return "id:" + node.ID
			}
		}
	}
	return "raw:" + strings.ToLower(trimmed)
}

func (list *claudeAccountList) change(input ClaudeAccountInput, profileDir ...string) error {
	label := strings.TrimSpace(input.Label)
	if input.Action != "update" {
		return badRequest("未知 Claude 账号操作")
	}
	a := list.find(input.ID)
	if a == nil {
		return errors.New("未找到 Claude 账号，请刷新面板")
	}
	next := *a
	if input.Label != "" {
		if !validClaudeLabel(label) && (label == "" || label != a.Email) {
			return badRequest("备注最多 64 个字符，不能含控制字符")
		}
		next.Label = label
	}
	if input.Enabled != nil {
		if *input.Enabled && next.Banned {
			return errors.New("该账号已标记封禁，请先解除封禁状态后再启用")
		}
		if *input.Enabled && next.Archived {
			return errors.New("该账号已归档，请先恢复后再启用")
		}
		next.Enabled = *input.Enabled
	}
	if input.BoundExitNode != nil {
		exitNode := strings.TrimSpace(*input.BoundExitNode)
		if len(exitNode) > 128 || strings.IndexFunc(exitNode, unicode.IsControl) >= 0 {
			return badRequest("绑定出口节点最多 128 字节，不能含控制字符")
		}
		next.BoundExitNode = exitNode
	}
	if next.Enabled && next.BoundExitNode != "" {
		var pdir string
		if len(profileDir) > 0 {
			pdir = profileDir[0]
		}
		targetKey := normalizeBoundExitKey(pdir, next.BoundExitNode)
		for _, other := range list.Accounts {
			if other.ID == next.ID || !other.Enabled || other.Banned || other.Archived || strings.TrimSpace(other.BoundExitNode) == "" {
				continue
			}
			if normalizeBoundExitKey(pdir, other.BoundExitNode) == targetKey {
				otherLabel := other.Label
				if otherLabel == "" {
					otherLabel = other.Email
				}
				if otherLabel == "" {
					otherLabel = other.ID[:8]
				}
				return fmt.Errorf("出口节点 %q 已绑定到启用中的账号 %q；为防多账号共享同一出口 IP 连坐，请为每个启用账号分配独立出口节点", next.BoundExitNode, otherLabel)
			}
		}
	}
	*a = next
	return nil
}

func snapshotEmail(r core.ClaudeGuestSnapshot) string {
	email := strings.ToLower(strings.TrimSpace(r.Email))
	mailbox, err := mail.ParseAddress(email)
	if !r.LoggedIn || err != nil || mailbox.Address != email {
		return ""
	}
	return email
}

func snapshotSubject(r core.ClaudeGuestSnapshot) string {
	if email := snapshotEmail(r); email != "" {
		return core.ClaudeIdentityHash(email, r.Organization)
	}
	return ""
}

func validClaudeWindow(w *core.ClaudeWindow) bool {
	return w != nil && !math.IsNaN(w.UsedPercentage) && w.UsedPercentage >= 0 && w.UsedPercentage <= 100 && w.ResetsAt >= 0
}

// A missing reading cannot invalidate an existing reading, or make an old
// reading fresh. Never attach a previous identity's quota to a new identity.
func (list claudeAccountList) observe(id string, observed core.ClaudeGuestSnapshot, now time.Time) error {
	a := list.find(id)
	if a == nil {
		return errors.New("未找到 Claude 账号")
	}
	a.CheckedAt = now.Unix()
	email := snapshotEmail(observed)
	if email == "" {
		a.Status = "signed_out"
		return nil
	}
	organization := strings.TrimSpace(observed.Organization)
	if a.Email != "" && (!strings.EqualFold(a.Email, email) || a.Organization != organization) {
		a.Status = "changed"
		return nil
	}
	for _, other := range list.Accounts {
		if other.ID != id && strings.EqualFold(other.Email, email) && other.Organization == organization {
			a.Status = "duplicate"
			return nil
		}
	}
	a.Status, a.Email, a.Organization, a.Plan = "ready", email, organization, observed.Plan
	a.mergeQuota(observed.Quota, now)
	return nil
}

func (a *ClaudeAccount) mergeQuota(q *core.ClaudeQuota, now time.Time) bool {
	if q == nil || q.ObservedAt <= 0 || q.ObservedAt > now.Unix() {
		return false
	}
	next := core.ClaudeQuota{}
	if a.Quota != nil {
		next = *a.Quota
	}
	merge := func(old, reading *core.ClaudeWindow) *core.ClaudeWindow {
		if !validClaudeWindow(reading) {
			return old
		}
		window := *reading
		if window.ObservedAt == 0 {
			window.ObservedAt = q.ObservedAt
		}
		if window.ObservedAt < 0 || window.ObservedAt > q.ObservedAt || old != nil && old.ObservedAt > window.ObservedAt {
			return old
		}
		if old != nil && window == *old {
			return old
		}
		return &window
	}
	next.FiveHour = merge(next.FiveHour, q.FiveHour)
	next.SevenDay = merge(next.SevenDay, q.SevenDay)
	if next.FiveHour == nil && next.SevenDay == nil || a.Quota != nil && next == *a.Quota {
		return false
	}
	next.ObservedAt = max(next.ObservedAt, q.ObservedAt)
	a.Quota = &next
	return true
}

// A fully used window still blocks new sessions until its actual reset, even
// if the snapshot is stale. An expired or unreported window stays unknown.
func (a ClaudeAccount) headroom(now time.Time) (float64, bool) {
	if a.Quota == nil {
		return -1, true
	}
	least := -1.0
	for _, w := range []*core.ClaudeWindow{a.Quota.FiveHour, a.Quota.SevenDay} {
		if !validClaudeWindow(w) || w.ResetsAt > 0 && w.ResetsAt <= now.Unix() {
			continue
		}
		fresh := now.Sub(time.Unix(w.ObservedAt, 0)) <= core.ClaudeQuotaFresh
		if w.UsedPercentage >= 100 && (w.ResetsAt > now.Unix() || fresh) {
			return 0, false
		}
		if fresh {
			remaining := 100 - w.UsedPercentage
			if least < 0 || remaining < least {
				least = remaining
			}
		}
	}
	return least, true
}

// SelectClaudeAccount chooses an eligible subscription or reserves a login profile.
// Callers must hold Runtime.OpLocker() across the call (e.g. terminal.CreateTerminal,
// mobile.promoteMobileConversation) because quota-exhaustion auto-failover may invoke
// ExitSwitcher, browser profile switching, and IDE sync under that operation lock.
func (s *Service) SelectClaudeAccount(requestedID string, login bool, workspace string) (core.ClaudeSelection, error) {
	var empty core.ClaudeSelection
	if !login && requestedID != "" && requestedID != "auto" {
		return empty, errors.New("Claude 终端会自动分配账号")
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err == nil && len(list.PendingGuestRemovals) > 0 && s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
		m.mu.Unlock()
		_ = s.FlushPendingGuestRemovals(s.lifetimeContext())
		m.mu.Lock()
		list, err = s.loadClaudeAccounts()
	}
	if err == nil && list.PendingLogin != "" && requestedID == "" && !s.claudeLoginActive(list.PendingLogin) {
		m.mu.Unlock()
		// Restore a successful login from before a controller restart
		// before a new login could write into the same guest directory.
		if probeErr := s.recoverClaudePending(s.lifetimeContext(), list.PendingLogin, login); login && probeErr != nil {
			return empty, probeErr
		}
		m.mu.Lock()
		list, err = s.loadClaudeAccounts()
	}
	if err == nil && login {
		if requestedID == "" {
			if list.PendingLogin == "" {
				list.PendingLogin = core.RandomToken()[:24]
				m.loginNotice = ""
				err = s.saveClaudeAccounts(list)
			}
			requestedID = list.PendingLogin
		} else if a := list.find(requestedID); a == nil || a.Source != "managed" {
			err = errors.New("请在普通终端管理环境的默认登录")
		}
	}
	m.mu.Unlock()
	if err != nil {
		return empty, err
	}
	if login {
		guestID := requestedID
		boundNode := ""
		accountKey := requestedID
		if a := list.find(requestedID); a != nil {
			if a.Banned {
				return empty, errors.New("该账号已标记封禁，请先解除封禁状态后再重新登录")
			}
			if a.Archived {
				return empty, errors.New("该账号已归档，请先恢复后再重新登录")
			}
			if bindErr := s.claudeExitBindingError(a); bindErr != nil {
				return empty, bindErr
			}
			guestID = a.guestID()
			boundNode = strings.TrimSpace(a.BoundExitNode)
			accountKey = a.ID
		}
		m.mu.Lock()
		targetIP, targetCountry := s.targetAccountExitMetaLocked(list, accountKey, boundNode)
		preflightErr := s.preflightAccountExitSafetyLocked(list, accountKey, targetIP, targetCountry, time.Now())
		m.mu.Unlock()
		if preflightErr != nil {
			return empty, preflightErr
		}
		return core.ClaudeSelection{ID: requestedID, GuestID: guestID}, nil
	}
	if len(list.Accounts) == 0 {
		return empty, nil
	}
	sel, err := s.allocateClaudeAccount(list, workspace, s.readClaudeGuestQuotas)
	if err != nil || sel.ID == "" {
		return sel, err
	}
	m.mu.Lock()
	var selBound string
	if a := list.find(sel.ID); a != nil {
		selBound = strings.TrimSpace(a.BoundExitNode)
	}
	targetIP, targetCountry := s.targetAccountExitMetaLocked(list, sel.ID, selBound)
	preflightErr := s.preflightAccountExitSafetyLocked(list, sel.ID, targetIP, targetCountry, time.Now())
	m.mu.Unlock()
	if preflightErr != nil {
		return empty, preflightErr
	}
	return sel, nil
}

// SelectTerminalClaudeAccount selects the Claude account binding for a terminal launch.
// Callers must hold Runtime.OpLocker() across the call.
func (s *Service) SelectTerminalClaudeAccount(command, requested string, login bool, workspace string) (core.ClaudeSelection, error) {
	parts, valid := core.MobileLaunchArgs(command, core.ClaudeSelection{})
	if !login && valid == nil && len(parts) == 2 && parts[0] == "ccs" {
		if requested != "" && requested != "auto" {
			return core.ClaudeSelection{}, errors.New("CCS 使用自己的配置，不能指定 LadyBox 账号")
		}
		return core.ClaudeSelection{}, nil
	}
	return s.SelectClaudeAccount(requested, login, workspace)
}

// DefaultManagedShellAccount picks a ready managed account for an interactive managed shell.
func (s *Service) DefaultManagedShellAccount(workspace string) core.ClaudeSelection {
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := s.loadClaudeAccounts()
	if err != nil || len(list.Accounts) == 0 {
		return core.ClaudeSelection{}
	}
	eligible := func(a *ClaudeAccount) bool {
		return a != nil && a.Source == "managed" && a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" && a.Email != "" && s.claudeExitBindingError(a) == nil
	}
	if workspace != "" {
		if recent, ok := m.recent[workspace]; ok {
			if a := list.find(recent.id); eligible(a) {
				return core.ClaudeSelection{ID: a.ID, GuestID: a.guestID(), Subject: core.ClaudeIdentityHash(a.Email, a.Organization)}
			}
		}
	}
	if m.lastPick != "" {
		if a := list.find(m.lastPick); eligible(a) {
			return core.ClaudeSelection{ID: a.ID, GuestID: a.guestID(), Subject: core.ClaudeIdentityHash(a.Email, a.Organization)}
		}
	}
	for i := range list.Accounts {
		candidate := &list.Accounts[i]
		if eligible(candidate) {
			return core.ClaudeSelection{ID: candidate.ID, GuestID: candidate.guestID(), Subject: core.ClaudeIdentityHash(candidate.Email, candidate.Organization)}
		}
	}
	return core.ClaudeSelection{}
}

func (s *Service) validateBoundExitNodeAvailable(boundNode string) error {
	bound := strings.TrimSpace(boundNode)
	if bound == "" {
		return nil
	}
	p, err := managedproxy.Load(s.profileDir())
	if err != nil {
		return errors.New("无法读取当前代理配置，未切换账号（当前外网保持不变）")
	}
	if _, known := p.FindByIDOrName(bound); !known {
		return fmt.Errorf("目标账号绑定的出口节点 %q 已不存在于当前代理订阅中，请重新绑定后再切号（当前外网未受影响）", bound)
	}
	return nil
}

func (s *Service) claudeExitBindingError(a *ClaudeAccount) error {
	if s == nil || a == nil {
		return nil
	}
	bound := strings.TrimSpace(a.BoundExitNode)
	if bound == "" {
		return nil
	}
	label := a.Label
	if label == "" {
		label = a.Email
	}
	p, err := managedproxy.Load(s.profileDir())
	if err != nil {
		return fmt.Errorf("账号 %q 已绑定出口节点 %q，但代理配置无法读取，拒绝在未知出口上操作", label, bound)
	}
	if p.Selected == "" {
		return fmt.Errorf("账号 %q 已绑定出口节点 %q，但当前未选择活动出口节点，请先在「设置 → 网络与代理」中选择对应节点", label, bound)
	}
	selected, ok := p.Find(p.Selected)
	if !ok {
		return fmt.Errorf("账号 %q 已绑定出口节点 %q，但当前活动出口节点状态无效，请重新应用代理节点", label, bound)
	}
	target, known := p.FindByIDOrName(bound)
	if !known {
		return fmt.Errorf("账号 %q 已绑定出口节点 %q，但当前订阅中已找不到该节点，请重新绑定后再操作", label, bound)
	}
	if target.ID != selected.ID {
		if s.hasActiveConcurrentExit(a.ID, target.ID) {
			return nil
		}
		return fmt.Errorf("账号 %q 已绑定出口节点 %q，但当前活动出口节点为 %q；请先切换到对应节点后再操作，避免同一出口 IP 触发关联风险", label, target.Name, selected.Name)
	}
	return nil
}

// ClaudeExitBindingErrorByID checks whether account id (matching either account ID
// or guest ProfileID) can launch on the active exit node.
func (s *Service) ClaudeExitBindingErrorByID(id string) error {
	if s == nil || id == "" {
		return nil
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return err
	}
	return s.claudeExitBindingError(list.findByIDOrGuestID(id))
}

// ResolveActiveGuestAccount resolves id (either "default", account ID, or adopted guest ProfileID)
// to its canonical guest profile ID, verifying the account exists, is neither banned nor archived,
// and satisfies its bound exit-node policy.
func (s *Service) ResolveActiveGuestAccount(id string) (string, error) {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" || trimmed == "default" {
		if err := s.DefaultAccountBindingError(); err != nil {
			return "", err
		}
		s.state.mu.Lock()
		list, listErr := s.loadClaudeAccounts()
		if listErr == nil {
			acctKey := "default"
			boundNode := ""
			for i := range list.Accounts {
				if list.Accounts[i].Source == "default" && !list.Accounts[i].Archived && !list.Accounts[i].Banned {
					acctKey = list.Accounts[i].ID
					boundNode = strings.TrimSpace(list.Accounts[i].BoundExitNode)
					break
				}
			}
			targetIP, targetCountry := s.targetAccountExitMetaLocked(list, acctKey, boundNode)
			preflightErr := s.preflightAccountExitSafetyLocked(list, acctKey, targetIP, targetCountry, time.Now())
			s.state.mu.Unlock()
			if preflightErr != nil {
				return "", preflightErr
			}
		} else {
			s.state.mu.Unlock()
		}
		return "default", nil
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return "", err
	}
	a := list.findByIDOrGuestID(trimmed)
	if a == nil {
		return "", core.ErrClaudeAccountNotFound
	}
	if a.Banned {
		return "", errors.New("该账号已标记封禁，无法使用或切换")
	}
	if a.Archived {
		return "", errors.New("该账号已归档，请先恢复后再使用或切换")
	}
	if bindErr := s.claudeExitBindingError(a); bindErr != nil {
		return "", bindErr
	}
	s.state.mu.Lock()
	targetIP, targetCountry := s.targetAccountExitMetaLocked(list, a.ID, strings.TrimSpace(a.BoundExitNode))
	preflightErr := s.preflightAccountExitSafetyLocked(list, a.ID, targetIP, targetCountry, time.Now())
	s.state.mu.Unlock()
	if preflightErr != nil {
		return "", preflightErr
	}
	return a.guestID(), nil
}

type claudeGuestQuota struct {
	core.ClaudeQuota
	Identity string `json:"identity"`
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

func (s *Service) readClaudeGuestQuotas(ctx context.Context, ids []string) (map[string]claudeGuestQuota, error) {
	for _, id := range ids {
		if !core.ValidClaudeID(id) {
			return nil, errors.New("Claude 账号 ID 无效")
		}
	}
	readings := make(map[string]claudeGuestQuota)
	for chunk := range slices.Chunk(ids, 96) {
		if s.deps.Guest == nil {
			return readings, errors.New("隔离环境命令执行器不可用")
		}
		if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
			var chunkReadings map[string]claudeGuestQuota
			if err := rpc.CallGuestRPC(ctx, "claude.quotas", map[string]any{"account_ids": chunk}, &chunkReadings); err == nil {
				for k, v := range chunkReadings {
					readings[k] = v
				}
				continue
			}
		}
		data, err := s.deps.Guest.Guest(ctx, "exec /usr/local/bin/ws-cli-account quotas "+strings.Join(chunk, " "))
		if err != nil {
			return readings, err
		}
		if err := json.Unmarshal(data, &readings); err != nil {
			return readings, err
		}
	}
	return readings, nil
}

// The status line may have written a newer reading while the account panel
// was closed. Fetch only its small local files in one SSH command.
// Runs under the caller's Runtime.OpLocker() (acquired by CreateTerminal / promoteMobileConversation);
// do not re-acquire OpLocker here because sync.Mutex is non-reentrant.
func (s *Service) allocateClaudeAccount(previous claudeAccountList, workspace string, read func(context.Context, []string) (map[string]claudeGuestQuota, error)) (core.ClaudeSelection, error) {
	var empty core.ClaudeSelection
	epoch := s.lifetimeContext()
	if epoch.Err() != nil {
		return empty, errors.New("服务已关闭")
	}
	var ids []string
	checkDefault := false
	for _, a := range previous.Accounts {
		if a.Banned || a.Archived {
			continue
		}
		if a.Source == "default" {
			checkDefault = checkDefault || a.Enabled
		} else if a.Enabled && a.Status == "ready" {
			ids = append(ids, a.guestID())
		}
	}
	var readings map[string]claudeGuestQuota
	if len(ids) > 0 {
		ctx, cancel := context.WithTimeout(epoch, 4*time.Second)
		readings, _ = read(ctx, ids) // Retain the last snapshot when SSH is unavailable.
		cancel()
	}
	defaultSubject := ""
	if checkDefault {
		if reading, _, err := s.inspectClaudeDefault(epoch, true); err == nil {
			defaultSubject = snapshotSubject(reading)
		}
	}
	m := &s.state
	autoSwitched := false
	defer func() {
		if autoSwitched {
			s.publishSnapshot()
		}
	}()
	m.mu.Lock()
	muLocked := true
	lockMu := func() {
		if !muLocked {
			m.mu.Lock()
			muLocked = true
		}
	}
	unlockMu := func() {
		if muLocked {
			muLocked = false
			m.mu.Unlock()
		}
	}
	defer unlockMu()
	if epoch.Err() != nil {
		return empty, errors.New("LadyBox 已锁定，请先解锁")
	}
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return empty, err
	}
	now := time.Now()
	updated := false
	for i := range list.Accounts {
		a := &list.Accounts[i]
		q, ok := readings[a.guestID()]
		if a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" && ok && q.Identity == core.ClaudeIdentityHash(a.Email, a.Organization) {
			if a.mergeQuota(&q.ClaudeQuota, now) {
				updated = true
			}
		}
	}
	if updated {
		if err = s.saveClaudeAccounts(list); err != nil {
			return empty, err
		}
	}
	active := map[string]int{}
	if s.deps.Mobile != nil {
		for k, v := range s.deps.Mobile.AccountActiveCounts() {
			active[k] = v
		}
	}
	logins := make(map[string]bool)
	if s.deps.Terminals != nil {
		for _, session := range s.deps.Terminals.TerminalSnapshots() {
			if session["closed"] == true {
				continue
			}
			id, _ := session["claude_account_id"].(string)
			if session["kind"] == "claude-login" {
				logins[id] = true
			} else {
				active[id]++
			}
		}
	}
	recent := m.recent[workspace]
	preferred := ""
	if now.Sub(recent.at) < claudeProjectAffinity {
		preferred = recent.id
	}
	// Only a positively verified matching default profile can be admitted, and
	// accounts bound to another imported proxy node must never launch on this IP.
	var exitBlocked error
	currentExitExhausted := false
	crossExitView := claudeAccountList{
		Scheduling: list.Scheduling,
		Accounts:   append([]ClaudeAccount(nil), list.Accounts...),
	}
	for i := range list.Accounts {
		a := &list.Accounts[i]
		if a.Source == "default" && (defaultSubject == "" || defaultSubject != core.ClaudeIdentityHash(a.Email, a.Organization)) {
			a.Enabled = false // local selection view, not the persisted preference
			crossExitView.Accounts[i].Enabled = false
			continue
		}
		if a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" {
			if bindErr := s.claudeExitBindingError(a); bindErr != nil {
				if exitBlocked == nil {
					exitBlocked = bindErr
				}
				a.Enabled = false
				if strings.TrimSpace(a.BoundExitNode) == "" {
					crossExitView.Accounts[i].Enabled = false
				}
			} else {
				if _, eligible := a.headroom(now); !eligible && !logins[a.ID] {
					currentExitExhausted = true
				}
				crossExitView.Accounts[i].Enabled = false
			}
		}
	}
	selected := pickClaudeAccount(list, active, logins, m.lastPick, preferred, now)
	var autoSwitchBlockedErr error
	if selected == "" && currentExitExhausted && s.hasExitSwitcher() && s.deps.Runtime != nil && s.deps.Runtime.IsVMRunning() {
		totalLive := 0
		for _, count := range active {
			totalLive += count
		}
		if nextID := pickClaudeAccount(crossExitView, active, logins, m.lastPick, preferred, now); nextID != "" {
			if cand := crossExitView.find(nextID); cand != nil && strings.TrimSpace(cand.BoundExitNode) != "" {
				targetNode := strings.TrimSpace(cand.BoundExitNode)
				targetGuestID := cand.guestID()
				targetLabel := cand.Label
				if targetLabel == "" {
					targetLabel = cand.Email
				}
				if totalLive > 0 || len(logins) > 0 {
					autoSwitchBlockedErr = fmt.Errorf("当前出口账号额度已用尽，但仍有 %d 个旧账号活跃终端或登录会话正在运行；请先关闭旧账号活跃终端后再新建，即可触发跨出口自动切号至 %q", totalLive+len(logins), targetLabel)
				} else {
					previousBrowserAccount := m.activeBrowserAccount
					if previousBrowserAccount == "" {
						previousBrowserAccount = "default"
					}
					unlockMu()
					if err := s.validateBoundExitNodeAvailable(targetNode); err != nil {
						return empty, err
					}
					wasNetworkPaused := s.deps.Safety != nil && s.deps.Safety.NetworkPaused()
					previousExitNode := s.currentSelectedExitNode()
					// Close the egress gate BEFORE switching ws-browser to the target
					// account profile so zero packets from either account can touch the
					// wrong exit IP while ensuring ws-browser is alive for /audit and
					// ws-ide switches synchronously inside beforeCheck before the gate reopens.
					if s.deps.Safety != nil {
						s.deps.Safety.CancelMonitor()
						if revokeErr := s.deps.Safety.RevokeNetworkNow("原出口账号额度已用尽，正在切换接续账号与绑定出口，外网暂时关闭", false); revokeErr != nil {
							s.logger.Warn("auto exit switch revoke gate failed", "account_id", targetGuestID, "node", targetNode, "err", revokeErr)
							if !wasNetworkPaused {
								_ = s.deps.Safety.RunSafetyCheck()
							}
							return empty, userFacingError("自动切换出口前关闭外网失败", revokeErr)
						}
					}
					switchedBrowser := false
					if s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
						if err := s.SwitchBrowserAccountProfile(epoch, targetGuestID); err != nil {
							s.rollbackCrossExitSwitch(epoch, previousBrowserAccount, previousExitNode, true, false, wasNetworkPaused)
							return empty, err
						}
						switchedBrowser = true
					}
					var ideErr error
					ideAttempted := false
					beforeCheck := func(cbCtx context.Context) error {
						if s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
							ideAttempted = true
							if err := s.deps.IDEAccountSwitcher(cbCtx, targetGuestID); err != nil {
								ideErr = err
								return err
							}
						}
						return nil
					}
					switchErr := s.switchExitNodeWithPreparedBrowser(epoch, targetNode, beforeCheck, switchedBrowser)
					if switchErr != nil {
						s.logger.Warn("auto exit switch failed", "account_id", targetGuestID, "node", targetNode, "ide_err", ideErr, "err", switchErr)
						s.rollbackCrossExitSwitch(epoch, previousBrowserAccount, previousExitNode, switchedBrowser, ideAttempted, wasNetworkPaused)
						if ideErr != nil {
							return empty, userFacingError(fmt.Sprintf("原出口账号额度已用尽，自动切换至账号 %q 同步工作区失败，已回滚原出口与账号", targetLabel), ideErr)
						}
						return empty, userFacingError(fmt.Sprintf("原出口账号额度已用尽，自动切换至账号 %q 的绑定出口 %q 失败", targetLabel, targetNode), switchErr)
					}
					lockMu()
					if switchedBrowser {
						m.activeBrowserAccount = targetGuestID
					}
					m.lastPick = nextID
					clear(m.recent)
					reloaded, loadErr := s.loadClaudeAccounts()
					if loadErr != nil {
						return empty, loadErr
					}
					verified := reloaded.find(nextID)
					if verified == nil || !verified.Enabled || verified.Banned || verified.Archived || verified.Status != "ready" {
						return empty, errors.New("目标接续账号状态已变化，请重试")
					}
					if bindErr := s.claudeExitBindingError(verified); bindErr != nil {
						return empty, bindErr
					}
					list = reloaded
					selected = nextID
					autoSwitched = true
				}
			}
		}
	}
	if selected == "" {
		if autoSwitchBlockedErr != nil {
			return empty, autoSwitchBlockedErr
		}
		if exitBlocked != nil {
			return empty, exitBlocked
		}
		return empty, errors.New("暂无可分配的 Claude 账号。请在账号面板检查登录、参与状态和额度重置时间")
	}
	a := list.find(selected)
	if curIP, curCountry, curASN, curHosting := s.effectiveAccountExitMetaLocked(list, selected); curIP != "" {
		if m.accountExitIP == nil {
			m.accountExitIP = make(map[string]string)
		}
		m.accountExitIP[selected] = curIP
		s.recordAccountExitIPLocked(selected, curIP, curCountry, curASN, curHosting, now)
	}
	return core.ClaudeSelection{ID: selected, GuestID: a.guestID(), Subject: core.ClaudeIdentityHash(a.Email, a.Organization)}, nil
}

// Start at the account following the last allocation. Among eligible accounts,
// prefer fewer live sessions, then the largest known remaining minimum window.
func pickClaudeAccount(list claudeAccountList, active map[string]int, logins map[string]bool, last, preferred string, now time.Time) string {
	if list.Scheduling.Mode == "sequential" {
		for _, a := range list.Accounts {
			if _, eligible := a.headroom(now); a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" && !logins[a.ID] && eligible {
				return a.ID
			}
		}
		return ""
	}
	start := slices.IndexFunc(list.Accounts, func(a ClaudeAccount) bool { return a.ID == last }) + 1
	best := ""
	var bestActive int
	var bestRoom float64
	for offset := range list.Accounts {
		a := list.Accounts[(start+offset)%len(list.Accounts)]
		if !a.Enabled || a.Banned || a.Archived || a.Status != "ready" || logins[a.ID] {
			continue
		}
		room, eligible := a.headroom(now)
		if eligible && (best == "" || active[a.ID] < bestActive || active[a.ID] == bestActive && room > bestRoom) {
			best, bestActive, bestRoom = a.ID, active[a.ID], room
		}
	}
	// Keep a recent project's profile only when it has the same load and
	// comparable headroom (both unknown, or within five percentage points).
	if a := list.find(preferred); a != nil && a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" && !logins[a.ID] && active[a.ID] == bestActive {
		room, ok := a.headroom(now)
		if ok && (room == bestRoom || room >= 0 && bestRoom-room <= min(5, bestRoom*0.1)) {
			return a.ID
		}
	}
	return best
}

type claudeProjectPick struct {
	id string
	at time.Time
}

const claudeProjectAffinity = 5 * time.Minute

// NoteClaudeSelection records recent workspace affinity and observed public IP for an account.
func (s *Service) NoteClaudeSelection(id, workspace string) {
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lastPick = id
	if id != "" {
		list, _ := s.loadClaudeAccounts()
		if liveIP, curCountry, curASN, curHosting := s.effectiveAccountExitMetaLocked(list, id); liveIP != "" {
			if m.accountExitIP == nil {
				m.accountExitIP = make(map[string]string)
			}
			m.accountExitIP[id] = liveIP
			s.recordAccountExitIPLocked(id, liveIP, curCountry, curASN, curHosting, time.Now())
		}
	}
	if workspace == "" {
		return
	}
	if m.recent == nil {
		m.recent = make(map[string]claudeProjectPick)
	}
	now := time.Now()
	var oldest string
	for path, pick := range m.recent {
		if now.Sub(pick.at) >= claudeProjectAffinity {
			delete(m.recent, path)
		} else if oldest == "" || pick.at.Before(m.recent[oldest].at) {
			oldest = path
		}
	}
	m.recent[workspace] = claudeProjectPick{id: id, at: now}
	if len(m.recent) > 64 {
		delete(m.recent, oldest)
	}
}

// ActiveAccounts returns currently enabled, ready registered account IDs.
func (s *Service) ActiveAccounts() []string {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return nil
	}
	var ids []string
	for _, a := range list.Accounts {
		if a.Enabled && !a.Banned && !a.Archived && a.Status == "ready" {
			ids = append(ids, a.ID)
		}
	}
	return ids
}

// LoadClaudeAccountsForDeviceCheck returns account summaries used by device-check safety audits.
func (s *Service) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if len(list.PendingGuestRemovals) > 0 {
		s.triggerPendingGuestRemovalsFlush()
	}
	out := make([]core.AccountIsolationSummary, 0, len(list.Accounts))
	for _, a := range list.Accounts {
		out = append(out, core.AccountIsolationSummary{
			ID:            a.ID,
			Label:         a.Label,
			Source:        a.Source,
			Email:         a.Email,
			Organization:  a.Organization,
			BoundExitNode: a.BoundExitNode,
			Status:        a.Status,
			Enabled:       a.Enabled,
			Banned:        a.Banned,
			Archived:      a.Archived,
		})
	}
	return out, nil
}

// EvaluateSharedExitWarningForAccounts returns the shared-exit risk warning across ready accounts.
func (s *Service) EvaluateSharedExitWarningForAccounts() string {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return ""
	}
	return evaluateSharedExitWarning(list.Accounts, s.profileDir())
}

// DiscoverableGuestIDs lists guest directory IDs (starting with "default") scanned for conversations.
func (s *Service) DiscoverableGuestIDs() ([]string, error) {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if len(list.PendingGuestRemovals) > 0 {
		s.triggerPendingGuestRemovalsFlush()
	}
	accounts := []string{"default"}
	for _, a := range list.Accounts {
		if gid := a.guestID(); gid != "default" {
			accounts = append(accounts, gid)
		}
	}
	return accounts, nil
}

// MatchGuestConfigAccount matches a guest config directory path against known accounts.
func (s *Service) MatchGuestConfigAccount(configPath string) (core.ClaudeSelection, string, bool) {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return core.ClaudeSelection{}, "", false
	}
	for _, account := range list.Accounts {
		gid := account.guestID()
		if strings.Contains(configPath, "/claude-accounts/"+gid+"/") {
			return core.ClaudeSelection{
				ID:      account.ID,
				GuestID: gid,
				Subject: core.ClaudeIdentityHash(account.Email, account.Organization),
			}, account.Label, true
		}
	}
	return core.ClaudeSelection{}, "", false
}

// AccountLabel looks up the user-configured display label for an account ID.
func (s *Service) AccountLabel(id string) string {
	if id == "" {
		return ""
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return ""
	}
	if a := list.find(id); a != nil {
		return a.Label
	}
	return ""
}

// DefaultClaudeSubject inspects the active default Claude login and returns its verified identity hash.
func (s *Service) DefaultClaudeSubject(ctx context.Context) string {
	reading, _, err := s.inspectClaudeDefault(ctx, true)
	if err != nil {
		return ""
	}
	return snapshotSubject(reading)
}

// ValidateClaudeSelection verifies an account selection remains enabled, ready, matching identity, and exit-bound.
func (s *Service) ValidateClaudeSelection(selection core.ClaudeSelection) error {
	if selection.ID == "" {
		return nil
	}
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return err
	}
	account := list.find(selection.ID)
	if account == nil || !account.Enabled || account.Banned || account.Archived || account.Status != "ready" || account.guestID() != selection.GuestID || core.ClaudeIdentityHash(account.Email, account.Organization) != selection.Subject {
		return errors.New("原会话的 Claude 账号已停用或发生变化")
	}
	return s.claudeExitBindingError(account)
}
