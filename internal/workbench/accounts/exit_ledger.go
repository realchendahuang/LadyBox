package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	exitLedgerFile           = "exit-ip-ledger.json"
	maxExitLedgerPerAccount  = 32
	crossCountryWindow       = 2 * time.Hour
	hostingMultiAcctWindow   = 7 * 24 * time.Hour
	rapidHostingSwitchWindow = 24 * time.Hour
	rapidHostingSwitchCount  = 3
)

// ExitLedgerObservation records one observed exit IP for a Claude account.
type ExitLedgerObservation struct {
	IP          string    `json:"ip"`
	CountryCode string    `json:"country_code,omitempty"`
	ASN         string    `json:"asn,omitempty"`
	IsHosting   bool      `json:"is_hosting,omitempty"`
	FirstSeen   time.Time `json:"first_seen"`
	LastSeen    time.Time `json:"last_seen"`
	Hits        int       `json:"hits"`
}

// ExitLedgerData is persisted to <profile>/exit-ip-ledger.json.
type ExitLedgerData struct {
	ByAccount map[string][]ExitLedgerObservation `json:"by_account"`
	BannedIPs map[string]int64                   `json:"banned_ips,omitempty"`
}

// ExitLedgerView is returned by GET /api/claude-accounts/exit-ledger.
type ExitLedgerView struct {
	CurrentIP   string                             `json:"current_ip,omitempty"`
	CountryCode string                             `json:"country_code,omitempty"`
	ASN         string                             `json:"asn,omitempty"`
	IsHosting   bool                               `json:"is_hosting,omitempty"`
	ByAccount   map[string][]ExitLedgerObservation `json:"by_account"`
	BannedIPs   []string                           `json:"banned_ips"`
	Alerts      []core.ExitLedgerAlert             `json:"alerts"`
}

func (s *Service) loadExitLedgerLocked() ExitLedgerData {
	ledger := ExitLedgerData{
		ByAccount: map[string][]ExitLedgerObservation{},
		BannedIPs: map[string]int64{},
	}
	profile := s.profileDir()
	if profile == "" {
		return ledger
	}
	raw, err := os.ReadFile(filepath.Join(profile, exitLedgerFile))
	if err != nil {
		return ledger
	}
	if json.Unmarshal(raw, &ledger) != nil {
		return ExitLedgerData{
			ByAccount: map[string][]ExitLedgerObservation{},
			BannedIPs: map[string]int64{},
		}
	}
	if ledger.ByAccount == nil {
		ledger.ByAccount = map[string][]ExitLedgerObservation{}
	}
	if ledger.BannedIPs == nil {
		ledger.BannedIPs = map[string]int64{}
	}
	return ledger
}

func (s *Service) saveExitLedgerLocked(ledger ExitLedgerData) error {
	profile := s.profileDir()
	if profile == "" {
		return nil
	}
	return core.WritePrivate(filepath.Join(profile, exitLedgerFile), ledger)
}

func (s *Service) currentExitMeta() (ip, country, asn string, isHosting bool) {
	if s.deps.Safety == nil {
		return "", "", "", false
	}
	ip = strings.TrimSpace(s.deps.Safety.CurrentExitIP())
	if loc := s.deps.Safety.LocationSnapshot(); loc != nil {
		if ip == "" {
			ip = strings.TrimSpace(loc.IP)
		}
		country = strings.ToUpper(strings.TrimSpace(loc.CountryCode))
		asn = strings.TrimSpace(loc.ASN)
		_, asnHosting := exitpolicy.ClassifyHostingASN(asn)
		_, orgHosting := exitpolicy.ClassifyHostingOrg(asn)
		if asnHosting || orgHosting {
			isHosting = true
		}
	}
	return ip, country, asn, isHosting
}

// recordAccountExitIPLocked upserts an account -> exit IP observation in exit-ip-ledger.json.
func (s *Service) recordAccountExitIPLocked(accountID, ip, country, asn string, isHosting bool, now time.Time) {
	accountID = strings.TrimSpace(accountID)
	ip = strings.TrimSpace(ip)
	if accountID == "" || ip == "" {
		return
	}
	ledger := s.loadExitLedgerLocked()
	entries := ledger.ByAccount[accountID]
	country = strings.ToUpper(strings.TrimSpace(country))
	asn = strings.TrimSpace(asn)
	updated := false
	for i := range entries {
		if entries[i].IP == ip {
			entries[i].LastSeen = now
			entries[i].Hits++
			if country != "" {
				entries[i].CountryCode = country
			}
			if asn != "" {
				entries[i].ASN = asn
			}
			if isHosting {
				entries[i].IsHosting = true
			}
			updated = true
			break
		}
	}
	if !updated {
		entries = append(entries, ExitLedgerObservation{
			IP:          ip,
			CountryCode: country,
			ASN:         asn,
			IsHosting:   isHosting,
			FirstSeen:   now,
			LastSeen:    now,
			Hits:        1,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].LastSeen.After(entries[j].LastSeen)
	})
	if len(entries) > maxExitLedgerPerAccount {
		entries = entries[:maxExitLedgerPerAccount]
	}
	ledger.ByAccount[accountID] = entries
	_ = s.saveExitLedgerLocked(ledger)
}

func (s *Service) markAccountBannedInLedgerLocked(accountID string, banned bool, now time.Time, allAccounts []ClaudeAccount) {
	ledger := s.loadExitLedgerLocked()
	if banned {
		for _, obs := range ledger.ByAccount[accountID] {
			if obs.IP != "" {
				ledger.BannedIPs[obs.IP] = now.Unix()
			}
		}
		if curIP, _, _, _ := s.currentExitMeta(); curIP != "" {
			// Only tag current IP if this account has no history yet.
			if len(ledger.ByAccount[accountID]) == 0 {
				ledger.BannedIPs[curIP] = now.Unix()
			}
		}
	} else {
		// Remove IPs owned by this account from BannedIPs unless another still-banned account also used them.
		otherBannedIPs := map[string]bool{}
		for _, a := range allAccounts {
			if a.ID == accountID || !a.Banned {
				continue
			}
			for _, obs := range ledger.ByAccount[a.ID] {
				if obs.IP != "" {
					otherBannedIPs[obs.IP] = true
				}
			}
		}
		for _, obs := range ledger.ByAccount[accountID] {
			if obs.IP != "" && !otherBannedIPs[obs.IP] {
				delete(ledger.BannedIPs, obs.IP)
			}
		}
		if len(ledger.ByAccount[accountID]) == 0 && len(otherBannedIPs) == 0 {
			if curIP, _, _, _ := s.currentExitMeta(); curIP != "" {
				delete(ledger.BannedIPs, curIP)
			}
		}
	}
	_ = s.saveExitLedgerLocked(ledger)
}

func evaluateExitLedgerAlerts(
	ledger ExitLedgerData,
	accounts []ClaudeAccount,
	currentIP, currentCountry, currentASN string,
	currentHosting bool,
	now time.Time,
) ([]core.ExitLedgerAlert, []string) {
	accountByID := map[string]ClaudeAccount{}
	bannedSet := map[string]bool{}
	for ip := range ledger.BannedIPs {
		if ip != "" {
			bannedSet[ip] = true
		}
	}
	for _, a := range accounts {
		accountByID[a.ID] = a
		if a.Banned {
			for _, obs := range ledger.ByAccount[a.ID] {
				if obs.IP != "" {
					bannedSet[obs.IP] = true
				}
			}
		}
	}

	bannedIPs := make([]string, 0, len(bannedSet))
	for ip := range bannedSet {
		bannedIPs = append(bannedIPs, ip)
	}
	sort.Strings(bannedIPs)

	var alerts []core.ExitLedgerAlert
	accountDisplay := func(id string) string {
		if a, ok := accountByID[id]; ok {
			if strings.TrimSpace(a.Label) != "" {
				return a.Label
			}
			if strings.TrimSpace(a.Email) != "" {
				return a.Email
			}
		}
		if id == "default" {
			return "默认账号"
		}
		if len(id) > 8 {
			return id[:8]
		}
		return id
	}

	// 1. Banned IP contagion check against the live exit IP.
	if currentIP != "" && bannedSet[currentIP] {
		alerts = append(alerts, core.ExitLedgerAlert{
			Code:     "banned_ip_contagion",
			Severity: "high",
			IP:       currentIP,
			Message:  fmt.Sprintf("当前出口 IP（%s）曾关联已标记封禁的 Claude 账号，继续登录其他账号存在极高连坐风险", currentIP),
			Detail:   "请切换至全新干净出口节点后再登录或切号。",
		})
	}

	// 2. Per-account checks: cross-country teleport & rapid datacenter/hosting IP churn.
	hostingIPAccounts := map[string]map[string]bool{}
	for acctID, observations := range ledger.ByAccount {
		if acctID != "default" {
			a, ok := accountByID[acctID]
			if !ok || a.Archived || a.Banned {
				continue
			}
		} else if a, ok := accountByID[acctID]; ok && (a.Archived || a.Banned) {
			continue
		}
		recentCountries := map[string]bool{}
		recentHostingIPs := map[string]bool{}
		for _, obs := range observations {
			age := now.Sub(obs.LastSeen)
			if age <= crossCountryWindow && obs.CountryCode != "" {
				recentCountries[obs.CountryCode] = true
			}
			_, asnHosting := exitpolicy.ClassifyHostingASN(obs.ASN)
			_, orgHosting := exitpolicy.ClassifyHostingOrg(obs.ASN)
			isHost := obs.IsHosting || asnHosting || orgHosting
			if isHost && age <= rapidHostingSwitchWindow && obs.IP != "" {
				recentHostingIPs[obs.IP] = true
			}
			if isHost && age <= hostingMultiAcctWindow && obs.IP != "" {
				if hostingIPAccounts[obs.IP] == nil {
					hostingIPAccounts[obs.IP] = map[string]bool{}
				}
				hostingIPAccounts[obs.IP][acctID] = true
			}
		}
		if len(recentCountries) >= 2 {
			countries := make([]string, 0, len(recentCountries))
			for cc := range recentCountries {
				countries = append(countries, cc)
			}
			sort.Strings(countries)
			alerts = append(alerts, core.ExitLedgerAlert{
				Code:      "cross_country_teleport",
				Severity:  "high",
				AccountID: acctID,
				Message:   fmt.Sprintf("账号 %q 在 2 小时内跨国家切换出口（%s），可能触发跨国瞬移风控", accountDisplay(acctID), strings.Join(countries, " → ")),
				Detail:    "建议为该账号绑定同一国家/地区的稳定出口节点。",
			})
		}
		if len(recentHostingIPs) >= rapidHostingSwitchCount {
			alerts = append(alerts, core.ExitLedgerAlert{
				Code:      "rapid_hosting_switch",
				Severity:  "warning",
				AccountID: acctID,
				Message:   fmt.Sprintf("账号 %q 在 24 小时内切换了 %d 个机房/VPS 出口 IP，高频跳机房容易触发风控", accountDisplay(acctID), len(recentHostingIPs)),
				Detail:    "普通住宅 IP 的同区动态漂移属正常现象，但机房 IP 高频切换风险较高；建议固定单一稳定出口或升级住宅出口。",
			})
		}
	}

	// 3. Datacenter/hosting IP shared across multiple active accounts.
	hostingIPs := make([]string, 0, len(hostingIPAccounts))
	for ip := range hostingIPAccounts {
		hostingIPs = append(hostingIPs, ip)
	}
	sort.Strings(hostingIPs)
	for _, ip := range hostingIPs {
		accts := hostingIPAccounts[ip]
		if len(accts) >= 2 {
			alerts = append(alerts, core.ExitLedgerAlert{
				Code:     "hosting_multi_account",
				Severity: "warning",
				IP:       ip,
				Message:  fmt.Sprintf("机房/数据中心 IP（%s）近 7 天内被 %d 个账号混跑，机房多号共用易触发关联风控", ip, len(accts)),
				Detail:   "干净住宅出口可适度共用，但数据中心 IP 建议按账号独立绑定或改用干净住宅 IP。",
			})
		}
	}

	// Include current IP context if current hosting IP is already used by another account.
	_ = currentCountry
	_ = currentASN
	_ = currentHosting
	return alerts, bannedIPs
}

func (s *Service) buildExitLedgerViewLocked(list claudeAccountList, now time.Time) ExitLedgerView {
	ledger := s.loadExitLedgerLocked()
	curIP, curCountry, curASN, curHosting := s.currentExitMeta()
	alerts, bannedIPs := evaluateExitLedgerAlerts(ledger, list.Accounts, curIP, curCountry, curASN, curHosting, now)
	if alerts == nil {
		alerts = []core.ExitLedgerAlert{}
	}
	if bannedIPs == nil {
		bannedIPs = []string{}
	}
	return ExitLedgerView{
		CurrentIP:   curIP,
		CountryCode: curCountry,
		ASN:         curASN,
		IsHosting:   curHosting,
		ByAccount:   ledger.ByAccount,
		BannedIPs:   bannedIPs,
		Alerts:      alerts,
	}
}

// ExitLedgerAlerts implements core.ExitLedgerInspector for the positive Armor Scoring engine.
func (s *Service) ExitLedgerAlerts() []core.ExitLedgerAlert {
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return nil
	}
	view := s.buildExitLedgerViewLocked(list, time.Now())
	return view.Alerts
}

func (s *Service) handleGetExitLedger(c *gin.Context) {
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		core.RequestError(c, s.logger, err)
		return
	}
	view := s.buildExitLedgerViewLocked(list, time.Now())
	m.mu.Unlock()
	c.JSON(http.StatusOK, view)
}

// writeBrowserAccountFile persists guestID into /etc/workbench/browser-account
// without starting or restarting ws-browser.
func (s *Service) writeBrowserAccountFile(ctx context.Context, guestID string) error {
	guestID = strings.TrimSpace(guestID)
	if guestID == "" {
		guestID = "default"
	}
	if !core.ValidClaudeGuestID(guestID) {
		return errors.New("浏览器账号标识无效")
	}
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return nil
	}
	writeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	script := fmt.Sprintf(
		"set -euo pipefail\nsudo install -d -m 0755 /etc/workbench\nprintf '%%s\\n' %q | sudo tee /etc/workbench/browser-account >/dev/null\nsudo chmod 0644 /etc/workbench/browser-account\n",
		guestID,
	)
	if _, err := s.deps.Guest.GuestControl(writeCtx, script, "accounts"); err != nil {
		return fmt.Errorf("写入独立浏览器账号配置失败：%w", err)
	}
	return nil
}

// SwitchBrowserAccountProfile switches /etc/workbench/browser-account inside the running
// guest VM and restarts ws-browser so Chromium opens the target account's isolated
// --user-data-dir=/home/webuser/profiles/<guestID>.
func (s *Service) SwitchBrowserAccountProfile(ctx context.Context, guestID string) error {
	guestID = strings.TrimSpace(guestID)
	if guestID == "" {
		guestID = "default"
	}
	if !core.ValidClaudeGuestID(guestID) {
		return errors.New("浏览器账号标识无效")
	}
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return nil
	}
	switchCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	script := fmt.Sprintf(
		"set -euo pipefail\nsudo install -d -m 0755 /etc/workbench\nprintf '%%s\\n' %q | sudo tee /etc/workbench/browser-account >/dev/null\nsudo chmod 0644 /etc/workbench/browser-account\nsudo -n resolvectl flush-caches 2>/dev/null || true\nsudo systemctl restart ws-browser\n",
		guestID,
	)
	if _, err := s.deps.Guest.GuestControl(switchCtx, script, "accounts"); err != nil {
		return fmt.Errorf("切换独立浏览器 Profile 失败：%w", err)
	}
	return nil
}

func (s *Service) atomicSwitchAccount(ctx context.Context, requestedID string) error {
	targetID := strings.TrimSpace(requestedID)
	if targetID == "" {
		targetID = "default"
	}
	if s.deps.Runtime != nil {
		if !s.deps.Runtime.OpTryLock() {
			return errors.New("当前有环境操作正在执行，请稍后再试")
		}
		defer s.deps.Runtime.OpLocker().Unlock()
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return err
	}
	previousBrowserAccount := m.activeBrowserAccount
	guestID := "default"
	boundNode := ""
	accountKey := "default"
	if targetID != "default" {
		acct := list.findByIDOrGuestID(targetID)
		if acct == nil {
			m.mu.Unlock()
			return errors.New("未找到指定的 Claude 账号")
		}
		if acct.Banned {
			m.mu.Unlock()
			return errors.New("该账号已标记封禁，无法切换为活跃账号")
		}
		if acct.Archived {
			m.mu.Unlock()
			return errors.New("该账号已归档，请先恢复后再切换")
		}
		guestID = acct.guestID()
		boundNode = strings.TrimSpace(acct.BoundExitNode)
		accountKey = acct.ID
	} else {
		for i := range list.Accounts {
			if list.Accounts[i].Source == "default" && !list.Accounts[i].Archived && !list.Accounts[i].Banned {
				boundNode = strings.TrimSpace(list.Accounts[i].BoundExitNode)
				accountKey = list.Accounts[i].ID
				break
			}
		}
	}
	m.mu.Unlock()

	// 1. Stop ws-browser and write the target /etc/workbench/browser-account BEFORE
	// switching exit nodes so old account cookies/sockets can never start or fire
	// over the new exit IP (including if OnExitNodeChanged or AutoTimezone restarts services).
	needExitSwitch := boundNode != "" && s.deps.ExitSwitcher != nil &&
		(s.ClaudeExitBindingErrorByID(accountKey) != nil || (targetID == "default" && s.DefaultAccountBindingError() != nil))
	restoreID := previousBrowserAccount
	if restoreID == "" {
		restoreID = "default"
	}
	stoppedBrowserForSwitch := false
	wroteBrowserAccount := false
	if needExitSwitch && s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
		stopCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		_, stopErr := s.deps.Guest.GuestControl(stopCtx, "sudo systemctl stop ws-browser 2>/dev/null || true", "accounts")
		cancel()
		if stopErr != nil {
			return fmt.Errorf("原子切号前停止隔离浏览器失败：%w", stopErr)
		}
		stoppedBrowserForSwitch = true
		if err := s.writeBrowserAccountFile(ctx, guestID); err != nil {
			_ = s.SwitchBrowserAccountProfile(ctx, restoreID)
			return err
		}
		wroteBrowserAccount = true
	}

	// 2. Switch bound exit node if explicitly bound and not currently active.
	if needExitSwitch {
		if err := s.deps.ExitSwitcher(ctx, boundNode); err != nil {
			if stoppedBrowserForSwitch || wroteBrowserAccount {
				_ = s.SwitchBrowserAccountProfile(ctx, restoreID)
			}
			return fmt.Errorf("原子切号切换绑定出口节点 %q 失败：%w", boundNode, err)
		}
	}

	// 3. Switch isolated Chromium browser profile & flush guest DNS (starts ws-browser once on target guestID).
	if err := s.SwitchBrowserAccountProfile(ctx, guestID); err != nil {
		return err
	}

	// 4. Synchronize IDE guest account if wired and VM is running.
	if s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
		if err := s.deps.IDEAccountSwitcher(ctx, guestID); err != nil {
			s.logger.Warn("atomic switch IDE account sync skipped", "account_id", guestID, "err", err)
		}
	}

	// 5. Record the account's active exit IP observation in the Exit IP Ledger.
	curIP, curCountry, curASN, curHosting := s.currentExitMeta()
	m.mu.Lock()
	m.activeBrowserAccount = guestID
	if curIP != "" {
		if m.accountExitIP == nil {
			m.accountExitIP = map[string]string{}
		}
		m.accountExitIP[accountKey] = curIP
		s.recordAccountExitIPLocked(accountKey, curIP, curCountry, curASN, curHosting, time.Now())
	}
	m.mu.Unlock()
	return nil
}

func (s *Service) hasLiveTerminalForAccount(accountID string) bool {
	if s.deps.Terminals == nil || accountID == "" {
		return false
	}
	for _, snap := range s.deps.Terminals.TerminalSnapshots() {
		if closed, _ := snap["closed"].(bool); closed {
			continue
		}
		if id, _ := snap["claude_account_id"].(string); id == accountID {
			return true
		}
	}
	return false
}

func (s *Service) mutateAccountLifecycle(action, id string) error {
	if !core.ValidClaudeID(id) {
		return errors.New("未找到有效的 Claude 账号 ID")
	}
	s.deps.Runtime.OpLocker().Lock()
	defer s.deps.Runtime.OpLocker().Unlock()
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return err
	}
	acct := list.find(id)
	if acct == nil {
		return errors.New("未找到指定的 Claude 账号")
	}
	now := time.Now()
	switch action {
	case "mark_banned":
		acct.Banned = true
		acct.BannedAt = now.Unix()
		acct.Enabled = false
		s.markAccountBannedInLedgerLocked(acct.ID, true, now, list.Accounts)
	case "unmark_banned":
		acct.Banned = false
		acct.BannedAt = 0
		s.markAccountBannedInLedgerLocked(acct.ID, false, now, list.Accounts)
	case "archive":
		if s.hasLiveTerminalForAccount(acct.ID) {
			return errors.New("请先关闭该账号正在运行的终端会话，再归档账号")
		}
		acct.Archived = true
		acct.ArchivedAt = now.Unix()
		acct.Enabled = false
	case "restore":
		acct.Archived = false
		acct.ArchivedAt = 0
	case "remove":
		if s.hasLiveTerminalForAccount(acct.ID) {
			return errors.New("请先关闭该账号正在运行的终端会话，再移除账号")
		}
		if !acct.Archived && !acct.Banned && acct.Email != "" {
			return errors.New("请先归档或标记封禁后再彻底移除账号记录")
		}
		list.Accounts = slices.DeleteFunc(list.Accounts, func(a ClaudeAccount) bool { return a.ID == id })
		delete(m.attempted, id)
	default:
		return errors.New("未知账号生命周期操作")
	}
	return s.saveClaudeAccounts(list)
}
