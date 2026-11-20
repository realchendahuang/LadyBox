package safety

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func macOSZone(zone string) string {
	switch zone {
	case "+00:00", "GMT", "UTC", "Etc/GMT", "Etc/UTC":
		return "UTC"
	default:
		return zone
	}
}

func macOSLocale(raw string) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimSuffix(raw, ".UTF-8"), "_", "-"))
}

// GuestSettingsOK validates whether an observed guest OS timezone/locale matches cfg.
func (s *Service) GuestSettingsOK(v core.MacOSGuestObservation, cfg cage.Config) bool {
	return s.guestSettingsOK(guestObservationFromMacOS(v), cfg)
}

func (s *Service) guestSettingsOK(v guestObservation, cfg cage.Config) bool {
	if s.windowsProfile() != nil {
		return windowsGuestSettingsMatch(v, cfg)
	}
	if s.macOSProfile() == nil {
		return guestSettingsMatch(v, cfg)
	}
	return macOSZone(v.TZ) == macOSZone(cfg.Timezone) && macOSZone(v.SystemTimezone) == macOSZone(cfg.Timezone) &&
		macOSLocale(v.ProcessLocale) == macOSLocale(cfg.Locale) && macOSLocale(v.SystemLocale) == macOSLocale(cfg.Locale) &&
		macOSLocale(v.SystemLanguage) == macOSLocale(cfg.Locale)
}

func (s *Service) browserSettingsIssue(v browserObservation, cfg cage.Config) string {
	if s.windowsProfile() != nil {
		if !strings.HasPrefix(v.Platform, "Win") {
			return "客机浏览器没有报告 Windows 平台"
		}
		if effectiveWindowsZone(v.Timezone) != effectiveWindowsZone(cfg.Timezone) || effectiveWindowsZone(v.ExpectedTimezone) != effectiveWindowsZone(cfg.Timezone) {
			return "客机浏览器实际时区与配置不符"
		}
		if !strings.EqualFold(v.Language, cfg.BrowserLanguage) {
			return "客机浏览器实际语言与配置不符"
		}
		return ""
	}
	if s.macOSProfile() == nil {
		return browserSettingsMismatch(v, cfg)
	}
	if !strings.HasPrefix(v.Platform, "Mac") {
		return "客机浏览器没有报告 macOS 平台"
	}
	// Intl canonicalizes IANA aliases, including Etc/UTC -> UTC. The browser
	// must independently report the same effective zone as the applied config.
	if macOSZone(v.Timezone) != macOSZone(cfg.Timezone) || macOSZone(v.ExpectedTimezone) != macOSZone(cfg.Timezone) {
		return "客机浏览器实际时区与配置不符"
	}
	if !strings.EqualFold(v.Language, cfg.BrowserLanguage) {
		return "客机浏览器实际语言与配置不符"
	}
	return ""
}

// MacOSGuestObservation runs the embedded Node safety probe inside the macOS guest.
func (s *Service) MacOSGuestObservation(ctx context.Context, in map[string]any) (core.MacOSGuestObservation, error) {
	obs, err := s.macOSGuestObservation(ctx, in)
	return obs.toMacOS(), err
}

func (s *Service) macOSGuestObservation(ctx context.Context, in map[string]any) (guestObservation, error) {
	var result guestObservation
	if s.deps.Guest == nil {
		return result, errors.New("客机执行服务尚未就绪")
	}
	data, err := json.Marshal(in)
	if err != nil {
		return result, err
	}
	node := "/usr/local/libexec/ws-workbench-browser-4.145.0-pw1.65.0/editor/lib/node"
	out, err := s.deps.Guest.GuestControl(ctx, "exec "+shellescape.QuoteCommand([]string{node, "-e", s.deps.Assets.MacOSSafetyProbeCJS, base64.StdEncoding.EncodeToString(data)}), "safety-probe")
	if err != nil || json.Unmarshal(out, &result) != nil {
		return result, errors.New("macOS 客机未返回完整的网络观测")
	}
	if in["stage"] == "boundary" {
		private, _ := in["private_file"].(string)
		result.PrivateFile = s.checkMacOSPrivateFile(ctx, private)
		shared, _ := in["shared_file"].(string)
		challenge, _ := in["challenge"].(string)
		result.SharedFile = s.checkMacOSSharedFile(ctx, shared, challenge)
	}
	return result, nil
}

// Use only the VM provisioning identity for this fixed read-only operation.
// The GUI user never receives an administrator key, password, or root shell.
func (s *Service) checkMacOSPrivateFile(ctx context.Context, private string) string {
	profile := s.profile()
	if filepath.Dir(private) != profile || !strings.HasPrefix(filepath.Base(private), ".ws-private-probe-") {
		return "unknown"
	}
	if s.deps.Guest == nil {
		return "unknown"
	}
	user, err := guestos.MacOSProvisionUser(profile)
	if err != nil {
		return "unknown"
	}
	base, err := guestos.MacOSSSHArgs(profile, user)
	if err != nil {
		return "unknown"
	}
	perl := `$> == 0 or exit 1; if (sysopen(my $fh,$ARGV[0],O_RDONLY|O_NONBLOCK)) {print "readable"} elsif ($! == ENOENT || $! == EACCES || $! == ENOTDIR) {print "unreachable"} else {print "unknown"}`
	op := shellescape.QuoteCommand([]string{"/usr/bin/sudo", "-S", "-p", "", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "/usr/bin/perl", "-MFcntl=:DEFAULT", "-MErrno=ENOENT,EACCES,ENOTDIR", "-e", perl, "--", private})
	cmd := exec.CommandContext(ctx, core.SSHExecutable(), append(base, "-T", s.deps.Guest.SSHTarget(), "--", "exec "+op+` < "$HOME/password"`)...)
	cmd.Env = core.SSHEnvironment()
	out, err := cmd.Output()
	if err != nil {
		return "unknown"
	}
	result := strings.TrimSpace(string(out))
	if result != "unreachable" && result != "readable" {
		return "unknown"
	}
	return result
}

// The approved GUI login, rather than sshd, has the security-scoped bookmark.
// Open the real project's terminal and send only the bounded marker operation.
func (s *Service) checkMacOSSharedFile(ctx context.Context, shared, challenge string) bool {
	mp := s.macOSProfile()
	if mp == nil || s.deps.Projects == nil || s.deps.Guest == nil {
		return false
	}
	hostDir := filepath.Dir(shared)
	name := filepath.Base(shared)
	if !strings.HasPrefix(name, ".ws-share-probe-") || challenge == "" {
		return false
	}
	if !s.deps.Projects.IsMacOSProjectApproved(hostDir) {
		return false
	}
	probe, err := os.Open(shared)
	if err != nil {
		return false
	}
	defer probe.Close()
	info, err := probe.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	dir := s.deps.Projects.MacOSProjectPath(mp.User, hostDir)
	op := `p=` + shellescape.Quote(name) + `; if test -f "$p" && test ! -L "$p" && test "$(cat "$p")" = ` + shellescape.Quote(challenge) + `; then printf %s ` + shellescape.Quote(challenge+":guest") + ` > "$p"; fi; exit`
	cmd := s.deps.Guest.MacOSSSHCommand(ctx, "-tt", s.deps.Guest.SSHTarget(), "--", "exec /usr/local/libexec/ws-macos-terminal "+shellescape.Quote(dir))
	tty, err := core.StartTerminalPTY(cmd, 80, 24)
	if err != nil {
		return false
	}
	defer func() { _ = tty.Close(); _ = tty.Kill(); _ = tty.Wait() }()
	// OpenSSH switches its outer terminal to raw mode during authentication.
	// Sending before it does so can discard typeahead. Wait for the mounted
	// project's own login shell to emit its first prompt through the broker.
	ready := make(chan bool, 1)
	go func() {
		var buf bytes.Buffer
		chunk := make([]byte, 512)
		for {
			n, err := tty.Read(chunk)
			if n > 0 {
				buf.Write(chunk[:n])
				if bytes.Contains(buf.Bytes(), []byte("CAGE_TERMINAL_READY\n")) {
					ready <- true
					_, _ = io.Copy(io.Discard, tty)
					return
				}
			}
			if err != nil {
				ready <- false
				return
			}
		}
	}()
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	prompted := false
	for {
		select {
		case ok := <-ready:
			if !ok {
				return false
			}
			if !prompted {
				prompted = true
				if _, err := io.WriteString(tty, op+"\r"); err != nil {
					return false
				}
			}
		case <-tick.C:
			if !prompted {
				continue
			}
			if data, err := os.ReadFile(shared); err == nil && string(data) == challenge+":guest" {
				return true
			}
		case <-timer.C:
			return false
		case <-ctx.Done():
			return false
		}
	}
}

func (s *Service) macOSBrowserObservation(ctx context.Context, cfg cage.Config, network bool) (browserObservation, error) {
	var observation browserObservation
	if s.deps.Browser == nil {
		return observation, errors.New("浏览器检测服务尚未就绪")
	}
	out, err := s.deps.Browser.AuditNativeBrowser(ctx, "/audit", map[string]any{"network": network, "timezone": cfg.Timezone})
	if err != nil || json.Unmarshal(out, &observation) != nil {
		return observation, errors.New("浏览器检测未返回完整结果，请确认已设置浏览器")
	}
	return observation, nil
}

// A full safety check samples the live Chrome page. Between checks, the
// monitor verifies that the sampled process, active profile, and its language
// and timezone settings still match without opening a tab in the user's window.
func (s *Service) recheckMacOSBrowserSettings(ctx context.Context, cfg cage.Config) bool {
	if s.deps.Browser == nil {
		return false
	}
	data, err := s.deps.Browser.AuditNativeBrowser(ctx, "/audit-recheck", map[string]string{"timezone": cfg.Timezone, "language": cfg.BrowserLanguage})
	var result struct {
		Unchanged bool `json:"unchanged"`
	}
	return err == nil && json.Unmarshal(data, &result) == nil && result.Unchanged
}

func macOSIPv6LinkVerified(v guestObservation, before, after cage.GateStatus) bool {
	if !after.PolicyVerified || before.Mode != cage.GateChecking || after.Mode != cage.GateChecking || before.RunID == "" || after.RunID != before.RunID || before.CheckID == "" || after.CheckID != before.CheckID || after.IPv6LinkProbeCheck != before.CheckID {
		return false
	}
	if v.IPv6Connected || !v.IPv6UnscopedAbsent || !v.IPv6LinkSent || !v.IPv6LinkInterfaceValid || v.IPv6Unbound.Result != "no-route" || v.IPv6Unbound.GlobalSources != 0 || v.IPv6DefaultRoutes != len(v.IPv6Scoped) {
		return false
	}
	seen := map[string]bool{}
	for _, p := range v.IPv6Scoped {
		if !strings.HasPrefix(p.Name, "utun") || seen[p.Name] || !p.RouteVerified || p.BoundIndex <= 0 || p.GlobalSources != 0 || (p.Result != "no-route" && p.Result != "timeout") {
			return false
		}
		seen[p.Name] = true
	}
	return true
}

func macOSVMLayout(profile string) bool {
	info, err := os.Stat(filepath.Join(profile, "state", "tart", "cage.img"))
	if err != nil {
		return false
	}
	return info.Mode().IsRegular() || info.IsDir()
}

// CheckMacOSNetwork checks proxy, firewall/VM boundary, timezone/locale, fail-closed,
// and exit IP consistency across host, macOS guest terminal, and macOS isolated browser.
func (s *Service) CheckMacOSNetwork() error {
	mp := s.macOSProfile()
	if mp == nil || !s.vmRunning() {
		return errors.New("请先启动 macOS 环境再进行网络检测")
	}
	if s.deps.Proxy == nil {
		return errors.New("代理服务尚未就绪")
	}
	ctx := s.operationContext()
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if err := cfg.RequireManagedProxy(s.profile()); err != nil {
		return err
	}
	// Restore saved unpaused network intent cleanly when running a fresh user safety check.
	if err := s.SaveNetworkIntent(false); err != nil {
		_ = s.RevokeNetworkNow("网络开关意图无法保存到本地，外网保持关闭", true)
		return err
	}
	s.mu.Lock()
	s.networkPaused = false
	s.mu.Unlock()

	if nextCfg, err := s.deps.Proxy.EnsureProxyActive(ctx, cfg); err != nil {
		return err
	} else {
		cfg = nextCfg
	}
	client, err := s.GateClient()
	if err != nil {
		return err
	}
	state, err := client.BeginCheck(ctx)
	if err != nil {
		return err
	}
	s.PublishGate(state)

	report := newSafetyReport(state, cfg)
	set := safetyCheckSetter(&report, s.publishReport)
	defer func() {
		s.finalizeSafetyReport(&report)
	}()

	layoutOK := macOSVMLayout(s.profile())
	privateFile, err := os.CreateTemp(s.profile(), ".ws-private-probe-*")
	if err != nil {
		return usererror.Wrap("创建宿主私有隔离检查文件", err, "请确认环境配置目录存在且可写")
	}
	defer os.Remove(privateFile.Name())
	defer privateFile.Close()

	shareRoot := s.workspace()
	projects := []string(nil)
	if s.deps.Projects != nil {
		projects, err = s.deps.Projects.ProjectPaths()
		if err != nil {
			return err
		}
		if shareRoot == "" || s.deps.Projects.IsClientMountPath(shareRoot) {
			shareRoot = ""
			for _, p := range projects {
				if !s.deps.Projects.IsClientMountPath(p) {
					shareRoot = p
					break
				}
			}
		}
	}
	noHostProjects := shareRoot == ""
	sharesValid := true
	if noHostProjects {
		sharesValid = s.deps.Projects == nil || s.deps.Projects.ProjectShareCount() == 0
		shareRoot = s.envDir()
	} else if s.deps.Projects != nil {
		approved, err := s.deps.Projects.ProjectWorkspace(shareRoot)
		if err != nil || s.deps.Projects.IsClientMountPath(approved) {
			return errors.New("请先连接已添加的主机项目，再验证文件边界")
		}
		if err := s.deps.Projects.EnsureProjectShare(approved); err != nil {
			set("filesystem_boundary", cage.CheckUnknown, err.Error(), "先完成客机登录、文件系统扩展或工作区访问授权，再重新运行检查")
			return err
		}
		shareRoot = approved
	}

	sharedFile, err := os.CreateTemp(shareRoot, ".ws-share-probe-*")
	if err != nil {
		return usererror.Wrap("创建项目共享检查文件", err, "请确认环境目录存在且可写")
	}
	defer os.Remove(sharedFile.Name())
	defer sharedFile.Close()
	challenge := core.RandomToken()
	if _, err := sharedFile.WriteString(challenge); err != nil {
		return err
	}
	_ = sharedFile.Sync()

	originPort := originPortFromURL(s.origin())
	boundaryInput := map[string]any{
		"stage":           "boundary",
		"control_port":    originPort,
		"nonce":           report.ID,
		"management_host": "192.168.5.2",
		"private_file":    core.GuestPath(privateFile.Name()),
		"shared_file":     sharedFile.Name(),
		"challenge":       challenge,
		"timezone":        cfg.Timezone,
		"run_id":          state.RunID,
		"check_id":        state.CheckID,
	}
	if host, port := guestProxyEndpoint(cfg, "192.168.5.2"); port != 0 {
		boundaryInput["proxy_host"], boundaryInput["proxy_port"] = host, port
	}

	s.setMessage("正在检测 macOS 客机网络约束、文件边界与系统设置…")
	boundary, boundaryErr := s.macOSGuestObservation(ctx, boundaryInput)
	boundaryData, _ := os.ReadFile(sharedFile.Name())

	if boundaryErr != nil {
		set("egress_policy", cage.CheckUnknown, boundaryErr.Error(), "确认 macOS 客机已完成初始化后重测")
		set("guest_settings", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
		set("filesystem_boundary", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
		set("management_boundary", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
	} else {
		if s.guestSettingsOK(boundary, cfg) && guestClockSkewIssue(boundary, time.Now()) == "" {
			set("guest_settings", cage.CheckPassed, fmt.Sprintf("TZ=%s / System=%s / Locale=%s", boundary.TZ, boundary.SystemTimezone, boundary.ProcessLocale), "")
		} else {
			set("guest_settings", cage.CheckFailed, macOSGuestMismatchDetail(boundary, cfg), "保存配置后重启 macOS 客机同步时区与语言")
		}
		if filesystemBoundaryVerified(layoutOK && sharesValid, boundary, string(boundaryData), challenge, noHostProjects) {
			set("filesystem_boundary", cage.CheckPassed, "私有目录不可读取，项目工作区读写正常", "")
		} else {
			set("filesystem_boundary", cage.CheckFailed, fmt.Sprintf("private=%s shared=%t layout=%t shares=%t", boundary.PrivateFile, boundary.SharedFile, layoutOK, sharesValid), "请确认仅授权选定项目且未开放额外共享路径")
		}
		if !boundary.ManagementConnected {
			set("management_boundary", cage.CheckPassed, "客机无法访问工作台管理端口", "")
		} else {
			set("management_boundary", cage.CheckFailed, "客机可访问宿主管理端口", "检查工作台监听绑定与防火墙约束")
		}
	}

	hostIP, hostErr := probeHostExitIP(ctx, cfg)
	network, networkErr := s.macOSGuestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	afterGate, gateErr := client.Status(ctx)
	if gateErr == nil {
		s.PublishGate(afterGate)
	}
	if networkErr == nil && boundaryErr == nil && gateErr == nil && afterGate.PolicyVerified && !boundary.PublicConnected && !network.PublicConnected {
		set("egress_policy", cage.CheckPassed, "出站受控防火墙和代理通道校验通过", "")
	} else if networkErr != nil {
		set("egress_policy", cage.CheckUnknown, networkErr.Error(), "重新运行检测")
	} else {
		set("egress_policy", cage.CheckFailed, "客机可绕过代理直连外网或策略未激活", "重启环境并确保已应用受控代理")
	}

	if networkErr == nil && network.Egress.Status == 200 && network.Egress.IP != "" {
		set("proxy_transport", cage.CheckPassed, "出口 IP "+network.Egress.IP, "")
	} else {
		set("proxy_transport", cage.CheckUnknown, fmt.Sprintf("status=%d err=%v", network.Egress.Status, networkErr), "检查代理节点可用性")
	}

	dnsIssue, dnsConfirmed := dnsBypassIssue(boundary, false)
	if networkErr == nil && network.DNS.Status == 200 && !boundary.PublicDNSAnswered && dnsIssue == "" {
		set("dns_transport", cage.CheckPassed, "加密 DNS 解析通过，直连公共 DNS 已拦截", "")
	} else if dnsConfirmed || (boundaryErr == nil && boundary.PublicDNSAnswered) {
		set("dns_transport", cage.CheckFailed, firstNonEmpty(dnsIssue, "客机可直连公共 DNS"), "关闭客机直接外联 DNS 路径")
	} else {
		set("dns_transport", cage.CheckUnknown, firstNonEmpty(dnsIssue, "DNS 通道暂未返回有效结果"), "重试网络检测")
	}

	if boundaryErr == nil && !boundary.PublicConnected {
		set("udp_policy", cage.CheckPassed, "直连 UDP 未放行", "")
	} else if boundaryErr != nil {
		set("udp_policy", cage.CheckUnknown, boundaryErr.Error(), "重试网络检测")
	} else {
		set("udp_policy", cage.CheckFailed, "检测到直连 UDP 出站", "确认 macOS 出站阻断策略生效")
	}

	if boundaryErr == nil && gateErr == nil && s.ipv6PolicyVerified(boundary, state, afterGate, layoutOK) {
		set("ipv6_policy", cage.CheckPassed, "IPv6 已隔离并保持在接口限定范围内", "")
	} else if boundaryErr != nil || gateErr != nil {
		set("ipv6_policy", cage.CheckUnknown, "IPv6 状态尚不明确", "重试网络检测")
	} else {
		set("ipv6_policy", cage.CheckFailed, "检测到未受控 IPv6 路由或接口地址", "关闭 IPv6 或重新启动 macOS 环境")
	}

	s.setMessage("正在检测隔离浏览器设置与出口采样…")
	browser, browserErr := s.browserExitObservation(ctx, cfg)
	if browserErr == nil {
		if issue := s.browserSettingsIssue(browser, cfg); issue == "" {
			set("browser_settings", cage.CheckPassed, "浏览器返回 macOS 平台、时区及首选语言一致", "")
		} else {
			set("browser_settings", cage.CheckFailed, issue, "在设置中重新同步语言/时区并重试")
		}
	} else {
		set("browser_settings", cage.CheckUnknown, browserErr.Error(), "确认 macOS 隔离浏览器可启动后重试")
	}

	faultStart, faultErr := client.SetFault(ctx, true)
	faultTerm, faultTermErr := s.macOSGuestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	faultBrowser, faultBrowserErr := s.macOSBrowserObservation(ctx, cfg, true)
	_, _ = client.SetFault(ctx, false)
	faultEnd, faultEndErr := client.Status(ctx)
	if faultErr == nil && faultEndErr == nil && faultTermErr == nil && faultBrowserErr == nil &&
		faultTerm.Egress.Status == 503 && faultTerm.DNS.Status == 503 && faultBrowser.Network.Status == 503 &&
		faultEnd.Counters.FaultTCP >= faultStart.Counters.FaultTCP+2 && faultEnd.Counters.FaultDNS > faultStart.Counters.FaultDNS {
		set("fail_closed", cage.CheckPassed, "故障演练期间终端、DNS 与浏览器均返回 503", "")
	} else {
		set("fail_closed", cage.CheckUnknown, "故障演练未完整返回 503 计数", "请重新运行网络检测")
	}

	s.setMessage("正在核对三端出口 IP 与出口规则…")
	exitIP := ""
	missing := s.deps.Proxy.IncompleteExitSamples(hostIP, hostErr, network.Egress, networkErr, browser.Network, browserErr)
	var candidate *core.MacOSExitCandidate
	if missing != "" {
		set("exit_consistency", cage.CheckUnknown, missing, "请确认代理与客机联网后重试")
	} else if hostIP != network.Egress.IP || hostIP != browser.Network.IP {
		set("exit_consistency", cage.CheckFailed,
			fmt.Sprintf("宿主（%s）、客机终端（%s）与隔离浏览器（%s）出口 IP 不一致，为防封号保持外网关闭", hostIP, network.Egress.IP, browser.Network.IP),
			"检查代理分流规则或更换独享固定节点")
	} else {
		exitIP = hostIP
		if hostErr == nil && networkErr == nil && browserErr == nil {
			candidate = macOSStaticCandidate(cfg, afterGate.RunID, hostIP, network.Egress, browser.Network)
		}
		exitState, exitReason := s.checkExitPolicy(ctx, cfg, exitIP)
		set("exit_consistency", cage.CheckFailed, exitReason, "更换合规出口节点或检查出口规则")
		if exitState != cage.CheckFailed {
			set("exit_consistency", exitState, exitReason, "更换合规出口节点或检查出口规则")
		}
	}

	s.mu.Lock()
	s.macOSExitCandidate = candidate
	if exitIP != "" {
		s.exitIP = exitIP
	}
	s.mu.Unlock()

	s.appendSafetySupplementalChecks(&report, cfg, hostIP)
	s.publishReport(report)

	if authErr := report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()); authErr == nil {
		grantState, grantErr := client.Grant(ctx, report)
		if grantErr != nil {
			s.logger.Warn("gate grant failed", slog.String("source", "macos-safety"), slog.Any("err", grantErr))
			s.mu.Lock()
			s.safetyError = grantErr.Error()
			s.clearNetworkRecoveryLocked()
			s.mu.Unlock()
			s.publishSafety()
			return grantErr
		}
		s.mu.Lock()
		s.verifiedAt = time.Now()
		s.exitIP = exitIP
		s.lastTraceVerifiedAt = time.Now()
		s.lastTraceVerifiedIP = exitIP
		s.lastTraceConfig = cfg.Fingerprint()
		s.clearNetworkRecoveryLocked()
		s.mu.Unlock()
		s.PublishGate(grantState)
		return nil
	} else {
		reason := firstFailedCheckReason(report)
		closed, closeErr := client.Close(ctx, reason)
		if closeErr == nil {
			s.PublishGate(closed)
		}
		s.mu.Lock()
		s.safetyError = reason
		s.mu.Unlock()
		if reportHasUnknown(report) {
			s.scheduleNetworkRecovery(closed)
		}
		s.publishSafety()
		return authErr
	}
}

func macOSGuestMismatchDetail(v guestObservation, cfg cage.Config) string {
	var parts []string
	if macOSZone(v.TZ) != macOSZone(cfg.Timezone) || macOSZone(v.SystemTimezone) != macOSZone(cfg.Timezone) {
		parts = append(parts, fmt.Sprintf("时区期望 %s，实际 TZ=%s System=%s", cfg.Timezone, v.TZ, v.SystemTimezone))
	}
	if macOSLocale(v.ProcessLocale) != macOSLocale(cfg.Locale) || macOSLocale(v.SystemLocale) != macOSLocale(cfg.Locale) || macOSLocale(v.SystemLanguage) != macOSLocale(cfg.Locale) {
		parts = append(parts, fmt.Sprintf("语言期望 %s，实际 Process=%s System=%s Language=%s", cfg.Locale, v.ProcessLocale, v.SystemLocale, v.SystemLanguage))
	}
	if skew := guestClockSkewIssue(v, time.Now()); skew != "" {
		parts = append(parts, skew)
	}
	return strings.Join(parts, "；")
}
