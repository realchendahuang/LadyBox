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
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	exitLedgerFile           = "exit-ip-ledger.json"
	maxExitLedgerPerAccount  = 32
	maxBannedIPs             = 512
	bannedIPRetentionTTL     = 180 * 24 * time.Hour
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

// effectiveAccountExitMetaLocked resolves the actual exit IP metadata used by
// accountID. When accountID is actively routed over a dedicated concurrent exit
// node distinct from the global Selected node, it never attributes the global
// node's exit IP/country to accountID (preventing false cross-country teleport
// or shared-hosting alerts across isolated multi-exit accounts).
func (s *Service) effectiveAccountExitMetaLocked(list claudeAccountList, accountID string) (ip, country, asn string, isHosting bool) {
	id := strings.TrimSpace(accountID)
	var acct *ClaudeAccount
	if id == "" || id == "default" {
		for i := range list.Accounts {
			if list.Accounts[i].Source == "default" && !list.Accounts[i].Archived && !list.Accounts[i].Banned {
				acct = &list.Accounts[i]
				break
			}
		}
	} else {
		acct = list.findByIDOrGuestID(id)
	}
	if acct != nil {
		bound := strings.TrimSpace(acct.BoundExitNode)
		if bound != "" {
			if profile := s.profileDir(); profile != "" {
				if store, err := managedproxy.Load(profile); err == nil {
					if target, ok := store.FindByIDOrName(bound); ok && store.Selected != "" && target.ID != store.Selected && s.hasActiveConcurrentExit(acct.ID, target.ID) {
						if pol, hasPol := store.ExitPolicies[target.ID]; hasPol {
							pol = pol.Normalized()
							ip = strings.TrimSpace(pol.IP)
							country = strings.ToUpper(strings.TrimSpace(pol.CountryCode))
							asn = strings.TrimSpace(pol.ASN)
							_, asnHosting := exitpolicy.ClassifyHostingASN(asn)
							_, orgHosting := exitpolicy.ClassifyHostingOrg(asn)
							isHosting = asnHosting || orgHosting
						}
						return ip, country, asn, isHosting
					}
				}
			}
		}
	}
	return s.currentExitMeta()
}

func (s *Service) needsGlobalExitSwitchForBrowser(accountKey, boundNode string, isDefault bool) bool {
	bound := strings.TrimSpace(boundNode)
	if bound == "" || !s.hasExitSwitcher() {
		return false
	}
	// Host-native Electron browser partitions route per-account traffic through
	// DialAccountHostContext -> AccountEgressRouter, so active concurrent exits
	// already isolate browser egress without switching the global proxy node.
	if s.hostBrowser() != nil {
		return s.ClaudeExitBindingErrorByID(accountKey) != nil || (isDefault && s.DefaultAccountBindingError() != nil)
	}
	// VNC Linux guest browser (ws-browser.service) runs in the root VM network
	// namespace (192.168.105.2) and always exits via the global Selected node,
	// so it must switch the global exit node whenever boundNode != Selected even
	// when concurrent CLI/IDE netns exits are active.
	p, err := managedproxy.Load(s.profileDir())
	if err != nil || p.Selected == "" {
		return true
	}
	selected, okSel := p.Find(p.Selected)
	target, okTgt := p.FindByIDOrName(bound)
	if !okSel || !okTgt {
		return true
	}
	return target.ID != selected.ID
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
	pruneBannedIPsLocked(&ledger, now)
	_ = s.saveExitLedgerLocked(ledger)
}

func pruneBannedIPsLocked(ledger *ExitLedgerData, now time.Time) bool {
	if ledger == nil || len(ledger.BannedIPs) == 0 {
		return false
	}
	changed := false
	cutoff := now.Add(-bannedIPRetentionTTL).Unix()
	for ip, ts := range ledger.BannedIPs {
		if strings.TrimSpace(ip) == "" || (ts > 0 && ts < cutoff) {
			delete(ledger.BannedIPs, ip)
			changed = true
		}
	}
	if len(ledger.BannedIPs) <= maxBannedIPs {
		return changed
	}
	type bannedEntry struct {
		ip string
		ts int64
	}
	entries := make([]bannedEntry, 0, len(ledger.BannedIPs))
	for ip, ts := range ledger.BannedIPs {
		entries = append(entries, bannedEntry{ip: ip, ts: ts})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].ts != entries[j].ts {
			return entries[i].ts < entries[j].ts
		}
		return entries[i].ip < entries[j].ip
	})
	evictCount := len(entries) - maxBannedIPs
	for i := 0; i < evictCount; i++ {
		delete(ledger.BannedIPs, entries[i].ip)
		changed = true
	}
	return changed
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
	pruneBannedIPsLocked(&ledger, now)
	_ = s.saveExitLedgerLocked(ledger)
}

func (s *Service) removeAccountFromLedgerLocked(accountID, guestID string, wasBanned bool, remainingAccounts []ClaudeAccount, now time.Time) {
	ledger := s.loadExitLedgerLocked()
	changed := false
	removedIPs := map[string]bool{}
	collectAndDelete := func(key string) {
		if key == "" {
			return
		}
		if entries, ok := ledger.ByAccount[key]; ok {
			for _, obs := range entries {
				if obs.IP != "" {
					removedIPs[obs.IP] = true
				}
			}
			delete(ledger.ByAccount, key)
			changed = true
		}
	}
	collectAndDelete(accountID)
	if guestID != "" && guestID != "default" && guestID != accountID {
		collectAndDelete(guestID)
	}
	// Preserve 180-day banned-IP tombstones when deleting a banned account so
	// deleting the account record never erases contagion protection. Only an
	// explicit unmark_banned action (or 180-day TTL expiry) clears BannedIPs.
	if wasBanned && len(removedIPs) > 0 {
		for ip := range removedIPs {
			if ledger.BannedIPs[ip] == 0 {
				ledger.BannedIPs[ip] = now.Unix()
				changed = true
			}
		}
	}
	_ = remainingAccounts
	if pruneBannedIPsLocked(&ledger, now) {
		changed = true
	}
	if changed {
		_ = s.saveExitLedgerLocked(ledger)
	}
}

// IsBannedExitIP reports whether ip hits a still-valid banned-account exit IP
// tombstone or any currently banned account's recorded exit history.
func (s *Service) IsBannedExitIP(ip string) bool {
	target := strings.TrimSpace(ip)
	if target == "" {
		return false
	}
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()
	ledger := s.loadExitLedgerLocked()
	now := time.Now()
	if pruneBannedIPsLocked(&ledger, now) {
		_ = s.saveExitLedgerLocked(ledger)
	}
	if _, ok := ledger.BannedIPs[target]; ok {
		return true
	}
	if list, err := s.loadClaudeAccounts(); err == nil {
		for _, a := range list.Accounts {
			if !a.Banned {
				continue
			}
			for _, obs := range ledger.ByAccount[a.ID] {
				if obs.IP == target {
					return true
				}
			}
		}
	}
	return false
}

// RecordAccountLiveExit records a live probed exit observation for accountID
// (accepting account ID, guest ProfileID, or "default") and evaluates whether
// this live exit hits a banned IP tombstone or triggers a 2h cross-country jump.
func (s *Service) RecordAccountLiveExit(accountID, ip, country, asn string, isHosting bool) (bannedHit bool, crossCountryHit bool, detail string) {
	ip = strings.TrimSpace(ip)
	country = strings.ToUpper(strings.TrimSpace(country))
	asn = strings.TrimSpace(asn)
	if ip == "" {
		return false, false, ""
	}
	now := time.Now()
	m := &s.state
	m.mu.Lock()
	defer m.mu.Unlock()

	list, _ := s.loadClaudeAccounts()
	acctKey := strings.TrimSpace(accountID)
	if acctKey == "" {
		acctKey = "default"
	} else if acctKey != "default" {
		if a := list.findByIDOrGuestID(acctKey); a != nil {
			acctKey = a.ID
		}
	} else {
		for i := range list.Accounts {
			if list.Accounts[i].Source == "default" && !list.Accounts[i].Archived && !list.Accounts[i].Banned {
				acctKey = list.Accounts[i].ID
				break
			}
		}
	}

	ledger := s.loadExitLedgerLocked()
	pruneBannedIPsLocked(&ledger, now)

	// Check banned-IP contagion before mutating history.
	if _, ok := ledger.BannedIPs[ip]; ok {
		bannedHit = true
		detail = fmt.Sprintf("出口 IP（%s）命中已封禁账号黑名单（180 天冷却隔离）", ip)
	} else {
		for _, a := range list.Accounts {
			if !a.Banned {
				continue
			}
			for _, obs := range ledger.ByAccount[a.ID] {
				if obs.IP == ip {
					bannedHit = true
					detail = fmt.Sprintf("出口 IP（%s）曾关联已封禁账号，存在高风险连坐隐患", ip)
					break
				}
			}
			if bannedHit {
				break
			}
		}
	}

	// Check 2-hour cross-country travel guard against existing account history.
	if country != "" {
		for _, obs := range ledger.ByAccount[acctKey] {
			if now.Sub(obs.LastSeen) <= crossCountryWindow && obs.CountryCode != "" && !strings.EqualFold(obs.CountryCode, country) {
				crossCountryHit = true
				if detail == "" {
					detail = fmt.Sprintf("账号 2 小时内出口国家由 %s 跳变至 %s，触发跨国瞬移风控保护", obs.CountryCode, country)
				}
				break
			}
		}
	}

	s.recordAccountExitIPLocked(acctKey, ip, country, asn, isHosting, now)
	return bannedHit, crossCountryHit, detail
}

func (s *Service) targetAccountExitMetaLocked(list claudeAccountList, accountKey, boundNode string) (ip, country string) {
	bound := strings.TrimSpace(boundNode)
	if bound != "" {
		if profile := s.profileDir(); profile != "" {
			if store, err := managedproxy.Load(profile); err == nil {
				if target, ok := store.FindByIDOrName(bound); ok {
					if store.Selected == "" || target.ID != store.Selected {
						if pol, hasPol := store.ExitPolicies[target.ID]; hasPol {
							pol = pol.Normalized()
							return strings.TrimSpace(pol.IP), strings.ToUpper(strings.TrimSpace(pol.CountryCode))
						}
						return "", ""
					}
				}
			}
		}
	}
	curIP, curCountry, _, _ := s.effectiveAccountExitMetaLocked(list, accountKey)
	return curIP, curCountry
}

func (s *Service) preflightAccountExitSafetyLocked(list claudeAccountList, accountKey, targetIP, targetCountry string, now time.Time) error {
	targetIP = strings.TrimSpace(targetIP)
	targetCountry = strings.ToUpper(strings.TrimSpace(targetCountry))
	if targetIP == "" && targetCountry == "" {
		return nil
	}
	ledger := s.loadExitLedgerLocked()
	if pruneBannedIPsLocked(&ledger, now) {
		_ = s.saveExitLedgerLocked(ledger)
	}
	if targetIP != "" {
		if _, banned := ledger.BannedIPs[targetIP]; banned {
			return fmt.Errorf("当前出口 IP（%s）曾关联已封禁账号（180 天黑名单隔离），已拒绝启动或切换；请更换全新干净出口节点", targetIP)
		}
		for _, a := range list.Accounts {
			if !a.Banned {
				continue
			}
			for _, obs := range ledger.ByAccount[a.ID] {
				if obs.IP == targetIP {
					return fmt.Errorf("当前出口 IP（%s）曾关联已封禁账号，已拒绝启动或切换；请更换全新干净出口节点", targetIP)
				}
			}
		}
	}
	if targetCountry != "" && accountKey != "" {
		for _, obs := range ledger.ByAccount[accountKey] {
			if now.Sub(obs.LastSeen) <= crossCountryWindow && obs.CountryCode != "" && !strings.EqualFold(obs.CountryCode, targetCountry) {
				return fmt.Errorf("该账号在 2 小时内刚在 %s 使用过，当前目标出口位于 %s，触发跨国瞬移保护；请切回同地区节点或等待冷却后再操作", obs.CountryCode, targetCountry)
			}
		}
	}
	return nil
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
			isHost := obs.IsHosting || asnHosting || orgHosting || (currentHosting && currentIP != "" && obs.IP == currentIP)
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

// SwitchBrowserAccountProfile stops ws-browser, writes /etc/workbench/browser-account
// inside the running guest VM, flushes DNS cache, restarts ws-browser on the target
// account's isolated --user-data-dir=/home/webuser/profiles/<guestID>, and waits
// briefly for its local /audit endpoint (127.0.0.1:18500) to listen.
func (s *Service) SwitchBrowserAccountProfile(ctx context.Context, guestID string) error {
	guestID = strings.TrimSpace(guestID)
	if guestID == "" {
		guestID = "default"
	}
	if !core.ValidClaudeGuestID(guestID) {
		return errors.New("浏览器账号标识无效")
	}
	if hb := s.hostBrowser(); hb != nil {
		switchCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		if err := hb.SwitchHostAccount(switchCtx, guestID); err != nil {
			s.logger.Warn("switch host browser account partition failed", "guest_id", guestID, "err", err)
			return errors.New("切换宿主独立浏览器账号分区失败，请确认应用运行正常后重试")
		}
		if s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
			script := fmt.Sprintf(
				"set -euo pipefail\nsudo install -d -m 0755 /etc/workbench\nprintf '%%s\\n' %q | sudo tee /etc/workbench/browser-account >/dev/null\nsudo chmod 0644 /etc/workbench/browser-account\nsudo -n resolvectl flush-caches 2>/dev/null || true\n",
				guestID,
			)
			if _, err := s.deps.Guest.GuestControl(switchCtx, script, "accounts"); err != nil {
				s.logger.Warn("sync browser-account in headless guest failed", "guest_id", guestID, "err", err)
			}
		}
		return nil
	}
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return nil
	}
	switchCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	script := fmt.Sprintf(
		"set -euo pipefail\nsudo systemctl stop ws-browser 2>/dev/null || true\nsudo install -d -m 0755 /etc/workbench\nprintf '%%s\\n' %q | sudo tee /etc/workbench/browser-account >/dev/null\nsudo chmod 0644 /etc/workbench/browser-account\nsudo -n resolvectl flush-caches 2>/dev/null || true\nsudo systemctl start ws-browser\nfor _ in $(seq 1 30); do\n  if (echo >/dev/tcp/127.0.0.1/18500) 2>/dev/null; then break; fi\n  sleep 0.1\ndone\n",
		guestID,
	)
	if _, err := s.deps.Guest.GuestControl(switchCtx, script, "accounts"); err != nil {
		s.logger.Warn("switch browser account profile failed", "guest_id", guestID, "err", err)
		return errors.New("切换独立浏览器账号配置失败，请确认隔离环境运行正常后重试")
	}
	return nil
}

func (s *Service) currentSelectedExitNode() string {
	profile := s.profileDir()
	if profile == "" {
		return ""
	}
	p, err := managedproxy.Load(profile)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(p.Selected)
}

// rollbackCrossExitSwitch restores the previous browser profile, IDE account,
// exit node (if already modified on disk), and re-runs Safety.RunSafetyCheck()
// when appropriate so a failed cross-exit switch never strands a previously
// healthy account permanently offline.
func (s *Service) rollbackCrossExitSwitch(
	ctx context.Context,
	restoreBrowserID string,
	previousExitNode string,
	switchedBrowser bool,
	ideAttempted bool,
	wasNetworkPaused bool,
) {
	if s.lifetimeContext().Err() != nil {
		return
	}
	base := context.WithoutCancel(ctx)
	rollbackCtx, cancel := context.WithTimeout(base, 25*time.Second)
	defer cancel()

	if switchedBrowser {
		if err := s.SwitchBrowserAccountProfile(rollbackCtx, restoreBrowserID); err != nil {
			s.logger.Warn("rollback browser account profile failed", "restore_id", restoreBrowserID, "err", err)
		}
	}

	curSelected := s.currentSelectedExitNode()
	exitChanged := previousExitNode != "" && curSelected != "" && curSelected != previousExitNode

	if exitChanged && s.hasExitSwitcher() {
		restoreBeforeCheck := func(cbCtx context.Context) error {
			if ideAttempted && s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
				if err := s.deps.IDEAccountSwitcher(cbCtx, restoreBrowserID); err != nil {
					s.logger.Warn("rollback IDE account sync failed", "restore_id", restoreBrowserID, "err", err)
				}
			}
			return nil
		}
		if err := s.switchExitNodeWithPreparedBrowser(rollbackCtx, previousExitNode, restoreBeforeCheck, switchedBrowser); err != nil {
			s.logger.Warn("rollback previous exit node failed", "previous_node", previousExitNode, "err", err)
			if s.deps.Safety != nil && !wasNetworkPaused {
				if checkErr := s.deps.Safety.RunSafetyCheck(); checkErr != nil {
					s.logger.Warn("rollback safety check after exit restore failure failed", "err", checkErr)
				}
			}
			return
		}
		// SelectExitNodeWithBeforeCheck runs Safety.RunSafetyCheck() internally when
		// unpaused; fallback ExitSwitcher fakes in tests may not, so ensure safety
		// recovery runs when ExitSwitcherWithBeforeCheck is not wired.
		if s.deps.ExitSwitcherWithBeforeCheck == nil && s.deps.Safety != nil && !wasNetworkPaused {
			if checkErr := s.deps.Safety.RunSafetyCheck(); checkErr != nil {
				s.logger.Warn("rollback safety check failed", "err", checkErr)
			}
		}
		return
	}

	if ideAttempted && s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
		if err := s.deps.IDEAccountSwitcher(rollbackCtx, restoreBrowserID); err != nil {
			s.logger.Warn("rollback IDE account sync failed", "restore_id", restoreBrowserID, "err", err)
		}
	}
	if s.deps.Safety != nil && !wasNetworkPaused {
		if checkErr := s.deps.Safety.RunSafetyCheck(); checkErr != nil {
			s.logger.Warn("rollback safety check failed", "err", checkErr)
		}
	}
}

func (s *Service) ideActiveAccountID() string {
	profile := s.profileDir()
	if profile == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(profile, "ide-state.json"))
	if err != nil {
		return ""
	}
	var st struct {
		ActiveAccountID string `json:"active_account_id"`
	}
	if json.Unmarshal(raw, &st) != nil {
		return ""
	}
	return strings.TrimSpace(st.ActiveAccountID)
}

func appendPendingGuestRemoval(list *claudeAccountList, guestID string) {
	if list == nil || !core.ValidClaudeID(guestID) {
		return
	}
	if slices.Contains(list.PendingGuestRemovals, guestID) {
		return
	}
	list.PendingGuestRemovals = append(list.PendingGuestRemovals, guestID)
}

func (s *Service) buildRemoveAccountCleanupScript(guestID string) (string, error) {
	if !core.ValidClaudeID(guestID) {
		return "", errors.New("账号隔离目录标识无效")
	}
	ideAction := "sudo systemctl restart ws-ide 2>/dev/null || true"
	if s.profileDir() != "" && s.DefaultAccountBindingError() != nil {
		ideAction = "sudo systemctl stop ws-ide 2>/dev/null || true"
	}
	script := fmt.Sprintf(`set -euo pipefail
id=%q
	if [ -f /etc/workbench/browser-account ] && [ "$(tr -d ' \t\r\n' </etc/workbench/browser-account 2>/dev/null || true)" = "$id" ]; then
  if [ ! -f /etc/workbench/host-browser-mode ]; then
    sudo systemctl stop ws-browser 2>/dev/null || true
  fi
  printf 'default\n' | sudo tee /etc/workbench/browser-account >/dev/null
  sudo chmod 0644 /etc/workbench/browser-account
  sudo rm -rf -- "/home/webuser/profiles/$id"
  if [ ! -f /etc/workbench/host-browser-mode ]; then
    sudo systemctl start ws-browser 2>/dev/null || true
  fi
else
  sudo rm -rf -- "/home/webuser/profiles/$id"
fi
if [ -f /etc/workbench/ide-account.env ] && grep -qx "IDE_ACCOUNT_ID=$id" /etc/workbench/ide-account.env 2>/dev/null; then
  sudo rm -f /etc/workbench/ide-account.env
  if sudo systemctl is-active --quiet ws-ide; then
    %s
  fi
  printf 'IDE_ACCOUNT_MATCHED\n'
fi
rm -rf -- "$HOME/.local/share/workbench/claude-accounts/$id"
`, guestID, ideAction)
	if profileDir := s.profileDir(); profileDir != "" {
		gp, err := guestprofile.Load(profileDir)
		if err != nil {
			return "", fmt.Errorf("无法读取隔离环境配置，未清理客机账号目录：%w", err)
		}
		script = gp.Linux(script)
	}
	return script, nil
}

func (s *Service) cleanupRemovedAccountGuestDirs(ctx context.Context, guestID string) (bool, error) {
	if !core.ValidClaudeID(guestID) {
		return false, errors.New("账号隔离目录标识无效")
	}
	if hb := s.hostBrowser(); hb != nil {
		cleanHostCtx, cleanHostCancel := context.WithTimeout(ctx, 8*time.Second)
		if err := hb.CleanupHostAccount(cleanHostCtx, guestID); err != nil {
			s.logger.Warn("cleanup removed host browser account partition failed", "guest_id", guestID, "err", err)
		}
		cleanHostCancel()
	}
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return false, nil
	}
	script, err := s.buildRemoveAccountCleanupScript(guestID)
	if err != nil {
		return false, err
	}
	cleanCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestControl(cleanCtx, script, "accounts")
	if err != nil {
		s.logger.Warn("cleanup removed account guest directories failed", "guest_id", guestID, "err", err)
		return false, errors.New("清理隔离环境内的账号登录目录失败，请确认环境就绪后重试")
	}
	return strings.Contains(string(out), "IDE_ACCOUNT_MATCHED"), nil
}

func (s *Service) triggerPendingGuestRemovalsFlush() {
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
		return
	}
	if !s.pendingRemovalsFlushing.CompareAndSwap(false, true) {
		return
	}
	if !s.spawnBackground(s.lifetimeContext(), func(ctx context.Context) {
		defer s.pendingRemovalsFlushing.Store(false)
		_ = s.FlushPendingGuestRemovals(ctx)
	}) {
		s.pendingRemovalsFlushing.Store(false)
	}
}

// FlushPendingGuestRemovals idempotently cleans up guest directories queued while
// the VM was stopped or unreachable, clearing each entry only after cleanup succeeds.
func (s *Service) FlushPendingGuestRemovals(ctx context.Context) error {
	if s.deps.Guest == nil || s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
		return nil
	}
	s.pendingRemovalsMu.Lock()
	defer s.pendingRemovalsMu.Unlock()

	if ctx == nil {
		ctx = s.lifetimeContext()
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil || len(list.PendingGuestRemovals) == 0 {
		m.mu.Unlock()
		return err
	}
	pending := append([]string(nil), list.PendingGuestRemovals...)
	activeGuestIDs := make(map[string]bool, len(list.Accounts))
	for _, a := range list.Accounts {
		activeGuestIDs[a.ID] = true
		if gid := a.guestID(); gid != "" && gid != "default" {
			activeGuestIDs[gid] = true
		}
	}
	m.mu.Unlock()

	cleaned := make(map[string]bool, len(pending))
	var firstErr error
	for _, guestID := range pending {
		if ctx.Err() != nil || s.lifetimeContext().Err() != nil {
			break
		}
		if !core.ValidClaudeID(guestID) || activeGuestIDs[guestID] {
			cleaned[guestID] = true
			continue
		}
		switchedIDE := false
		if s.deps.IDEAccountSwitcher != nil && s.ideActiveAccountID() == guestID {
			if err := s.deps.IDEAccountSwitcher(ctx, "default"); err != nil {
				s.logger.Warn("switch IDE account to default during pending removal failed", "guest_id", guestID, "err", err)
			} else {
				switchedIDE = true
			}
		}
		ideMatched, cleanErr := s.cleanupRemovedAccountGuestDirs(ctx, guestID)
		if cleanErr != nil {
			if firstErr == nil {
				firstErr = cleanErr
			}
			continue
		}
		if ideMatched && !switchedIDE && s.deps.IDEAccountSwitcher != nil {
			if err := s.deps.IDEAccountSwitcher(ctx, "default"); err != nil {
				s.logger.Warn("sync IDE account to default after guest cleanup failed", "guest_id", guestID, "err", err)
			}
		}
		cleaned[guestID] = true
	}

	if len(cleaned) > 0 {
		m.mu.Lock()
		reloaded, loadErr := s.loadClaudeAccounts()
		if loadErr == nil {
			remaining := make([]string, 0, len(reloaded.PendingGuestRemovals))
			for _, id := range reloaded.PendingGuestRemovals {
				if !cleaned[id] {
					remaining = append(remaining, id)
				}
			}
			reloaded.PendingGuestRemovals = remaining
			if cleaned[m.activeBrowserAccount] {
				m.activeBrowserAccount = "default"
			}
			if saveErr := s.saveClaudeAccounts(reloaded); saveErr != nil && firstErr == nil {
				firstErr = saveErr
			}
		}
		m.mu.Unlock()
	}
	return firstErr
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
	targetIP, targetCountry := s.targetAccountExitMetaLocked(list, accountKey, boundNode)
	if preflightErr := s.preflightAccountExitSafetyLocked(list, accountKey, targetIP, targetCountry, time.Now()); preflightErr != nil {
		m.mu.Unlock()
		return preflightErr
	}
	m.mu.Unlock()

	// 1. When changing bound exit nodes, close the egress gate first so zero
	// outbound traffic can leak during transition, then stop old ws-browser, write
	// the target /etc/workbench/browser-account, and start the target ws-browser
	// while the gate stays closed. That way ExitSwitcher -> beforeCheck can switch
	// ws-ide synchronously while the gate is still closed, and RunSafetyCheck() can
	// reach 127.0.0.1:18500/audit on the new account profile before reopening the gate.
	needExitSwitch := s.needsGlobalExitSwitchForBrowser(accountKey, boundNode, targetID == "default")
	if needExitSwitch {
		// Preflight bound node existence BEFORE closing the egress gate or restarting
		// ws-browser so a deleted subscription node never interrupts healthy outbound networking.
		if err := s.validateBoundExitNodeAvailable(boundNode); err != nil {
			return err
		}
	}
	restoreID := previousBrowserAccount
	if restoreID == "" {
		restoreID = "default"
	}
	wasNetworkPaused := s.deps.Safety != nil && s.deps.Safety.NetworkPaused()
	previousExitNode := s.currentSelectedExitNode()
	switchedBrowserUnderClosedGate := false
	ideSwitchedUnderClosedGate := false
	if needExitSwitch {
		if s.deps.Safety != nil {
			s.deps.Safety.CancelMonitor()
			if revokeErr := s.deps.Safety.RevokeNetworkNow("原子切号切换绑定出口中，外网暂时关闭", false); revokeErr != nil {
				s.logger.Warn("atomic switch revoke gate failed", "account_id", guestID, "node", boundNode, "err", revokeErr)
				if !wasNetworkPaused {
					_ = s.deps.Safety.RunSafetyCheck()
				}
				return userFacingError("原子切号前关闭外网失败", revokeErr)
			}
		}
		if s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
			if err := s.SwitchBrowserAccountProfile(ctx, guestID); err != nil {
				s.rollbackCrossExitSwitch(ctx, restoreID, previousExitNode, true, false, wasNetworkPaused)
				return err
			}
			switchedBrowserUnderClosedGate = true
		}

		// 2. Switch bound exit node and synchronously switch ws-ide inside beforeCheck
		// while the egress gate remains closed so old ws-ide never runs on the new IP.
		var ideErr error
		ideAttempted := false
		beforeCheck := func(cbCtx context.Context) error {
			if s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
				ideAttempted = true
				if err := s.deps.IDEAccountSwitcher(cbCtx, guestID); err != nil {
					ideErr = err
					return err
				}
				ideSwitchedUnderClosedGate = true
			}
			return nil
		}
		switchErr := s.switchExitNodeWithPreparedBrowser(ctx, boundNode, beforeCheck, switchedBrowserUnderClosedGate)
		if switchErr != nil {
			s.logger.Warn("atomic switch exit node failed", "account_id", guestID, "node", boundNode, "ide_err", ideErr, "err", switchErr)
			s.rollbackCrossExitSwitch(ctx, restoreID, previousExitNode, switchedBrowserUnderClosedGate, ideAttempted, wasNetworkPaused)
			if ideErr != nil {
				return userFacingError("原子切号同步工作区账号失败，已回滚原出口与账号", ideErr)
			}
			return userFacingError(fmt.Sprintf("原子切号切换绑定出口节点 %q 失败", boundNode), switchErr)
		}
	}

	// 3. For same-exit account switches (or if browser was not yet switched), switch
	// isolated Chromium browser profile & flush guest DNS now.
	if !switchedBrowserUnderClosedGate {
		if err := s.SwitchBrowserAccountProfile(ctx, guestID); err != nil {
			return err
		}
	}

	// 4. Synchronize IDE guest account for same-exit switches (cross-exit switches
	// already completed IDE sync inside beforeCheck under the closed gate).
	if !ideSwitchedUnderClosedGate && s.deps.IDEAccountSwitcher != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
		if err := s.deps.IDEAccountSwitcher(ctx, guestID); err != nil {
			s.logger.Warn("atomic switch IDE account sync failed", "account_id", guestID, "err", err)
			if !switchedBrowserUnderClosedGate {
				_ = s.SwitchBrowserAccountProfile(ctx, restoreID)
			}
			return userFacingError("原子切号同步工作区账号失败，已回滚浏览器账号", err)
		}
	}

	// 5. Record the account's active exit IP observation in the Exit IP Ledger,
	// synchronize terminal scheduling affinity, and broadcast panel state.
	m.mu.Lock()
	latestList, listLoadErr := s.loadClaudeAccounts()
	if listLoadErr != nil {
		latestList = list
	}
	curIP, curCountry, curASN, curHosting := s.effectiveAccountExitMetaLocked(latestList, accountKey)
	m.activeBrowserAccount = guestID
	m.lastPick = accountKey
	clear(m.recent)
	if curIP != "" {
		if m.accountExitIP == nil {
			m.accountExitIP = map[string]string{}
		}
		m.accountExitIP[accountKey] = curIP
		s.recordAccountExitIPLocked(accountKey, curIP, curCountry, curASN, curHosting, time.Now())
	}
	m.mu.Unlock()
	s.publishSnapshot()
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

func (s *Service) mutateAccountLifecycle(ctx context.Context, action, id string) error {
	if !core.ValidClaudeID(id) {
		return badRequest("未找到有效的 Claude 账号 ID")
	}
	s.deps.Runtime.OpLocker().Lock()
	defer s.deps.Runtime.OpLocker().Unlock()
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return err
	}
	acct := list.find(id)
	if acct == nil {
		m.mu.Unlock()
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
			m.mu.Unlock()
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
			m.mu.Unlock()
			return errors.New("请先关闭该账号正在运行的终端会话，再移除账号")
		}
		if !acct.Archived && !acct.Banned && acct.Email != "" {
			m.mu.Unlock()
			return errors.New("请先归档或标记封禁后再彻底移除账号记录")
		}
		removedSource := acct.Source
		removedGuestID := acct.guestID()
		removedWasBanned := acct.Banned
		needsGuestCleanup := removedSource != "default" && core.ValidClaudeID(removedGuestID)
		online := s.deps.Guest != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady()
		if needsGuestCleanup && online {
			ideActive := s.ideActiveAccountID()
			m.mu.Unlock()
			switchedIDE := false
			if s.deps.IDEAccountSwitcher != nil && (ideActive == id || ideActive == removedGuestID) {
				if ideErr := s.deps.IDEAccountSwitcher(ctx, "default"); ideErr != nil {
					s.logger.Warn("switch active IDE account to default on remove failed", "account_id", id, "guest_id", removedGuestID, "err", ideErr)
				} else {
					switchedIDE = true
				}
			}
			ideMatched, cleanErr := s.cleanupRemovedAccountGuestDirs(ctx, removedGuestID)
			if cleanErr != nil {
				return cleanErr
			}
			if ideMatched && !switchedIDE && s.deps.IDEAccountSwitcher != nil {
				if ideErr := s.deps.IDEAccountSwitcher(ctx, "default"); ideErr != nil {
					s.logger.Warn("sync active IDE account to default after guest cleanup failed", "account_id", id, "guest_id", removedGuestID, "err", ideErr)
				}
			}
			m.mu.Lock()
			list, err = s.loadClaudeAccounts()
			if err != nil {
				m.mu.Unlock()
				return err
			}
			if list.find(id) == nil {
				m.mu.Unlock()
				return nil
			}
		} else if needsGuestCleanup {
			// VM is stopped or unreachable: record the guest profile ID so the next
			// VM boot / panel refresh / discovery idempotently removes guest dirs,
			// and clean up any host-native browser partition immediately after unlock.
			appendPendingGuestRemoval(&list, removedGuestID)
			if hb := s.hostBrowser(); hb != nil {
				defer func(cleanID string) {
					cleanCtx, cleanCancel := context.WithTimeout(context.WithoutCancel(ctx), 8*time.Second)
					_ = hb.CleanupHostAccount(cleanCtx, cleanID)
					cleanCancel()
				}(removedGuestID)
			}
		}
		list.Accounts = slices.DeleteFunc(list.Accounts, func(a ClaudeAccount) bool { return a.ID == id })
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
		if removedGuestID != "" && removedGuestID != "default" && m.activeBrowserAccount == removedGuestID {
			m.activeBrowserAccount = "default"
		}
		s.removeAccountFromLedgerLocked(id, removedGuestID, removedWasBanned, list.Accounts, now)
	default:
		m.mu.Unlock()
		return badRequest("未知账号生命周期操作")
	}
	err = s.saveClaudeAccounts(list)
	m.mu.Unlock()
	return err
}
