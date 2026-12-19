package safety

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	maxGuestClockSkew = 30 * time.Second
	browserRetryDelay = time.Second
)

func (s *Service) guestObservation(ctx context.Context, input map[string]any) (guestObservation, error) {
	if s.deps.Guest == nil {
		return guestObservation{}, errors.New("隔离环境执行服务尚未就绪")
	}
	var observation guestObservation
	if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
		if err := rpc.CallGuestRPC(ctx, "safety.probe", input, &observation); err == nil {
			return observation, nil
		}
	}
	data, err := json.Marshal(input)
	if err != nil {
		return observation, err
	}
	command := "python3 -c " + shellescape.Quote(s.deps.Assets.SafetyProbePy) + " " + shellescape.Quote(base64.StdEncoding.EncodeToString(data))
	output, err := s.deps.Guest.GuestControl(ctx, "exec bash -lc "+shellescape.Quote(command), "safety-probe")
	if err != nil {
		s.logger.Warn("guest safety probe failed", slog.String("source", "safety-probe"), slog.Any("err", err))
		return observation, errors.New("隔离环境检测未返回完整结果，请确认环境就绪后重试")
	}
	if err = json.Unmarshal(output, &observation); err != nil {
		return observation, errors.New("隔离环境检测返回格式无效")
	}
	return observation, nil
}

func (s *Service) browserObservation(ctx context.Context, cfg cage.Config, network bool) (browserObservation, error) {
	if s.deps.GuestAPI == nil || s.deps.Runtime == nil {
		return browserObservation{}, errors.New("浏览器检测通道尚未就绪")
	}
	var observation browserObservation
	token := s.deps.Runtime.GuestCredentials().Token
	body, _ := json.Marshal(map[string]any{"network": network, "timezone": cfg.Timezone})
	data, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/audit", body)
	if err != nil || json.Unmarshal(data, &observation) != nil {
		return observation, errors.New("浏览器检测未返回完整结果，请更新或重启环境")
	}
	return observation, nil
}

func (s *Service) browserExitObservation(ctx context.Context, cfg cage.Config) (browserObservation, error) {
	observation, err := s.browserObservation(ctx, cfg, true)
	if err != nil || browserSettingsMismatch(observation, cfg) != "" ||
		(observation.Network.Status != 0 && observation.Network.Status != http.StatusServiceUnavailable) {
		return observation, err
	}
	s.logger.Warn("transient browser exit probe failed, retrying",
		slog.String("source", "safety-probe"),
		slog.String("stage", "browser"),
		slog.Int("retry", 1),
		slog.Int("status", observation.Network.Status),
	)
	s.setMessage("浏览器出口检测暂时未成功，正在重试一次；外网保持关闭…")
	timer := time.NewTimer(browserRetryDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return observation, ctx.Err()
	case <-timer.C:
		return s.browserObservation(ctx, cfg, true)
	}
}

func guestClockSkewIssue(v guestObservation, hostNow time.Time) string {
	if v.UnixTimeMs == nil {
		return ""
	}
	delta := time.Duration(*v.UnixTimeMs-hostNow.UnixMilli()) * time.Millisecond
	if delta > maxGuestClockSkew || delta < -maxGuestClockSkew {
		return fmt.Sprintf("隔离环境系统时钟与标准时间偏差过大（偏差 %.1f 秒，允许上限 30 秒）", delta.Seconds())
	}
	return ""
}

func guestSettingsMatch(v guestObservation, cfg cage.Config) bool {
	return linuxGuestSettingsMismatch(v, cfg) == ""
}

func effectiveTimezoneIssue(v guestObservation, cfg cage.Config) string {
	loc, err := time.LoadLocation(cfg.Timezone)
	if err != nil || loc == nil {
		return fmt.Sprintf("无法识别配置时区 %q", cfg.Timezone)
	}
	expected := 0
	if v.UTCOffsetExpected != nil {
		expected = *v.UTCOffsetExpected
	} else if cfg.Timezone != "" {
		_, off := time.Now().In(loc).Zone()
		expected = off
	}
	if v.UTCOffsetActual == nil || v.UTCOffsetSystem == nil {
		if v.LocaltimeTarget != "" && cfg.Timezone != "" && !strings.HasSuffix(v.LocaltimeTarget, "/"+cfg.Timezone) {
			return fmt.Sprintf("/etc/localtime 指向不一致（期望 %q，实际 %q）", cfg.Timezone, v.LocaltimeTarget)
		}
		return ""
	}
	if *v.UTCOffsetActual != expected || *v.UTCOffsetSystem != expected {
		return fmt.Sprintf("进程实际 UTC 偏移不一致（期望 %d，TZ=%d，系统=%d）", expected, *v.UTCOffsetActual, *v.UTCOffsetSystem)
	}
	return ""
}

func linuxGuestSettingsMismatch(v guestObservation, cfg cage.Config) string {
	var mismatches []string
	if !v.LocaleValid {
		mismatches = append(mismatches, "系统语言环境无法加载")
	}
	if v.TZ != cfg.Timezone {
		mismatches = append(mismatches, fmt.Sprintf("TZ 变量不一致（期望 %q，实际 %q）", cfg.Timezone, v.TZ))
	}
	if v.SystemTimezone != cfg.Timezone {
		mismatches = append(mismatches, fmt.Sprintf("系统时区文件不一致（期望 %q，实际 %q）", cfg.Timezone, v.SystemTimezone))
	}
	if v.Lang != cfg.Locale {
		mismatches = append(mismatches, fmt.Sprintf("LANG 不一致（期望 %q，实际 %q）", cfg.Locale, v.Lang))
	}
	if v.LCAll != cfg.Locale {
		mismatches = append(mismatches, fmt.Sprintf("LC_ALL 不一致（期望 %q，实际 %q）", cfg.Locale, v.LCAll))
	}
	if issue := effectiveTimezoneIssue(v, cfg); issue != "" {
		mismatches = append(mismatches, issue)
	}
	if skew := guestClockSkewIssue(v, time.Now()); skew != "" {
		mismatches = append(mismatches, skew)
	}
	return strings.Join(mismatches, "；")
}

func isMacOSPlatform(platform string) bool {
	p := strings.TrimSpace(platform)
	if p == "" {
		return false
	}
	lower := strings.ToLower(p)
	return lower == "macintel" || lower == "macos" || strings.Contains(lower, "mac")
}

func containsElectronBrand(brands []string) bool {
	for _, b := range brands {
		if strings.Contains(strings.ToLower(strings.TrimSpace(b)), "electron") {
			return true
		}
	}
	return false
}

func browserSettingsMismatch(v browserObservation, cfg cage.Config) string {
	var mismatches []string
	expectedTZ := v.ExpectedTimezone
	if expectedTZ == "" {
		expectedTZ = cfg.Timezone
	}
	if v.Timezone == "" || v.Timezone != expectedTZ {
		mismatches = append(mismatches, fmt.Sprintf("时区不一致（期望 %q，实际 %q）", cfg.Timezone, v.Timezone))
	}
	japanese := strings.EqualFold(cfg.BrowserLanguage, "ja-JP") && strings.EqualFold(v.Language, "ja")
	if !strings.EqualFold(v.Language, cfg.BrowserLanguage) && !japanese {
		mismatches = append(mismatches, fmt.Sprintf("语言不一致（期望 %q，实际 %q）", cfg.BrowserLanguage, v.Language))
	}
	hostNative := strings.EqualFold(strings.TrimSpace(v.Mode), "host-native")
	if hostNative {
		if !isMacOSPlatform(v.Platform) {
			mismatches = append(mismatches, fmt.Sprintf("系统标识不一致（宿主原生模式期望 macOS/MacIntel，实际 %q）", v.Platform))
		}
		if v.ProxyEnforced != nil && !*v.ProxyEnforced {
			mismatches = append(mismatches, "宿主浏览器未强制启用本地防泄露代理")
		}
		if v.DNSLocalBlocked != nil && !*v.DNSLocalBlocked {
			mismatches = append(mismatches, "宿主浏览器未阻断宿主机本地 DNS 解析")
		}
		if containsElectronBrand(v.UserAgentDataBrands) || (v.Device != nil && containsElectronBrand(v.Device.ClientHintBrands)) {
			mismatches = append(mismatches, "浏览器 Client Hints 暴露了 Electron 运行时标识")
		}
	} else {
		if !strings.HasPrefix(v.Platform, "Linux") {
			mismatches = append(mismatches, fmt.Sprintf("系统标识不一致（期望 Linux，实际 %q）", v.Platform))
		}
	}
	// Shared anti-leak & anti-automation invariants enforced across both host-native and Linux guest browsers.
	if p := strings.TrimSpace(v.WebRTCPolicy); p != "" && p != "disable_non_proxied_udp" {
		mismatches = append(mismatches, fmt.Sprintf("浏览器 WebRTC 策略未禁用直连 UDP（当前 %q）", p))
	}
	if v.QUICDisabled != nil && !*v.QUICDisabled {
		mismatches = append(mismatches, "浏览器未禁用 QUIC/UDP 出站")
	}
	if (v.WebDriver != nil && *v.WebDriver) || (v.Device != nil && v.Device.WebDriver) {
		mismatches = append(mismatches, "浏览器暴露了自动化标记（navigator.webdriver）")
	}
	if v.Device != nil && v.Device.WorkerTimezone != "" && v.Timezone != "" && v.Device.WorkerTimezone != v.Timezone {
		mismatches = append(mismatches, fmt.Sprintf("Worker 时区（%s）与页面主线程时区（%s）不一致", v.Device.WorkerTimezone, v.Timezone))
	}
	if v.BareBaseline != nil && !v.BareBaseline.Passed {
		mismatches = append(mismatches, "浏览器基础指纹基线自检未通过（bare_baseline）")
	}
	if v.WebRTCICELeak != nil && v.WebRTCICELeak.Checked && v.WebRTCICELeak.Leaked {
		mismatches = append(mismatches, "浏览器 WebRTC ICE 候选地址实测存在本地 IP 泄露")
	}
	if v.RuntimeHardening != nil && !v.RuntimeHardening.ProxyPortMatched {
		mismatches = append(mismatches, "宿主浏览器实际代理端口与受控代理端口不匹配")
	}
	return strings.Join(mismatches, "；")
}

// BoundaryProbeInput builds the JSON request payload sent to guest boundary probes.
func BoundaryProbeInput(port int, nonce, privateFile, sharedFile, challenge string) map[string]any {
	return boundaryProbeInput(port, nonce, privateFile, sharedFile, challenge)
}

func boundaryProbeInput(port int, nonce, privateFile, sharedFile, challenge string) map[string]any {
	return map[string]any{
		"stage":           "boundary",
		"control_port":    port,
		"nonce":           nonce,
		"management_host": vzengine.DefaultGatewayIP,
		"private_file":    core.GuestPath(privateFile),
		"shared_file":     core.GuestPath(sharedFile),
		"challenge":       challenge,
	}
}

func filesystemBoundaryVerified(layout bool, boundary guestObservation, data, challenge string, noHostProjects bool) bool {
	if !layout || boundary.PrivateFile != "unreachable" {
		return false
	}
	if noHostProjects {
		return !boundary.SharedFile && data == challenge
	}
	return boundary.SharedFile && data == challenge+":guest"
}

func guestProxyEndpoint(cfg cage.Config, managementHost string) (string, int) {
	u, err := url.Parse(cfg.ProxyURL)
	if err != nil {
		return "", 0
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port <= 0 {
		return "", 0
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); strings.EqualFold(host, "localhost") || (ip != nil && (ip.IsLoopback() || ip.IsUnspecified())) {
		host = managementHost
	}
	return host, port
}

func hostReachIssue(v guestObservation, proxyExpected bool) (issue string, confirmed bool) {
	switch {
	case v.LinkLocalConnected != nil && *v.LinkLocalConnected:
		return "隔离环境直接连通了链路本地元数据地址（169.254.169.254）", true
	case v.ProxyEndpointConnected != nil && *v.ProxyEndpointConnected:
		return "隔离环境绕过环境外网络层直接连通了用户代理端口", true
	case v.LinkLocalConnected == nil:
		return "未读到链路本地元数据地址的直连结果", false
	case proxyExpected && v.ProxyEndpointConnected == nil:
		return "未读到用户代理端口的直连结果", false
	}
	return "", false
}

func dnsBypassIssue(v guestObservation) (issue string, confirmed bool) {
	switch {
	case v.DNSTCPConnected != nil && *v.DNSTCPConnected:
		return "隔离环境直接连通了公共 DNS 的 TCP/53", true
	case v.DoTConnected != nil && *v.DoTConnected:
		return "隔离环境直接连通了公共 DNS 的 DoT/853", true
	case !v.DNSUDPAttempted:
		return "隔离环境的 UDP/53 直连探针没有发出", false
	case v.DNSTCPConnected == nil || v.DoTConnected == nil:
		return "未读到公共 DNS 的 TCP/53 或 DoT/853 直连结果", false
	case v.Resolvers.Count == nil || *v.Resolvers.Count < 0 || v.Resolvers.Confined == nil:
		return "未能读取隔离环境的解析器配置", false
	case *v.Resolvers.Count == 0:
		return "隔离环境没有配置任何解析器", false
	case !*v.Resolvers.Confined:
		if len(v.Resolvers.Unconfined) > 0 {
			return fmt.Sprintf("隔离环境解析器指向环境外的地址（%s），查询可能绕过加密 DNS", strings.Join(v.Resolvers.Unconfined, ", ")), true
		}
		return "隔离环境解析器指向环境外的地址，查询可能绕过加密 DNS", true
	}
	return "", false
}

func (s *Service) ipv6PolicyVerified(v guestObservation, before, after cage.GateStatus, networkLayout bool) bool {
	if v.IPv6Connected || !after.PolicyVerified || !networkLayout {
		return false
	}
	if v.IPv6GlobalAddresses == nil || *v.IPv6GlobalAddresses != 0 {
		return false
	}
	if v.IPv6DefaultRoutes < 0 {
		return false
	}
	if v.IPv6DefaultRoutes > 0 {
		return after.Counters.IPv6Denied > before.Counters.IPv6Denied
	}
	// When the guest kernel has a link-local IPv6 stack and emitted the signed
	// link-layer probe, require cryptographic attestation that the VM switch
	// actually dropped it (confirming IPv6 is unplumbed in gvproxy).
	if v.IPv6LinkProbeAttempted {
		return after.IPv6LinkProbeCheck != "" && after.IPv6LinkProbeCheck == after.CheckID
	}
	return true
}

func (s *Service) inspectVMLayout() (bool, bool) {
	if s.deps.Guest != nil {
		return s.deps.Guest.InspectVMLayout()
	}
	return false, false
}

func exitLocation(l core.Location) cage.ExitLocation {
	return cage.ExitLocation{
		IP:          l.IP,
		CountryCode: l.CountryCode,
		Country:     l.Country,
		Region:      l.Region,
		RegionCode:  l.RegionCode,
		City:        l.City,
		Timezone:    l.Timezone,
		ASN:         l.ASN,
	}
}

// CheckExitPolicy verifies an observed exit IP against geolocation rules and cfg.ExitPolicy.
func (s *Service) CheckExitPolicy(ctx context.Context, cfg cage.Config, ip string) (cage.CheckState, string) {
	return s.checkExitPolicy(ctx, cfg, ip)
}

func (s *Service) checkExitPolicy(ctx context.Context, cfg cage.Config, ip string) (cage.CheckState, string) {
	if ip == "" {
		return cage.CheckUnknown, "出口 IP 未知"
	}
	if ledger, ok := s.deps.Accounts.(core.DedicatedExitLedger); ok && ledger.IsBannedExitIP(ip) {
		return cage.CheckFailed, fmt.Sprintf("当前出口 IP（%s）曾关联已封禁账号（180 天黑名单隔离），外网已拒绝放行", ip)
	}
	s.mu.Lock()
	cached, ok := s.getLocationLocked(ip)
	s.mu.Unlock()
	if !ok && s.deps.Proxy != nil {
		if probed, err := s.deps.Proxy.ProbeLocationForIP(ctx, cfg, ip); err == nil {
			cached = probed
			ok = true
			s.mu.Lock()
			s.putLocationLocked(ip, probed)
			copied := probed
			s.location = &copied
			s.mu.Unlock()
		}
	}
	var locPtr *cage.ExitLocation
	if ok {
		loc := exitLocation(cached)
		locPtr = &loc
	}
	state, reason := cfg.ExitPolicy.Evaluate(ip, locPtr)
	if state == cage.CheckPassed && ok {
		blockHosting := s.deps.Prefs != nil && s.deps.Prefs.GetPreferences().BlockHostingASN
		intel := exitpolicy.IPIntel{
			IP:           cached.IP,
			CountryCode:  cached.CountryCode,
			RIRCountry:   cached.RIRCountry,
			NativeIP:     cached.NativeIP,
			ASN:          cached.ASN,
			IsDatacenter: cached.IsDatacenter,
			IsProxy:      cached.IsProxy,
			IsVPN:        cached.IsVPN,
			IsTor:        strings.EqualFold(strings.TrimSpace(cached.CountryCode), "T1"),
			IsMobile:     cached.IsMobile,
			RiskScore:    cached.RiskScore,
			Source:       cached.IntelSource,
		}
		if repState, repReason := exitpolicy.EvaluateReputation(intel, cached.ASN, blockHosting); repState != exitpolicy.Passed {
			if asn := strings.TrimSpace(cached.ASN); asn != "" && !strings.Contains(strings.ToUpper(repReason), "ASN") {
				repReason = fmt.Sprintf("%s（ASN: %s）", repReason, asn)
			}
			return repState, repReason
		}
	}
	return state, reason
}
