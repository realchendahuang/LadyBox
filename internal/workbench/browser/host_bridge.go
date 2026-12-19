package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/clipboardfiles"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	wbproxy "github.com/sylvinus/agent-vm/internal/workbench/proxy"
)

const (
	EnvHostBrowserURL   = "CAGE_HOST_BROWSER_URL"
	EnvHostBrowserToken = "CAGE_HOST_BROWSER_TOKEN" //nolint:gosec // Environment variable name, not a hardcoded credential.
	EnvHostBrowserMode  = "CAGE_HOST_BROWSER_MODE"

	HostBrowserModeElectron = "electron"
	BrowserModeHostNative   = "host-native"
	BrowserModeVNC          = "vnc"
)

// HostBrowserConfig describes the host Electron embedded Chromium control service.
type HostBrowserConfig struct {
	URL   string `json:"host_browser_url"`
	Token string `json:"host_browser_token"`
	Mode  string `json:"host_browser_mode"`
}

// AccountBrowserPolicy holds per-account timezone and language settings pushed
// to the host Electron browser so multi-account partitions never share locale state.
type AccountBrowserPolicy struct {
	Timezone        string `json:"timezone"`
	Language        string `json:"language"`
	AcceptLanguages string `json:"accept_languages"`
}

// RuntimePolicy is pushed via POST /runtime-policy to the host Electron browser
// control server on startup, reconnect, gate transitions, proxy switches,
// account switches, and loopback allowlist updates.
type RuntimePolicy struct {
	AccountID         string                          `json:"account_id"`
	ProxyEnabled      bool                            `json:"proxy_enabled"`
	ProxyHost         string                          `json:"proxy_host"`
	ProxyPort         int                             `json:"proxy_port"`
	ProxyToken        string                          `json:"proxy_token"`
	ProxyURL          string                          `json:"proxy_url"`
	EgressOpen        bool                            `json:"egress_open"`
	EgressChecking    bool                            `json:"egress_checking"`
	Timezone          string                          `json:"timezone"`
	Language          string                          `json:"language"`
	AcceptLanguages   string                          `json:"accept_languages"`
	AccountPolicies   map[string]AccountBrowserPolicy `json:"account_policies,omitempty"`
	ProbeURL          string                          `json:"probe_url"`
	AllowedLocalPorts []int                           `json:"allowed_local_ports"`
	WorkbenchPort     int                             `json:"workbench_port"`
	IDEPort           int                             `json:"ide_port"`
	DownloadsDir      string                          `json:"downloads_dir"`
}

// LoopbackPortRequest registers or revokes an explicit VM localhost preview port
// forwarded from the host embedded browser into the Linux VM over AF_VSOCK:9002.
type LoopbackPortRequest struct {
	Action string `json:"action"` // "allow" | "revoke"
	Port   int    `json:"port"`
}

// LoopbackPortsResponse reports currently allowlisted VM loopback ports.
type LoopbackPortsResponse struct {
	Ports []int `json:"ports"`
}

// HostBrowserConfigFromEnv reads optional Electron host browser registration
// settings from environment variables.
func HostBrowserConfigFromEnv() HostBrowserConfig {
	u := strings.TrimSpace(os.Getenv(EnvHostBrowserURL))
	if u == "" {
		u = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_URL"))
	}
	tok := strings.TrimSpace(os.Getenv(EnvHostBrowserToken))
	if tok == "" {
		tok = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_TOKEN"))
	}
	mode := strings.TrimSpace(os.Getenv(EnvHostBrowserMode))
	if mode == "" {
		mode = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_MODE"))
	}
	if mode == "" && u != "" && tok != "" {
		mode = HostBrowserModeElectron
	}
	return HostBrowserConfig{
		URL:   u,
		Token: tok,
		Mode:  mode,
	}
}

func isValidHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// ValidateHostBrowserConfig validates that cfg points exclusively to a local
// 127.0.0.1 HTTP control endpoint with a 64-hex bearer token.
func ValidateHostBrowserConfig(cfg HostBrowserConfig) (HostBrowserConfig, int, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
	if mode == "" {
		mode = HostBrowserModeElectron
	}
	if mode != HostBrowserModeElectron {
		return HostBrowserConfig{}, 0, fmt.Errorf("unsupported host browser mode %q", cfg.Mode)
	}
	rawURL := strings.TrimRight(strings.TrimSpace(cfg.URL), "/")
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return HostBrowserConfig{}, 0, errors.New("invalid host browser control URL")
	}
	if u.Hostname() != "127.0.0.1" {
		return HostBrowserConfig{}, 0, errors.New("host browser control URL must bind 127.0.0.1")
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port < 1 || port > 65535 {
		return HostBrowserConfig{}, 0, errors.New("invalid host browser control port")
	}
	tok := strings.TrimSpace(cfg.Token)
	if !isValidHex64(tok) {
		return HostBrowserConfig{}, 0, errors.New("host browser token must be 64 hex characters")
	}
	return HostBrowserConfig{
		URL:   fmt.Sprintf("http://127.0.0.1:%d", port),
		Token: tok,
		Mode:  mode,
	}, port, nil
}

// IsHostBrowserMode reports whether the host embedded Electron browser bridge is active.
func (s *Service) IsHostBrowserMode() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	active := s.hostBrowserActive
	s.mu.Unlock()
	return active
}

// BrowserMode returns "host-native" when Electron host browser mode is active, or "vnc".
func (s *Service) BrowserMode() string {
	if s.IsHostBrowserMode() {
		return BrowserModeHostNative
	}
	return BrowserModeVNC
}

// HostBrowserProxyInfo returns the loopback proxy host, port, and token when active.
func (s *Service) HostBrowserProxyInfo() (host string, port int, token string, ok bool) {
	if s == nil {
		return "", 0, "", false
	}
	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy == nil {
		return "", 0, "", false
	}
	return "127.0.0.1", proxy.Port(), proxy.Token(), true
}

// SetHostBrowser registers or hot-updates the host Electron browser control
// endpoint and bearer token, lazily starting the Fail-Closed local proxy
// gateway and guest ws-open reverse receiver.
func (s *Service) SetHostBrowser(rawURL, token, mode string) error {
	validated, hostPort, err := ValidateHostBrowserConfig(HostBrowserConfig{
		URL:   rawURL,
		Token: token,
		Mode:  mode,
	})
	if err != nil {
		return err
	}

	s.mu.Lock()
	if s.hostProxy == nil {
		proxy, startErr := StartHostBrowserProxy(s.lifetimeContext(), HostBrowserProxyConfig{
			DialEgress:         s.dialHostBrowserEgress,
			DialGuestLoopback:  s.dialGuestLoopbackForProxy,
			ForbiddenHostPorts: s.forbiddenLoopbackPorts,
			Logger:             s.logger,
		})
		if startErr != nil {
			s.mu.Unlock()
			return startErr
		}
		s.hostProxy = proxy
		for acctID, reason := range s.revokedAccounts {
			proxy.RevokeAccountEgress(acctID, reason)
		}
	}
	if s.guestOpenBridge == nil {
		bridge, startErr := StartGuestOpenBridge(s, s.logger)
		if startErr != nil {
			s.mu.Unlock()
			return startErr
		}
		s.guestOpenBridge = bridge
	}

	previous := s.hostControl
	s.hostBrowserCfg = validated
	s.hostBrowserPort = hostPort
	s.hostBrowserActive = true
	s.hostControl = newBrowserClientWithOrigin(s.lifetimeContext(), validated.URL, s.logger)
	s.mu.Unlock()

	if previous != nil {
		previous.close()
	}

	// Best-effort initial policy push (Electron control server is already listening).
	go func() {
		ctx, cancel := context.WithTimeout(s.lifetimeContext(), 5*time.Second)
		defer cancel()
		_ = s.PushRuntimePolicy(ctx)
		if s.deps.Runtime != nil && s.deps.Runtime.IsReady() {
			_ = s.SyncGuestOpenReverseBridge(ctx)
		}
	}()
	return nil
}

func (s *Service) activeClientAndToken(fallbackToken string) (*browserClient, string, bool) {
	s.mu.Lock()
	if s.hostBrowserActive && s.hostControl != nil {
		c := s.hostControl
		tok := s.hostBrowserCfg.Token
		s.mu.Unlock()
		return c, tok, true
	}
	s.mu.Unlock()
	return s.browserClient(), fallbackToken, false
}

func (s *Service) haSockPath() string {
	if s.deps.Guest == nil {
		return ""
	}
	instDir := strings.TrimSpace(s.deps.Guest.InstanceDir())
	if instDir == "" {
		return ""
	}
	sock := filepath.Join(instDir, vzengine.HostAgentSock)
	if _, err := os.Stat(sock); err != nil {
		return ""
	}
	return sock
}

func (s *Service) dialHostBrowserEgress(ctx context.Context, accountID, target string) (net.Conn, error) {
	resolvedAcct := accountID
	if s.deps.ResolveHostEgressAccount != nil && strings.TrimSpace(accountID) != "" {
		resolvedAcct = s.deps.ResolveHostEgressAccount(accountID)
	}
	if s.deps.DialHostEgress != nil {
		return s.deps.DialHostEgress(ctx, resolvedAcct, target)
	}
	haSock := s.haSockPath()
	if haSock == "" {
		return nil, cage.ErrGateClosed
	}
	return vzengine.DialEgressViaHASock(ctx, haSock, resolvedAcct, target)
}

func (s *Service) dialGuestLoopbackForProxy(ctx context.Context, accountID string, port int) (net.Conn, error) {
	if s.deps.DialGuestLoopback != nil {
		return s.deps.DialGuestLoopback(ctx, accountID, port)
	}
	// Strictly dial into the Linux VM via AF_VSOCK:9002 (never fall back to host loopback!).
	haSock := s.haSockPath()
	if haSock != "" {
		acct := strings.TrimSpace(accountID)
		target := fmt.Sprintf("127.0.0.1:%d", port)
		if acct != "" {
			if acct != "default" && !core.ValidClaudeID(acct) {
				return nil, fmt.Errorf("invalid guest loopback account %q", acct)
			}
			target = fmt.Sprintf("netns:%s:%s", acct, target)
		}
		return vzengine.DialGuestTCPViaVsock(ctx, haSock, target)
	}
	if dialer, ok := s.deps.Guest.(core.GuestTCPDialer); ok {
		return dialer.DialGuestTCP(ctx, fmt.Sprintf("127.0.0.1:%d", port))
	}
	return nil, cage.ErrGateClosed
}

func portFromOrigin(raw string) int {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return 0
	}
	p, err := strconv.Atoi(u.Port())
	if err != nil || p <= 0 || p > 65535 {
		return 0
	}
	return p
}

func (s *Service) forbiddenLoopbackPorts() []int {
	ports := make([]int, 0, 8)
	if s.deps.Runtime != nil {
		if wp := portFromOrigin(s.deps.Runtime.Origin()); wp > 0 {
			ports = append(ports, wp)
		}
	}
	if s.deps.IDEPort > 0 {
		ports = append(ports, s.deps.IDEPort)
	}
	s.mu.Lock()
	if s.hostBrowserPort > 0 {
		ports = append(ports, s.hostBrowserPort)
	}
	if s.hostProxy != nil && s.hostProxy.Port() > 0 {
		ports = append(ports, s.hostProxy.Port())
	}
	if s.guestOpenBridge != nil {
		if _, ps, err := net.SplitHostPort(s.guestOpenBridge.Addr()); err == nil {
			if p, err := strconv.Atoi(ps); p > 0 && err == nil {
				ports = append(ports, p)
			}
		}
	}
	s.mu.Unlock()
	// Also forbid the active configured proxy port if loopback.
	if s.deps.Runtime != nil && s.deps.Runtime.ConfigPath() != "" {
		if cfg, err := core.LoadConfig(s.deps.Runtime.ConfigPath()); err == nil {
			if pp := portFromOrigin(cfg.ProxyURL); pp > 0 {
				ports = append(ports, pp)
			}
		}
	}
	return ports
}

func expandAcceptLanguages(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "en-US,en"
	}
	var tags []string
	for _, part := range strings.Split(trimmed, ",") {
		t := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
		if t != "" {
			tags = append(tags, t)
		}
	}
	if len(tags) == 0 {
		return "en-US,en"
	}
	chain := make([]string, 0, len(tags)+3)
	push := func(item string) {
		if item == "" {
			return
		}
		for _, existing := range chain {
			if strings.EqualFold(existing, item) {
				return
			}
		}
		chain = append(chain, item)
	}
	for _, t := range tags {
		push(t)
	}
	primary := tags[0]
	base := strings.ToLower(strings.SplitN(primary, "-", 2)[0])
	if strings.Contains(primary, "-") {
		push(base)
	}
	if base != "en" {
		push("en-US")
		push("en")
	}
	return strings.Join(chain, ",")
}

// BuildRuntimePolicy assembles the authoritative RuntimePolicy snapshot for the
// host Electron browser based on current config, gate state, active account, and
// loopback allowlist.
func (s *Service) BuildRuntimePolicy() RuntimePolicy {
	accountID := "default"
	proxyHost := "127.0.0.1"
	proxyPort := 0
	proxyToken := ""
	proxyURL := ""
	allowedPorts := []int{}

	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy != nil {
		accountID = proxy.ActiveAccount()
		proxyPort = proxy.Port()
		proxyToken = proxy.Token()
		proxyURL = proxy.URL()
		allowedPorts = proxy.AllowedLoopbackPorts()
	}

	var cfg cage.Config
	hasManagedProxy := false
	workbenchPort := 0
	if s.deps.Runtime != nil {
		workbenchPort = portFromOrigin(s.deps.Runtime.Origin())
		if cfgPath := strings.TrimSpace(s.deps.Runtime.ConfigPath()); cfgPath != "" {
			if loaded, err := core.LoadConfig(cfgPath); err == nil {
				cfg = loaded
				if prof := strings.TrimSpace(s.deps.Runtime.Profile()); prof != "" {
					hasManagedProxy = cfg.RequireManagedProxy(prof) == nil
				} else {
					hasManagedProxy = strings.TrimSpace(cfg.ProxyURL) != ""
				}
			}
		}
	}

	egressOpen := false
	egressChecking := false
	if s.deps.Safety != nil {
		snap := s.deps.Safety.SafetySnapshot()
		if snap.Gate != nil {
			switch snap.Gate.Mode {
			case cage.GateOpen:
				egressOpen = !s.deps.Safety.NetworkPaused()
			case cage.GateChecking:
				egressChecking = true
			}
		}
	}

	tz := strings.TrimSpace(cfg.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	lang := strings.TrimSpace(cfg.BrowserLanguage)
	if lang == "" {
		lang = "en-US"
	}
	downloadsDir := ""
	if s.deps.Guest != nil {
		if envDir := strings.TrimSpace(s.deps.Guest.EnvironmentDir()); envDir != "" {
			downloadsDir = filepath.Join(envDir, "Downloads")
		}
	} else if s.deps.Runtime != nil && strings.TrimSpace(s.deps.Runtime.Profile()) != "" {
		downloadsDir = filepath.Join(core.EnvironmentWorkspace(s.deps.Runtime.Profile()), "Downloads")
	}

	accountPolicies := s.buildAccountPolicies(tz, lang)

	return RuntimePolicy{
		AccountID:         accountID,
		ProxyEnabled:      hasManagedProxy && proxyPort > 0,
		ProxyHost:         proxyHost,
		ProxyPort:         proxyPort,
		ProxyToken:        proxyToken,
		ProxyURL:          proxyURL,
		EgressOpen:        egressOpen,
		EgressChecking:    egressChecking,
		Timezone:          tz,
		Language:          lang,
		AcceptLanguages:   expandAcceptLanguages(lang),
		AccountPolicies:   accountPolicies,
		ProbeURL:          "http://" + cage.DiagnosticHost + "/",
		AllowedLocalPorts: allowedPorts,
		WorkbenchPort:     workbenchPort,
		IDEPort:           s.deps.IDEPort,
		DownloadsDir:      downloadsDir,
	}
}

var defaultCountryTimezones = map[string]string{
	"US": "America/Los_Angeles",
	"GB": "Europe/London",
	"CA": "America/Toronto",
	"AU": "Australia/Sydney",
	"NZ": "Pacific/Auckland",
	"IE": "Europe/Dublin",
	"SG": "Asia/Singapore",
	"IN": "Asia/Kolkata",
	"PH": "Asia/Manila",
	"ZA": "Africa/Johannesburg",
	"JP": "Asia/Tokyo",
	"KR": "Asia/Seoul",
	"CN": "Asia/Shanghai",
	"TW": "Asia/Taipei",
	"HK": "Asia/Hong_Kong",
	"DE": "Europe/Berlin",
	"AT": "Europe/Vienna",
	"CH": "Europe/Zurich",
	"FR": "Europe/Paris",
	"BE": "Europe/Brussels",
	"NL": "Europe/Amsterdam",
	"SE": "Europe/Stockholm",
	"FI": "Europe/Helsinki",
	"NO": "Europe/Oslo",
	"DK": "Europe/Copenhagen",
	"ES": "Europe/Madrid",
	"MX": "America/Mexico_City",
	"AR": "America/Argentina/Buenos_Aires",
	"CL": "America/Santiago",
	"PT": "Europe/Lisbon",
	"BR": "America/Sao_Paulo",
	"IT": "Europe/Rome",
	"PL": "Europe/Warsaw",
	"CZ": "Europe/Prague",
	"RO": "Europe/Bucharest",
	"HU": "Europe/Budapest",
	"GR": "Europe/Athens",
	"ID": "Asia/Jakarta",
	"MY": "Asia/Kuala_Lumpur",
	"VN": "Asia/Ho_Chi_Minh",
	"IL": "Asia/Jerusalem",
	"TR": "Europe/Istanbul",
	"UA": "Europe/Kyiv",
	"RU": "Europe/Moscow",
	"AE": "Asia/Dubai",
	"SA": "Asia/Riyadh",
	"TH": "Asia/Bangkok",
}

func (s *Service) buildAccountPolicies(defaultTZ, defaultLang string) map[string]AccountBrowserPolicy {
	policies := map[string]AccountBrowserPolicy{
		"default": {
			Timezone:        defaultTZ,
			Language:        defaultLang,
			AcceptLanguages: expandAcceptLanguages(defaultLang),
		},
	}

	if s.deps.Runtime != nil {
		if profileDir := strings.TrimSpace(s.deps.Runtime.Profile()); profileDir != "" {
			s.populateAccountPoliciesFromProfile(profileDir, defaultTZ, defaultLang, policies)
		}
	}

	if s.deps.ResolveAccountPolicies != nil {
		for id, pol := range s.deps.ResolveAccountPolicies() {
			cleanID := strings.TrimSpace(id)
			if cleanID == "" {
				continue
			}
			tz := strings.TrimSpace(pol.Timezone)
			if tz == "" {
				tz = defaultTZ
			}
			lang := strings.TrimSpace(pol.Language)
			if lang == "" {
				lang = defaultLang
			}
			accept := strings.TrimSpace(pol.AcceptLanguages)
			if accept == "" {
				accept = expandAcceptLanguages(lang)
			}
			policies[cleanID] = AccountBrowserPolicy{
				Timezone:        tz,
				Language:        lang,
				AcceptLanguages: accept,
			}
		}
	}
	return policies
}

func (s *Service) populateAccountPoliciesFromProfile(profileDir, defaultTZ, defaultLang string, dst map[string]AccountBrowserPolicy) {
	acctRaw, err := os.ReadFile(filepath.Join(profileDir, "claude-accounts.json"))
	if err != nil {
		return
	}
	var acctFile struct {
		Accounts []struct {
			ID            string `json:"id"`
			ProfileID     string `json:"profile_id"`
			Enabled       bool   `json:"enabled"`
			Archived      bool   `json:"archived"`
			Banned        bool   `json:"banned"`
			BoundExitNode string `json:"bound_exit_node"`
		} `json:"accounts"`
	}
	if json.Unmarshal(acctRaw, &acctFile) != nil || len(acctFile.Accounts) == 0 {
		return
	}
	store, err := managedproxy.Load(profileDir)
	if err != nil {
		return
	}
	var activeLoc *core.Location
	if s.deps.Safety != nil {
		activeLoc = s.deps.Safety.LocationSnapshot()
	}

	for _, acct := range acctFile.Accounts {
		if !acct.Enabled || acct.Archived || acct.Banned {
			continue
		}
		nodeRef := strings.TrimSpace(acct.BoundExitNode)
		if nodeRef == "" {
			continue
		}
		nodeID := nodeRef
		if resolvedNode, found := store.FindByIDOrName(nodeRef); found && strings.TrimSpace(resolvedNode.ID) != "" {
			nodeID = strings.TrimSpace(resolvedNode.ID)
		}
		tz := ""
		country := ""
		if pol, ok := store.ExitPolicies[nodeID]; ok {
			pol = pol.Normalized()
			tz = strings.TrimSpace(pol.Timezone)
			country = strings.ToUpper(strings.TrimSpace(pol.CountryCode))
		}
		if store.Selected != "" && nodeID == store.Selected && activeLoc != nil {
			if tz == "" {
				tz = strings.TrimSpace(activeLoc.Timezone)
			}
			if country == "" {
				country = strings.ToUpper(strings.TrimSpace(activeLoc.CountryCode))
			}
		}
		if tz == "" && country != "" {
			tz = defaultCountryTimezones[country]
		}
		lang := ""
		if country != "" {
			_, browserLang := wbproxy.LanguageSuggestion(country)
			lang = strings.TrimSpace(browserLang)
		}
		if tz == "" {
			tz = defaultTZ
		}
		if lang == "" {
			lang = defaultLang
		}
		entry := AccountBrowserPolicy{
			Timezone:        tz,
			Language:        lang,
			AcceptLanguages: expandAcceptLanguages(lang),
		}
		if id := strings.TrimSpace(acct.ID); id != "" {
			dst[id] = entry
		}
		if pid := strings.TrimSpace(acct.ProfileID); pid != "" && pid != acct.ID {
			dst[pid] = entry
		}
	}
}

// PushRuntimePolicy pushes the latest RuntimePolicy to the host Electron browser.
func (s *Service) PushRuntimePolicy(ctx context.Context) error {
	if !s.IsHostBrowserMode() {
		return nil
	}
	if ctx == nil {
		ctx = s.lifetimeContext()
	}
	policy := s.BuildRuntimePolicy()
	if !policy.EgressOpen && !policy.EgressChecking {
		s.mu.Lock()
		proxy := s.hostProxy
		s.mu.Unlock()
		if proxy != nil {
			proxy.CloseAllActiveConnections()
		}
	}
	body, err := json.Marshal(policy)
	if err != nil {
		return err
	}
	client, tok, isHost := s.activeClientAndToken("")
	if !isHost || client == nil {
		return nil
	}
	_, err = client.request(ctx, tok, http.MethodPost, "/runtime-policy", body)
	if err != nil {
		s.logger.Warn("push host browser runtime policy failed",
			slog.String("source", "browser"),
			slog.Any("error", err),
		)
	}
	return err
}

// CloseActiveProxyConnections immediately terminates all live connections routed
// through the host browser loopback proxy (used on kill-switch / quiesce / pause).
func (s *Service) CloseActiveProxyConnections() {
	if s == nil {
		return
	}
	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy != nil {
		proxy.CloseAllActiveConnections()
	}
}

// RevokeAccountProxyEgress mirrors a per-account VM egress quarantine onto the
// host browser loopback proxy, immediately closing that account's live tunnels
// and rejecting new public dials until ClearAccountProxyEgressRevoke is called.
func (s *Service) RevokeAccountProxyEgress(accountID, reason string) {
	if s == nil {
		return
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		return
	}
	cleanReason := strings.TrimSpace(reason)
	if cleanReason == "" {
		cleanReason = "account egress revoked"
	}
	s.mu.Lock()
	if s.revokedAccounts == nil {
		s.revokedAccounts = make(map[string]string)
	}
	s.revokedAccounts[id] = cleanReason
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy != nil {
		proxy.RevokeAccountEgress(id, cleanReason)
	}
}

// ClearAccountProxyEgressRevoke restores host browser proxy egress for an
// account after its dedicated exit recovers.
func (s *Service) ClearAccountProxyEgressRevoke(accountID string) {
	if s == nil {
		return
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		return
	}
	s.mu.Lock()
	delete(s.revokedAccounts, id)
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy != nil {
		proxy.ClearAccountEgressRevoke(id)
	}
}

// SwitchHostAccount switches the host Electron browser's active account
// partition, immediately cuts prior active connections, and pushes the updated
// runtime policy.
func (s *Service) SwitchHostAccount(ctx context.Context, accountID string) error {
	if !s.IsHostBrowserMode() {
		return nil
	}
	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy != nil {
		proxy.SetActiveAccount(accountID)
		proxy.CloseAllActiveConnections()
	}
	return s.PushRuntimePolicy(ctx)
}

// CleanupHostAccount wipes the removed account's host Electron session
// partition (`persist:ladybox-acct-<account_id>`) and its in-VM secure login
// pod Firefox profile (`/home/webuser/secure-profiles/<account_id>`).
func (s *Service) CleanupHostAccount(ctx context.Context, accountID string) error {
	id := strings.TrimSpace(accountID)
	if id == "" || id == "default" {
		return nil
	}
	s.ClearAccountProxyEgressRevoke(id)
	s.mu.Lock()
	if s.hostProxy != nil {
		s.hostProxy.CloseAccountConnections(id)
	}
	s.mu.Unlock()
	// Best-effort cleanup of the account's in-VM secure login Firefox profile.
	if err := s.CleanupSecureLoginAccount(ctx, id); err != nil {
		s.logger.Warn("cleanup in-VM secure login profile failed",
			slog.String("source", "browser"),
			slog.String("account_id", id),
			slog.Any("error", err),
		)
	}
	if !s.IsHostBrowserMode() {
		return nil
	}
	client, tok, isHost := s.activeClientAndToken("")
	if !isHost || client == nil {
		return nil
	}
	body, _ := json.Marshal(map[string]string{"account_id": id})
	_, err := client.request(ctx, tok, http.MethodPost, "/account-cleanup", body)
	return err
}

// SyncGuestOpenReverseBridge registers the host GuestOpenBridge loopback address
// as the AF_VSOCK:18971 reverse target on vz-hostagent so headless VM ws-open
// calls reach the host Electron browser cleanly.
func (s *Service) SyncGuestOpenReverseBridge(ctx context.Context) error {
	if !s.IsHostBrowserMode() {
		return nil
	}
	s.mu.Lock()
	bridge := s.guestOpenBridge
	s.mu.Unlock()
	if bridge == nil || bridge.Addr() == "" {
		return nil
	}
	haSock := s.haSockPath()
	if haSock == "" {
		return nil
	}
	return vzengine.SetVsockReverseTargetForPortContext(ctx, haSock, vzengine.VsockPortBrowserOpen, bridge.Addr())
}

// ClearGuestOpenReverseBridge clears AF_VSOCK:18971 reverse forwarding on VM stop.
func (s *Service) ClearGuestOpenReverseBridge(ctx context.Context) {
	haSock := s.haSockPath()
	if haSock == "" {
		return
	}
	_ = vzengine.SetVsockReverseTargetForPortContext(ctx, haSock, vzengine.VsockPortBrowserOpen, "")
}

const defaultDesktopLoginSentinel = "d35c70900000000000000001"

func (s *Service) handleLoginLoopbackHooks(ctx context.Context, path string, body []byte) {
	if !s.IsHostBrowserMode() || len(body) == 0 {
		return
	}
	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy == nil {
		return
	}
	switch path {
	case "/login-open":
		var payload struct {
			Login     string `json:"login"`
			URL       string `json:"url"`
			AccountID string `json:"account_id"`
		}
		if json.Unmarshal(body, &payload) != nil {
			return
		}
		acctID := strings.TrimSpace(payload.AccountID)
		if acctID != "" && acctID != "default" && !core.ValidClaudeID(acctID) {
			acctID = ""
		}
		loginTrimmed := strings.TrimSpace(payload.Login)
		if acctID == "" && core.ValidClaudeID(loginTrimmed) && loginTrimmed != defaultDesktopLoginSentinel {
			acctID = loginTrimmed
		}
		if acctID == "" && loginTrimmed != defaultDesktopLoginSentinel {
			acctID = proxy.ActiveAccount()
		}
		if loginTrimmed != "" && loginTrimmed != defaultDesktopLoginSentinel && acctID != "" {
			proxy.BindLoginAccount(loginTrimmed, acctID)
		}
		if loginTrimmed != "" && loginTrimmed != defaultDesktopLoginSentinel {
			if port, ok := ExtractOAuthCallbackPort(payload.URL); ok {
				if err := proxy.AllowOAuthCallback(loginTrimmed, acctID, port, defaultOAuthCallbackTTL); err != nil {
					s.logger.Warn("refused OAuth callback port allowlist",
						slog.String("source", "browser"),
						slog.Int("port", port),
						slog.Any("error", err),
					)
					return
				}
				_ = s.PushRuntimePolicy(ctx)
			}
		}
	case "/login-finish":
		var payload struct {
			Login string `json:"login"`
		}
		if json.Unmarshal(body, &payload) != nil || strings.TrimSpace(payload.Login) == "" {
			return
		}
		proxy.RevokeOAuthLogin(payload.Login)
		_ = s.PushRuntimePolicy(ctx)
	}
}

func (s *Service) handleLoopbackPorts(c *gin.Context) {
	var req LoopbackPortRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	s.mu.Lock()
	proxy := s.hostProxy
	s.mu.Unlock()
	if proxy == nil {
		core.AbortError(c, http.StatusConflict, "宿主原生浏览器代理未启用")
		return
	}
	switch strings.ToLower(strings.TrimSpace(req.Action)) {
	case "allow", "add":
		if err := proxy.AllowPreviewPortForAccount(proxy.ActiveAccount(), req.Port, defaultPreviewPortTTL); err != nil {
			core.AbortError(c, http.StatusBadRequest, err.Error())
			return
		}
	case "revoke", "remove":
		proxy.RevokePreviewPort(req.Port)
	default:
		core.AbortError(c, http.StatusBadRequest, "无效的本地端口操作")
		return
	}
	_ = s.PushRuntimePolicy(c.Request.Context())
	c.JSON(http.StatusOK, LoopbackPortsResponse{Ports: proxy.AllowedLoopbackPorts()})
}

func isValidHostDownloadPath(savedPath, envRoot, name string) bool {
	if savedPath == "" || envRoot == "" || !core.BrowserDownloadName(name) {
		return false
	}
	expected := filepath.Clean(filepath.Join(envRoot, "Downloads", name))
	if filepath.Clean(savedPath) == expected {
		_ = clipboardfiles.ApplyQuarantine(expected)
		return true
	}
	return false
}
