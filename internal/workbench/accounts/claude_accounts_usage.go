package accounts

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	claudePanelLease         = 30 * time.Second
	claudeUsageInterval      = 30 * time.Minute
	claudeUsageMaxJitter     = 10 * time.Minute
	claudeUsageMaxInterval   = claudeUsageInterval + claudeUsageMaxJitter
	maxPanelAutoUsageTargets = 2
)

func claudeUsageJitter(key string) time.Duration {
	if key == "" {
		return 0
	}
	sum := sha256.Sum256([]byte("claude-usage-jitter-v1:" + key))
	n := binary.LittleEndian.Uint64(sum[:8])
	return time.Duration(n % uint64(claudeUsageMaxJitter))
}

func claudeUsageIntervalFor(key string) time.Duration {
	return claudeUsageInterval + claudeUsageJitter(key)
}

func claudeUsageDueFor(key string, checked int64) bool {
	return checked == 0 || time.Since(time.Unix(checked, 0)) >= claudeUsageIntervalFor(key)
}

type claudeUsageCall struct {
	done chan struct{}
	err  error
}

type claudeUsageTarget struct {
	id, guest, subject string
}

func panelAutoUsageLimit(list claudeAccountList, hasTestProbe bool, profileDir ...string) int {
	if !hasTestProbe && evaluateSharedExitWarning(list.Accounts, profileDir...) != "" {
		return 1
	}
	return maxPanelAutoUsageTargets
}

func (s *Service) defaultAccountBindingError(list claudeAccountList) error {
	for i := range list.Accounts {
		a := &list.Accounts[i]
		if a.Source == "default" && !a.Banned && !a.Archived {
			if err := s.claudeExitBindingError(a); err != nil {
				return err
			}
		}
	}
	return nil
}

// DefaultAccountBindingError verifies exit node binding on any registered default-profile account.
func (s *Service) DefaultAccountBindingError() error {
	s.state.mu.Lock()
	list, err := s.loadClaudeAccounts()
	s.state.mu.Unlock()
	if err != nil {
		return err
	}
	return s.defaultAccountBindingError(list)
}

// Only opening a visible account panel starts a batch. It uses one worker,
// leaving one slot available for an explicit refresh. Reading panel snapshots
// can keep an existing batch alive but never starts another one.
func (s *Service) startClaudePanelUsage(list claudeAccountList, detected *ClaudeDetected) {
	if s.usageAvailability() != nil {
		return
	}
	epoch := s.lifetimeContext()
	if epoch.Err() != nil {
		return
	}
	m := &s.state
	m.mu.Lock()
	m.panelUntil = time.Now().Add(claudePanelLease)
	if m.panelRunning {
		m.mu.Unlock()
		return
	}
	hasTestProbe := m.usageProbe != nil
	limit := panelAutoUsageLimit(list, hasTestProbe, s.profileDir())
	var targets []claudeUsageTarget
	if detected != nil && claudeUsageDueFor(detected.Identity, detected.UsageCheckedAt) && s.defaultAccountBindingError(list) == nil {
		targets = append(targets, claudeUsageTarget{guest: "default", subject: detected.Identity})
	}
	for _, a := range list.Accounts {
		if len(targets) >= limit {
			break
		}
		if a.Status != "ready" || a.Email == "" || a.Banned || a.Archived || !claudeUsageDueFor(a.ID, a.UsageCheckedAt) {
			continue
		}
		candidate := a
		if s.claudeExitBindingError(&candidate) != nil {
			continue
		}
		subject := core.ClaudeIdentityHash(a.Email, a.Organization)
		if a.Source == "default" && (m.defaultError != nil || snapshotSubject(m.defaultReading) != subject) {
			continue
		}
		targets = append(targets, claudeUsageTarget{a.ID, a.guestID(), subject})
	}
	if len(targets) == 0 {
		m.mu.Unlock()
		return
	}
	m.panelRunning = true
	m.mu.Unlock()
	started := s.spawnBackground(epoch, func(ctx context.Context) {
		defer func() {
			m.mu.Lock()
			m.panelRunning = false
			m.mu.Unlock()
			s.publishSnapshot()
		}()
		for i := 0; i < len(targets); {
			if i > 0 && !hasTestProbe {
				jitterWait := 8*time.Second + time.Duration(rand.IntN(7000))*time.Millisecond
				select {
				case <-ctx.Done():
					return
				case <-time.After(jitterWait):
				}
			}
			m.mu.Lock()
			visible := time.Now().Before(m.panelUntil)
			m.mu.Unlock()
			if !visible || ctx.Err() != nil || s.usageAvailability() != nil {
				return
			}
			if err := s.checkClaudeUsage(ctx, targets[i], true); !errors.Is(err, core.ErrClaudeUsageBusy) {
				i++
				continue
			}
			m.mu.Lock()
			var done <-chan struct{}
			for _, call := range m.usageActive {
				done = call.done
				break
			}
			m.mu.Unlock()
			if done != nil {
				select {
				case <-ctx.Done():
					return
				case <-done:
				}
			}
		}
	})
	if !started {
		m.mu.Lock()
		m.panelRunning = false
		m.mu.Unlock()
	}
}

func (s *Service) usageAvailability() error {
	s.state.mu.Lock()
	hasTestProbe := s.state.usageProbe != nil
	s.state.mu.Unlock()
	return s.checkUsageAvailability(hasTestProbe)
}

func (s *Service) usageAvailabilityLocked() error {
	return s.checkUsageAvailability(s.state.usageProbe != nil)
}

func (s *Service) checkUsageAvailability(hasTestProbe bool) error {
	if s.deps.Runtime != nil {
		if s.deps.Runtime.IsGuestUpdateRequired() {
			return errors.New("请先同步环境组件后再查询额度")
		}
		if s.deps.Runtime.IsClosing() || !s.deps.Runtime.IsReady() {
			return errors.New("请先启动 LadyBox 环境后再查询额度")
		}
	}
	if s.deps.Safety != nil && s.deps.Safety.NetworkPaused() {
		return errors.New("网络已暂停，恢复连接后可查询订阅额度")
	}
	if !hasTestProbe && s.deps.Runtime != nil {
		configPath := s.deps.Runtime.ConfigPath()
		profile := s.profileDir()
		if configPath != "" && profile != "" {
			if cfg, err := core.LoadConfig(configPath); err == nil {
				if cfg.RequireManagedProxy(profile) != nil {
					return errors.New("当前处于离线模式（尚未应用代理节点），配置并启用代理后可查询订阅额度")
				}
			}
		}
	}
	return nil
}

func (s *Service) refreshClaudeUsage(ctx context.Context, input ClaudeAccountInput) error {
	if err := s.usageAvailability(); err != nil {
		return err
	}
	if input.Action == "refresh_default" {
		current, _, err := s.inspectClaudeDefault(ctx, true)
		if err != nil {
			return err
		}
		if input.Identity == "" || snapshotSubject(current) != input.Identity {
			return errors.New("默认登录身份已经变化，请刷新账号面板")
		}
		return s.checkClaudeUsage(ctx, claudeUsageTarget{guest: "default", subject: input.Identity}, false)
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	m.mu.Unlock()
	if err != nil {
		return err
	}
	a := list.find(input.ID)
	if a == nil {
		return errors.New("未找到要检查的账号")
	}
	if a.Banned {
		return errors.New("该账号已标记封禁，已停止额度查询")
	}
	if a.Archived {
		return errors.New("该账号已归档，请先恢复后再查询额度")
	}
	if bindErr := s.claudeExitBindingError(a); bindErr != nil {
		return bindErr
	}
	if a.Email == "" {
		if err = s.refreshClaudeAccount(ctx, input.ID); err != nil {
			return err
		}
		m.mu.Lock()
		list, err = s.loadClaudeAccounts()
		m.mu.Unlock()
		if err != nil {
			return err
		}
		a = list.find(input.ID)
		if a == nil || a.Email == "" {
			return errors.New("尚未检测到此账号的有效订阅登录")
		}
	}
	return s.checkClaudeUsage(ctx, claudeUsageTarget{a.ID, a.guestID(), core.ClaudeIdentityHash(a.Email, a.Organization)}, false)
}

func (s *Service) checkClaudeUsage(parent context.Context, target claudeUsageTarget, automatic bool) error {
	if err := s.usageAvailability(); err != nil {
		return err
	}
	epoch := s.lifetimeContext()
	if epoch.Err() != nil {
		return errClaudeAccessLost
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	stop := context.AfterFunc(epoch, cancel)
	defer func() { stop(); cancel() }()
	m := &s.state
	m.mu.Lock()
	if call := m.usageActive[target.subject]; call != nil {
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-call.done:
			return call.err
		}
	}
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return err
	}
	owner := s.usageOwner(list, target)
	if owner == nil {
		m.mu.Unlock()
		return errors.New("账号来源或身份已变化，请刷新面板")
	}
	dueKey := target.id
	if dueKey == "" {
		dueKey = target.subject
	}
	if automatic && !claudeUsageDueFor(dueKey, owner.UsageCheckedAt) {
		m.mu.Unlock()
		return nil
	}
	if len(m.usageActive) >= 2 {
		m.mu.Unlock()
		return core.ErrClaudeUsageBusy
	}
	if m.usageActive == nil {
		m.usageActive = make(map[string]*claudeUsageCall)
	}
	call := &claudeUsageCall{done: make(chan struct{})}
	m.usageActive[target.subject] = call
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.usageActive, target.subject)
		call.err = err
		close(call.done)
		m.mu.Unlock()
	}()
	var reading core.ClaudeGuestSnapshot
	var probeErr error
	if m.usageProbe != nil {
		reading, probeErr = m.usageProbe(ctx, target.guest, target.subject)
	} else if s.deps.Terminals != nil {
		reading, probeErr = s.deps.Terminals.ReadClaudeGuestUsage(ctx, target.guest, target.subject)
	} else {
		probeErr = errors.New("终端服务不可用")
	}
	if epoch.Err() != nil {
		err = errClaudeAccessLost
		return err
	}
	if parent.Err() != nil {
		err = parent.Err()
		return err
	}
	if err = s.usageAvailability(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if epoch.Err() != nil {
		err = errClaudeAccessLost
		return err
	}
	if parent.Err() != nil {
		err = parent.Err()
		return err
	}
	list, err = s.loadClaudeAccounts()
	if err != nil {
		return err
	}
	owner = s.usageOwner(list, target)
	if owner == nil {
		err = errors.New("账号来源或身份已变化，未记录此次额度")
		return err
	}
	now := time.Now()
	status := reading.UsageStatus
	switch {
	case probeErr != nil || status == "error":
		status = "error"
	case status == "identity_changed" || snapshotSubject(reading) != target.subject:
		status = "identity_changed"
		owner.Status = "changed"
		if target.guest == "default" {
			m.defaultChecked = time.Time{}
		}
	case status == "reported" || status == "partial" || status == "cached":
		owner.mergeQuota(reading.Quota, now)
	case status == "unavailable" || status == "not_applicable":
	default:
		status = "error"
	}
	if status != "error" && status != "identity_changed" {
		owner.Status = "ready"
		if reading.Plan != "" {
			owner.Plan = reading.Plan
		}
	}
	owner.UsageStatus, owner.UsageCheckedAt = status, now.Unix()
	if target.id != "" || list.bySubject(target.subject) == owner {
		err = s.saveClaudeAccounts(list)
	}
	return err
}

// Under the manager lock, resolve only the original guest source and identity.
// A discovered default identity has no disk record until the user joins it.
func (s *Service) usageOwner(list claudeAccountList, target claudeUsageTarget) *ClaudeAccount {
	if a := list.bySubject(target.subject); a != nil {
		if a.guestID() == target.guest && (target.id == "" || target.id == a.ID) {
			return a
		}
		return nil
	}
	m := &s.state
	if target.id != "" || target.guest != "default" || snapshotSubject(m.defaultReading) != target.subject {
		return nil
	}
	return m.detectedUsage[target.subject]
}
