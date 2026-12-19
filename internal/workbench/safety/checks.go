package safety

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	exitProbeMinInterval          = 45 * time.Second
	exitProbeJitterWindow         = 15 * time.Second
	edgeTraceMinInterval          = 20 * time.Minute
	edgeTraceJitterWindow         = 10 * time.Minute
	maxConsecutiveExitProbeErrors = 3
	guestClockMonitorInterval     = 10 * time.Minute
	guestClockMonitorDriftLimit   = 2 * time.Second
	guestClockMaxSlewDeltaMs      = 2000
	dedicatedExitProbeInterval    = 30 * time.Second
)

func newSafetyReport(state cage.GateStatus, cfg cage.Config) cage.SafetyReport {
	now := time.Now()
	id := core.RandomToken()
	if len(id) > 32 {
		id = id[:32]
	}
	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            id,
		RunID:         state.RunID,
		CheckID:       state.CheckID,
		Configuration: cfg.Fingerprint(),
		CreatedAt:     now,
	}
	for _, item := range [][2]string{
		{"egress_policy", "环境外出站约束"},
		{"proxy_transport", "终端检测通道"},
		{"dns_transport", "DNS 与解析约束"},
		{"guest_settings", "系统时区与语言"},
		{"browser_settings", "浏览器时区与语言"},
		{"filesystem_boundary", "共享文件与宿主私有目录"},
		{"management_boundary", "宿主管理接口"},
		{"fail_closed", "代理故障关闭"},
		{"udp_policy", "UDP 出站约束"},
		{"ipv6_policy", "IPv6 出站约束"},
		{"exit_consistency", "出口符合已保存规则"},
	} {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        item[0],
			Title:     item[1],
			Critical:  true,
			State:     cage.CheckUnknown,
			Evidence:  "尚未取得证据",
			Remedy:    "完成检测后查看结果；未知项目不会自动通过",
			CheckedAt: now,
		})
	}
	return report
}

func safetyCheckSetter(report *cage.SafetyReport, publish func(cage.SafetyReport)) func(id string, result cage.CheckState, evidence, remedy string) {
	return func(id string, result cage.CheckState, evidence, remedy string) {
		for i := range report.Checks {
			if report.Checks[i].ID == id {
				report.Checks[i].State = result
				report.Checks[i].Evidence = evidence
				report.Checks[i].Remedy = remedy
				report.Checks[i].CheckedAt = time.Now()
			}
		}
		if publish != nil {
			publish(*report)
		}
	}
}

func (s *Service) appendSafetySupplementalChecks(report *cage.SafetyReport, cfg cage.Config, hostIP string) {
	s.mu.Lock()
	autoTimezone := false
	blockHostingASN := false
	if s.deps.Prefs != nil {
		prefs := s.deps.Prefs.GetPreferences()
		autoTimezone = prefs.AutoTimezone
		blockHostingASN = prefs.BlockHostingASN
	}
	hostLoc, hasHostLoc := s.getLocationLocked(hostIP)
	s.mu.Unlock()

	if autoTimezone && hasHostLoc && hostLoc.Timezone != "" && cfg.Timezone != "" && hostLoc.Timezone != cfg.Timezone {
		for i := range report.Checks {
			if report.Checks[i].ID == "guest_settings" {
				report.Checks[i].State = cage.CheckFailed
				report.Checks[i].Evidence = fmt.Sprintf("当前出口 IP 所在时区（%s）与隔离环境时区（%s）不一致；切换跨时区节点后需同步时区设置", hostLoc.Timezone, cfg.Timezone)
				report.Checks[i].Remedy = "在「设置 → 语言与时区」重新应用「自动时区」，或重启环境使新节点时区生效"
			}
		}
	}

	reputationCheck := cage.SafetyCheck{
		ID:        "third_party_reputation",
		Title:     "第三方 IP 信誉与原生度画像",
		State:     cage.CheckUnknown,
		CheckedAt: time.Now(),
		Evidence:  "尚未获取出口 IP 画像。完成节点检测或安全实测后将自动比对 RDAP 原生度与代理风险评分。",
	}
	if hasHostLoc && (hostLoc.ASN != "" || hostLoc.IntelSource != "") {
		intel := exitpolicy.IPIntel{
			IP:           hostLoc.IP,
			CountryCode:  hostLoc.CountryCode,
			RIRCountry:   hostLoc.RIRCountry,
			NativeIP:     hostLoc.NativeIP,
			ASN:          hostLoc.ASN,
			IsDatacenter: hostLoc.IsDatacenter,
			IsProxy:      hostLoc.IsProxy,
			IsVPN:        hostLoc.IsVPN,
			IsTor:        strings.EqualFold(strings.TrimSpace(hostLoc.CountryCode), "T1"),
			IsMobile:     hostLoc.IsMobile,
			RiskScore:    hostLoc.RiskScore,
			Source:       hostLoc.IntelSource,
		}
		exitClass, provider := exitpolicy.ClassifyExitClass(intel, hostLoc.ASN)
		repState, repReason := exitpolicy.EvaluateReputation(intel, hostLoc.ASN, blockHostingASN)
		nativeDesc := ""
		if hostLoc.NativeIP != nil {
			if *hostLoc.NativeIP {
				nativeDesc = fmt.Sprintf("原生 IP（RDAP=%s）", hostLoc.RIRCountry)
			} else {
				nativeDesc = fmt.Sprintf("广播 IP（RDAP=%s→%s）", hostLoc.RIRCountry, hostLoc.CountryCode)
			}
		}
		riskDesc := ""
		if hostLoc.RiskScore != nil {
			riskDesc = fmt.Sprintf("，风险分 %d/100", *hostLoc.RiskScore)
		}
		switch {
		case intel.IsTor:
			reputationCheck.State = cage.CheckFailed
			reputationCheck.Critical = true
			reputationCheck.Evidence = repReason
			reputationCheck.Remedy = "当前出口为 Tor 节点，请立即更换原生住宅出口节点"
		case exitClass == "high_risk":
			reputationCheck.State = cage.CheckFailed
			reputationCheck.Critical = repState == exitpolicy.Failed
			reputationCheck.Evidence = fmt.Sprintf("检测到高风险 / 共享代理出口（%s%s），运行消费级 Claude 订阅极易触发跳盾或封禁。", hostLoc.ASN, riskDesc)
			if blockHostingASN {
				reputationCheck.Remedy = "已开启「拦截机房 / VPN 出口」，当前高风险出口外网已拦截；请更换原生住宅节点，或在「设置 → 网络与代理」关闭该开关"
			} else {
				reputationCheck.Remedy = "请立即更换为独享原生住宅（ISP/Residential）出口节点"
			}
		case exitClass == "hosting":
			reputationCheck.State = cage.CheckFailed
			reputationCheck.Critical = repState == exitpolicy.Failed
			if provider == "" {
				provider = "Datacenter"
			}
			reputationCheck.Evidence = fmt.Sprintf("检测到当前出口属于数据中心/云主机运营商（%s · %s%s），运行消费级 Claude 订阅极易触发跳盾验证、绑卡拒付或新号封禁。", hostLoc.ASN, provider, riskDesc)
			if blockHostingASN {
				reputationCheck.Remedy = "已开启「拦截机房 / VPN 出口」，当前机房节点外网已拦截；请更换原生 / 住宅节点，或在「设置 → 网络与代理」关闭该开关"
			} else {
				reputationCheck.Remedy = "机房节点仍可正常联网；如追求更高抗风控稳定性，可在「设置 → 网络与代理」切换为原生或住宅节点"
			}
		case intel.IsVPN:
			reputationCheck.State = cage.CheckFailed
			reputationCheck.Critical = repState == exitpolicy.Failed
			reputationCheck.Evidence = repReason
			if blockHostingASN {
				reputationCheck.Remedy = "已开启「拦截机房 / VPN 出口」，当前 VPN 出口已拦截；请更换原生住宅节点，或在「设置 → 网络与代理」关闭该开关"
			} else {
				reputationCheck.Remedy = "当前出口具有公共 VPN 特征，建议更换独享原生住宅出口节点"
			}
		case exitClass == "residential":
			if hostLoc.IntelSource != "" && hostLoc.IntelSource != "local_fallback" {
				reputationCheck.State = cage.CheckPassed
				reputationCheck.Evidence = fmt.Sprintf("已通过多源画像核验：%s，住宅/ISP 出口（%s%s）。", nativeDesc, hostLoc.ASN, riskDesc)
			} else {
				reputationCheck.State = cage.CheckUnknown
				reputationCheck.Evidence = fmt.Sprintf("本地规则识别为住宅/ISP 运营商（%s），外网风险库暂未返回，建议结合第三方纯净度检测复核。", hostLoc.ASN)
			}
		default:
			reputationCheck.State = cage.CheckUnknown
			if nativeDesc != "" || riskDesc != "" {
				reputationCheck.Evidence = fmt.Sprintf("当前出口 %s（%s%s）未命中机房黑名单，但非典型家宽 ISP。", hostLoc.ASN, nativeDesc, riskDesc)
			} else {
				reputationCheck.Evidence = fmt.Sprintf("当前出口运营商 %s 未命中内置常见机房 ASN 名单，但不能证明为独享住宅 IP（请结合第三方纯净度检测确认）。", hostLoc.ASN)
			}
		}
	}
	report.Checks = append(report.Checks, reputationCheck)

	if s.deps.Accounts != nil {
		if warning := s.deps.Accounts.EvaluateSharedExitWarningForAccounts(); warning != "" {
			report.Checks = append(report.Checks, cage.SafetyCheck{
				ID:        "account_shared_exit",
				Title:     "多账号共享出口风险提示",
				State:     cage.CheckUnknown,
				CheckedAt: time.Now(),
				Evidence:  warning,
			})
		}
	}
}

func (s *Service) finalizeSafetyReport(report *cage.SafetyReport) {
	if report == nil {
		return
	}
	s.publishReport(*report)
	if s.profile() != "" {
		if err := core.WritePrivate(filepath.Join(s.profile(), "last-safety-report.json"), *report); err != nil {
			s.logger.Warn("save safety report failed", slog.String("source", "safety"), slog.Any("err", err))
		}
	}
}

func reportHasUnknown(report cage.SafetyReport) bool {
	for _, c := range report.Checks {
		if c.Critical && c.State == cage.CheckUnknown {
			return true
		}
	}
	return false
}

// RunSafetyCheck runs the full verification suite for Linux guests and opens the egress gate on pass.
func (s *Service) RunSafetyCheck() error {
	if !s.vmRunning() {
		return errors.New("请先启动环境再进行网络检测")
	}
	if s.deps.Proxy == nil {
		return errors.New("代理服务尚未就绪")
	}

	ctx, cancel := context.WithCancel(s.operationContext())
	defer cancel()
	s.mu.Lock()
	s.checkCancel = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.checkCancel = nil
		s.mu.Unlock()
	}()

	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if err := cfg.RequireManagedProxy(s.profile()); err != nil {
		return err
	}
	if err := s.SaveNetworkIntent(false); err != nil {
		_ = s.RevokeNetworkNow("网络开关意图无法保存到本地，外网保持关闭", true)
		return err
	}
	s.mu.Lock()
	s.networkPaused = false
	s.hardRevoked = false
	s.hardRevokeReason = ""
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
	s.publishReport(report)
	defer func() {
		s.finalizeSafetyReport(&report)
	}()

	s.setMessage("正在验证离线约束、共享文件与系统配置…")

	var boundary guestObservation
	var boundaryErr error
	var afterGate cage.GateStatus
	var gateErr error

	privateFile, err := os.CreateTemp(s.profile(), ".ws-private-probe-*")
	if err != nil {
		return usererror.Wrap("创建宿主私有隔离检查文件", err, "请确认环境配置目录存在且可写")
	}
	defer os.Remove(privateFile.Name())
	defer privateFile.Close()

	shareRoot := s.envDir()
	sharedFile, err := os.CreateTemp(shareRoot, ".ws-share-probe-*")
	if err != nil {
		return usererror.Wrap("创建项目共享检查文件", err, "请确认环境目录仍存在且可写")
	}
	defer os.Remove(sharedFile.Name())
	defer sharedFile.Close()
	challenge := core.RandomToken()
	if _, err = sharedFile.WriteString(challenge); err != nil {
		return err
	}
	_ = sharedFile.Sync()

	sharedGuestPath := sharedFile.Name()
	if s.deps.Projects != nil {
		if guestRoot := s.deps.Projects.CLIWorkspace(shareRoot); guestRoot != "" {
			sharedGuestPath = strings.TrimRight(guestRoot, "/") + "/" + filepath.Base(sharedFile.Name())
		}
	}
	boundaryInput := boundaryProbeInput(originPortFromURL(s.origin()), report.ID, privateFile.Name(), sharedGuestPath, challenge)
	boundaryInput["timezone"] = cfg.Timezone
	boundaryInput["run_id"] = state.RunID
	boundaryInput["check_id"] = state.CheckID
	if host, port := guestProxyEndpoint(cfg, boundaryInput["management_host"].(string)); port != 0 {
		boundaryInput["proxy_host"], boundaryInput["proxy_port"] = host, port
	}

	boundary, boundaryErr = s.guestObservation(ctx, boundaryInput)
	if boundaryErr == nil {
		var boundarySkewMs *int64
		needsClockSync := false
		if boundary.UnixTimeMs != nil {
			deltaMs := *boundary.UnixTimeMs - time.Now().UnixMilli()
			absMs := deltaMs
			if absMs < 0 {
				absMs = -absMs
			}
			boundarySkewMs = &deltaMs
			needsClockSync = absMs > guestClockMaxSlewDeltaMs
		}
		if (needsClockSync || guestClockSkewIssue(boundary, time.Now()) != "") && s.deps.Guest != nil {
			clockSynced := false
			if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
				var slewRes struct {
					DeltaMs int64  `json:"delta_ms"`
					Method  string `json:"method"`
				}
				slewCtx, slewCancel := context.WithTimeout(ctx, 4*time.Second)
				if rpc.CallGuestRPC(slewCtx, "clock.slew", map[string]any{"host_unix_ms": time.Now().UnixMilli()}, &slewRes) == nil {
					clockSynced = true
				}
				slewCancel()
			}
			if !clockSynced {
				if _, syncErr := s.deps.Guest.GuestControl(ctx, fmt.Sprintf("sudo -n date -u -s '@%d' >/dev/null", time.Now().Unix()), "clock-sync"); syncErr == nil {
					clockSynced = true
				}
			}
			if clockSynced {
				if refreshed, refreshErr := s.guestObservation(ctx, map[string]any{"stage": "environment", "timezone": cfg.Timezone}); refreshErr == nil && refreshed.UnixTimeMs != nil {
					boundary.UnixTimeMs = refreshed.UnixTimeMs
					boundary.UTCOffsetActual = refreshed.UTCOffsetActual
					boundary.UTCOffsetSystem = refreshed.UTCOffsetSystem
					boundary.UTCOffsetExpected = refreshed.UTCOffsetExpected
					deltaMs := *refreshed.UnixTimeMs - time.Now().UnixMilli()
					boundarySkewMs = &deltaMs
				}
			}
		}
		s.mu.Lock()
		s.lastGuestProbeAt = time.Now()
		s.lastGuestClockSkewMs = boundarySkewMs
		s.lastLeakedEnvVars = append([]string(nil), boundary.LeakedEnvVars...)
		if boundary.LocaltimeIsSymlink != nil {
			v := *boundary.LocaltimeIsSymlink
			s.lastLocaltimeIsSymlink = &v
		} else {
			s.lastLocaltimeIsSymlink = nil
		}
		s.mu.Unlock()
	}

	sharesOK, netLayoutOK := s.inspectVMLayout()
	sharedData, _ := os.ReadFile(sharedFile.Name())
	if boundaryErr != nil {
		set("filesystem_boundary", cage.CheckUnknown, boundaryErr.Error(), "确认环境就绪后重新检测")
		set("management_boundary", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
		set("guest_settings", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
	} else {
		if filesystemBoundaryVerified(sharesOK, boundary, string(sharedData), challenge, false) {
			set("filesystem_boundary", cage.CheckPassed, "私有目录不可读取，项目工作区读写正常", "")
		} else {
			var reasons []string
			if !sharesOK {
				reasons = append(reasons, "虚拟共享目录挂载配置未通过校验")
			}
			if boundary.PrivateFile != "unreachable" {
				reasons = append(reasons, "宿主机私有目录未确认不可访问")
			}
			if !boundary.SharedFile || string(sharedData) != challenge+":guest" {
				reasons = append(reasons, "授权工作区读写回环验证未通过")
			}
			if len(reasons) == 0 {
				reasons = append(reasons, "文件系统隔离校验未通过")
			}
			set("filesystem_boundary", cage.CheckFailed, strings.Join(reasons, "；"), "请重启环境使磁盘隔离和目录授权生效")
		}
		hostIssue, hostConfirmed := hostReachIssue(boundary, cfg.ProxyURL != "")
		if !boundary.ManagementConnected && !hostConfirmed && hostIssue == "" {
			set("management_boundary", cage.CheckPassed, "隔离环境无法直连宿主管理端口与代理端口", "")
		} else if boundary.ManagementConnected || hostConfirmed {
			set("management_boundary", cage.CheckFailed, firstNonEmpty(hostIssue, "隔离环境可直接访问宿主管理服务"), "检查环境网络隔离策略")
		} else {
			set("management_boundary", cage.CheckUnknown, hostIssue, "重试网络检测")
		}
		if guestSettingsMatch(boundary, cfg) {
			set("guest_settings", cage.CheckPassed, fmt.Sprintf("隔离环境时区（%s）与系统语言（%s）均符合已应用配置", cfg.Timezone, cfg.Locale), "")
		} else {
			mismatch := linuxGuestSettingsMismatch(boundary, cfg)
			if mismatch == "" {
				mismatch = fmt.Sprintf("隔离环境时区或语言与已保存配置不一致（环境变量时区 %s、系统时区 %s、进程语言 %s、系统语言 %s）",
					firstNonEmpty(boundary.TZ, "未设置"),
					firstNonEmpty(boundary.SystemTimezone, "未设置"),
					firstNonEmpty(boundary.ProcessLocale, "未设置"),
					firstNonEmpty(boundary.SystemLocale, "未设置"),
				)
			}
			set("guest_settings", cage.CheckFailed, mismatch, "请前往「设置 → 语言与时区」重新保存，或点击「重启环境」同步系统时区与语言")
		}
	}

	afterGate, gateErr = client.Status(ctx)
	if gateErr == nil {
		s.PublishGate(afterGate)
	}
	if boundaryErr == nil && gateErr == nil && netLayoutOK && afterGate.PolicyVerified && !boundary.PublicConnected {
		set("egress_policy", cage.CheckPassed, "无直连网卡及有效策略验证通过", "")
	} else if boundaryErr != nil || gateErr != nil {
		set("egress_policy", cage.CheckUnknown, firstNonEmpty(errString(boundaryErr), errString(gateErr)), "重新检测")
	} else {
		set("egress_policy", cage.CheckFailed, "环境存在未隔离网络路径或策略校验未通过", "重启环境并确保受控代理生效")
	}
	if boundaryErr == nil && gateErr == nil && boundary.UDPAttempted && !boundary.PublicConnected && afterGate.Counters.UDPDenied > state.Counters.UDPDenied {
		set("udp_policy", cage.CheckPassed, fmt.Sprintf("UDP 出站探针已被网络出口策略实测拦截（新增拦截 %d 次）", afterGate.Counters.UDPDenied-state.Counters.UDPDenied), "")
	} else if boundaryErr != nil || gateErr != nil {
		set("udp_policy", cage.CheckUnknown, firstNonEmpty(errString(boundaryErr), errString(gateErr)), "重试网络检测")
	} else if !boundary.UDPAttempted {
		set("udp_policy", cage.CheckUnknown, "隔离环境 UDP 边界探针未发出，无法证实 UDP 拦截", "重试网络检测")
	} else {
		set("udp_policy", cage.CheckFailed, "隔离环境发出 UDP 探针但未检测到拦截计数增加，可能存在未受控 UDP 出站", "确认 UDP 出站阻断策略并重启环境")
	}
	if boundaryErr == nil && gateErr == nil && s.ipv6PolicyVerified(boundary, state, afterGate, netLayoutOK) {
		evidence := "未发现未受控 IPv6 公网通路"
		if afterGate.IPv6LinkProbeCheck != "" && afterGate.IPv6LinkProbeCheck == afterGate.CheckID {
			evidence = "隔离环境 IPv6 链路探针已在虚拟交换机层实测丢弃，无公网 IPv6 地址与路由"
		}
		set("ipv6_policy", cage.CheckPassed, evidence, "")
	} else if boundaryErr != nil || gateErr != nil {
		set("ipv6_policy", cage.CheckUnknown, "IPv6 状态尚不明确", "重试网络检测")
	} else {
		set("ipv6_policy", cage.CheckFailed, "检测到未受控 IPv6 路由/地址或虚拟交换机层未拦截 IPv6 链路探针", "关闭 IPv6 或重启环境")
	}

	hostIP, hostErr := probeHostExitIP(ctx, cfg)
	network, networkErr := s.guestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	if networkErr == nil && network.PublicConnected {
		set("egress_policy", cage.CheckFailed, "网络探测阶段检测到未隔离公网连接", "重启环境并确保受控代理生效")
	}

	if networkErr == nil && network.Egress.Status == 200 && network.Egress.IP != "" {
		set("proxy_transport", cage.CheckPassed, "出口 IP "+network.Egress.IP, "")
	} else {
		if networkErr != nil {
			s.logger.Warn("guest network probe failed", slog.String("source", "safety-probe"), slog.Any("err", networkErr))
			set("proxy_transport", cage.CheckUnknown, "隔离环境终端出口探测未完成，未能读取代理出口地址", "检查代理连接与环境网络状态")
		} else if network.Egress.Status != 0 {
			set("proxy_transport", cage.CheckUnknown, fmt.Sprintf("隔离环境终端出口探测返回状态码 %d，未能确认有效出口 IP", network.Egress.Status), "检查代理连接与环境网络状态")
		} else {
			set("proxy_transport", cage.CheckUnknown, "隔离环境终端出口探测未返回有效出口 IP", "检查代理连接与环境网络状态")
		}
	}

	dnsIssue, dnsConfirmed := dnsBypassIssue(boundary)
	if networkErr == nil && network.DNS.Status == 200 && !boundary.PublicDNSAnswered && dnsIssue == "" {
		set("dns_transport", cage.CheckPassed, "加密 DNS 解析通过，直连公共 DNS 已拦截", "")
	} else if dnsConfirmed || (boundaryErr == nil && boundary.PublicDNSAnswered) {
		set("dns_transport", cage.CheckFailed, firstNonEmpty(dnsIssue, "隔离环境可直连公共 DNS"), "请点击「重启环境」自动清理旧网络配置并刷新隔离 DNS；若仍失败，检查环境内 /etc/netplan 与 /etc/resolv.conf 是否残留非隔离解析器")
	} else {
		set("dns_transport", cage.CheckUnknown, firstNonEmpty(dnsIssue, "DNS 探测未完成"), "重试网络检测")
	}

	browser, browserErr := s.browserExitObservation(ctx, cfg)
	if browserErr == nil {
		bareLeak := (browser.BareBaseline != nil && !browser.BareBaseline.Passed) ||
			(browser.WebRTCICELeak != nil && browser.WebRTCICELeak.Checked && browser.WebRTCICELeak.Leaked)
		issue := browserSettingsMismatch(browser, cfg)
		s.mu.Lock()
		s.lastBrowserBareBaselineFailed = bareLeak
		if bareLeak {
			s.lastBrowserLeakDetail = issue
		} else {
			s.lastBrowserLeakDetail = ""
		}
		s.mu.Unlock()
		if issue == "" {
			evidence := "浏览器诊断页面已读取隔离环境平台；实际时区与首选语言符合已应用配置"
			if strings.EqualFold(strings.TrimSpace(browser.Mode), "host-native") {
				evidence = "宿主原生浏览器已完成隔离代理、零本地 DNS/WebRTC/QUIC 泄露与时区/语言一致性校验"
			}
			set("browser_settings", cage.CheckPassed, evidence, "")
		} else {
			set("browser_settings", cage.CheckFailed, issue, "更新环境组件以补齐浏览器语言包并应用已保存设置；仍失败时查看各字段的期望值与实际值")
		}
	} else {
		set("browser_settings", cage.CheckUnknown, browserErr.Error(), "停止并重启环境以加载最新浏览器组件，再重新检测")
	}

	faultStart, faultErr := client.SetFault(ctx, true)
	faultTerm, faultTermErr := s.guestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	faultBrowser, faultBrowserErr := s.browserObservation(ctx, cfg, true)
	_, _ = client.SetFault(ctx, false)
	faultEnd, faultEndErr := client.Status(ctx)
	if faultErr == nil && faultEndErr == nil && faultTermErr == nil && faultBrowserErr == nil &&
		faultTerm.Egress.Status == 503 && faultTerm.DNS.Status == 503 && faultBrowser.Network.Status == 503 &&
		faultEnd.Counters.FaultTCP >= faultStart.Counters.FaultTCP+2 && faultEnd.Counters.FaultDNS > faultStart.Counters.FaultDNS {
		set("fail_closed", cage.CheckPassed, "在检测专用连接中注入代理不可用：终端、浏览器和 DNS 均失败，未改为直连；未停止用户的代理进程", "")
	} else {
		set("fail_closed", cage.CheckUnknown, "故障演练探测不完整", "重试安全检测")
	}

	exitIP := ""
	missing := s.deps.Proxy.IncompleteExitSamples(hostIP, hostErr, network.Egress, networkErr, browser.Network, browserErr)
	if missing != "" {
		set("exit_consistency", cage.CheckUnknown, missing, "请确认代理和环境联网正常后重试")
	} else if hostIP != network.Egress.IP || hostIP != browser.Network.IP {
		set("exit_consistency", cage.CheckFailed,
			fmt.Sprintf("宿主机（%s）、隔离环境终端（%s）与隔离浏览器（%s）采样到的公网出口 IP 不一致，疑似按请求轮换的动态池或代理分流异常；为防同会话跳 IP 触发风控，外网保持关闭", hostIP, network.Egress.IP, browser.Network.IP),
			"核对代理链与分流策略或切换独享静态节点")
	} else {
		exitIP = hostIP
		exitState, exitReason := s.checkExitPolicy(ctx, cfg, exitIP)
		set("exit_consistency", exitState, exitReason, "更换合规节点或调整出口策略")
	}

	s.appendSafetySupplementalChecks(&report, cfg, hostIP)
	s.publishReport(report)
	s.mu.Lock()
	if exitIP != "" {
		s.exitIP = exitIP
	}
	s.mu.Unlock()

	if authErr := report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()); authErr != nil {
		reason := firstFailedCheckReason(report)
		closed, closeErr := client.Close(ctx, reason)
		if closeErr == nil {
			s.PublishGate(closed)
		}
		hasUnknown := reportHasUnknown(report)
		s.mu.Lock()
		s.safetyError = reason
		if strings.Contains(state.Reason, "休眠") {
			s.wakeRecheckFailed = true
			s.wakeRecheckDetail = reason
		}
		if !hasUnknown {
			s.hardRevoked = true
			s.hardRevokeReason = reason
			s.clearNetworkRecoveryLocked()
		} else {
			s.hardRevoked = false
			s.hardRevokeReason = ""
		}
		s.mu.Unlock()
		if hasUnknown {
			s.scheduleNetworkRecovery(closed)
		}
		s.publishSafety()
		return authErr
	}

	grantState, grantErr := client.Grant(ctx, report)
	if grantErr != nil {
		s.mu.Lock()
		s.safetyError = grantErr.Error()
		s.clearNetworkRecoveryLocked()
		s.mu.Unlock()
		s.publishSafety()
		return grantErr
	}
	now := time.Now()
	s.mu.Lock()
	s.exitIP = exitIP
	s.verifiedAt = now
	s.lastExitProbeAt = now
	s.nextExitProbeDelay = nextJitteredInterval(exitProbeMinInterval, exitProbeJitterWindow)
	s.lastTraceVerifiedAt = now
	s.nextTraceVerifyDelay = nextJitteredInterval(edgeTraceMinInterval, edgeTraceJitterWindow)
	s.lastTraceVerifiedIP = exitIP
	s.lastTraceConfig = cfg.Fingerprint()
	s.consecutiveExitProbeFailures = 0
	s.lastClockSyncAt = now
	s.hardRevoked = false
	s.hardRevokeReason = ""
	s.lastGlobalIPDrifted = false
	s.lastGlobalDriftDetail = ""
	s.lastCountryFlipped = false
	s.lastCountryFlipDetail = ""
	s.wakeRecheckFailed = false
	s.wakeRecheckDetail = ""
	s.clearNetworkRecoveryLocked()
	s.mu.Unlock()
	s.PublishGate(grantState)
	return nil
}

var (
	probeHostExitIP          = cage.ProbeExitIP
	probeHostExitIPFast      = cage.ProbeExitIPWithoutTrace
	probeDedicatedExitIP     = cage.ProbeExitIPWithoutTrace
	revokeAccountEgress      = vzengine.RevokeAccountEgress
	clearAccountEgressRevoke = vzengine.ClearAccountEgressRevoke
)

func nextJitteredInterval(base, jitter time.Duration) time.Duration {
	if jitter <= 0 {
		return base
	}
	return base + time.Duration(rand.Int64N(int64(jitter)))
}

func (s *Service) shouldProbeExitIPLocked(now time.Time, cfgFP string) (due bool, needEdgeTrace bool) {
	if s.lastTraceVerifiedAt.IsZero() || s.lastTraceConfig != cfgFP {
		return true, true
	}
	traceDelay := s.nextTraceVerifyDelay
	if traceDelay <= 0 {
		traceDelay = edgeTraceMinInterval
	}
	if now.Sub(s.lastTraceVerifiedAt) >= traceDelay {
		return true, true
	}
	if s.lastExitProbeAt.IsZero() {
		return true, false
	}
	probeDelay := s.nextExitProbeDelay
	if probeDelay <= 0 {
		probeDelay = exitProbeMinInterval
	}
	return now.Sub(s.lastExitProbeAt) >= probeDelay, false
}

func (s *Service) monitorGuestClockDrift(ctx context.Context, cfg cage.Config) {
	if s.deps.Guest == nil {
		return
	}
	now := time.Now()
	s.mu.Lock()
	if !s.lastClockSyncAt.IsZero() && now.Sub(s.lastClockSyncAt) < guestClockMonitorInterval {
		s.mu.Unlock()
		return
	}
	s.lastClockSyncAt = now
	s.mu.Unlock()

	if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
		var slewRes struct {
			DeltaMs int64  `json:"delta_ms"`
			Method  string `json:"method"`
		}
		rpcCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		rpcErr := rpc.CallGuestRPC(rpcCtx, "clock.slew", map[string]any{"host_unix_ms": time.Now().UnixMilli()}, &slewRes)
		cancel()
		if rpcErr == nil {
			skew := slewRes.DeltaMs
			if slewRes.Method == "step" {
				skew = 0
			}
			s.mu.Lock()
			s.lastGuestClockSkewMs = &skew
			s.mu.Unlock()
			return
		}
	}

	obs, err := s.guestObservation(ctx, map[string]any{"stage": "environment", "timezone": cfg.Timezone})
	if err != nil || obs.UnixTimeMs == nil {
		return
	}
	deltaMs := time.Now().UnixMilli() - *obs.UnixTimeMs
	absMs := deltaMs
	if absMs < 0 {
		absMs = -absMs
	}
	s.mu.Lock()
	skewCopy := deltaMs
	s.lastGuestClockSkewMs = &skewCopy
	s.mu.Unlock()
	if absMs <= int64(guestClockMonitorDriftLimit/time.Millisecond) {
		return
	}
	if absMs <= guestClockMaxSlewDeltaMs {
		sec := deltaMs / 1000
		usec := (deltaMs % 1000) * 1000
		if usec < 0 {
			sec--
			usec += 1000000
		}
		slewCmd := fmt.Sprintf(`sudo -n python3 -c 'import ctypes,sys
class TV(ctypes.Structure): _fields_=[("s",ctypes.c_long),("u",ctypes.c_long)]
c=ctypes.CDLL("libc.so.6",use_errno=True); tv=TV(%d,%d)
sys.exit(0 if c.adjtime(ctypes.byref(tv),None)==0 else 1)' 2>/dev/null || sudo -n date -u -s '@%d' >/dev/null`, sec, usec, time.Now().Unix())
		_, _ = s.deps.Guest.GuestControl(ctx, slewCmd, "clock-sync")
		return
	}
	if _, stepErr := s.deps.Guest.GuestControl(ctx, fmt.Sprintf("sudo -n date -u -s '@%d' >/dev/null", time.Now().Unix()), "clock-sync"); stepErr == nil {
		zero := int64(0)
		s.mu.Lock()
		s.lastGuestClockSkewMs = &zero
		s.mu.Unlock()
	}
}

func (s *Service) monitorDedicatedAccountExits(ctx context.Context, cfg cage.Config) {
	profile := s.profile()
	if profile == "" {
		return
	}
	store, err := managedproxy.Load(profile)
	if err != nil || len(store.Listeners) == 0 {
		return
	}
	now := time.Now()
	s.mu.Lock()
	if !s.lastDedicatedProbeAt.IsZero() && now.Sub(s.lastDedicatedProbeAt) < dedicatedExitProbeInterval {
		s.mu.Unlock()
		return
	}
	idx := s.dedicatedProbeCursor % len(store.Listeners)
	s.dedicatedProbeCursor = (idx + 1) % len(store.Listeners)
	s.lastDedicatedProbeAt = now
	s.mu.Unlock()

	listener := store.Listeners[idx]
	accountID := strings.TrimPrefix(strings.TrimSpace(listener.ID), "acct-")
	if accountID == "" || listener.Port <= 0 || strings.TrimSpace(store.Auth) == "" {
		return
	}
	endpoint := fmt.Sprintf("socks5://cage:%s@127.0.0.1:%d", store.Auth, listener.Port)

	acctCfg := cfg
	acctCfg.ProxyURL = endpoint
	probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	exitIP, ipErr := probeDedicatedExitIP(probeCtx, acctCfg)
	if ipErr != nil || strings.TrimSpace(exitIP) == "" {
		return
	}
	exitIP = strings.TrimSpace(exitIP)

	var loc core.Location
	var hasLoc bool
	if s.deps.Proxy != nil {
		if probed, locErr := s.deps.Proxy.ProbeLocationForIP(probeCtx, acctCfg, exitIP); locErr == nil {
			loc = probed
			hasLoc = true
		}
	}
	country := strings.ToUpper(strings.TrimSpace(loc.CountryCode))
	asn := strings.TrimSpace(loc.ASN)
	blockHosting := s.deps.Prefs != nil && s.deps.Prefs.GetPreferences().BlockHostingASN

	intel := exitpolicy.IPIntel{
		IP:           exitIP,
		CountryCode:  country,
		RIRCountry:   loc.RIRCountry,
		NativeIP:     loc.NativeIP,
		ASN:          asn,
		IsDatacenter: loc.IsDatacenter,
		IsProxy:      loc.IsProxy,
		IsVPN:        loc.IsVPN,
		IsTor:        strings.EqualFold(country, "T1"),
		IsMobile:     loc.IsMobile,
		RiskScore:    loc.RiskScore,
		Source:       loc.IntelSource,
	}
	exitClass, _ := exitpolicy.ClassifyExitClass(intel, asn)
	isHosting := exitClass == "hosting" || intel.IsDatacenter

	var violationCode, violationReason string
	var locPtr *cage.ExitLocation
	if hasLoc {
		exLoc := exitLocation(loc)
		locPtr = &exLoc
	}
	if countryState, countryMsg := exitpolicy.CheckExitCountry(exitIP, locPtr); countryState == exitpolicy.Failed {
		violationCode = "dedicated_exit_revoked"
		violationReason = countryMsg
	} else if repState, repMsg := exitpolicy.EvaluateReputation(intel, asn, blockHosting); repState == exitpolicy.Failed {
		violationCode = "dedicated_exit_revoked"
		violationReason = repMsg
	}

	if ledger, ok := s.deps.Accounts.(core.DedicatedExitLedger); ok {
		bannedHit, crossCountryHit, ledgerDetail := ledger.RecordAccountLiveExit(accountID, exitIP, country, asn, isHosting)
		if bannedHit {
			violationCode = "banned_exit_tainted"
			violationReason = ledgerDetail
		} else if crossCountryHit && violationReason == "" {
			violationCode = "impossible_travel_risk"
			violationReason = ledgerDetail
		}
	}

	haSock := ""
	if instDir := s.instanceDir(); instDir != "" {
		haSock = filepath.Join(instDir, vzengine.HostAgentSock)
	}
	health := DedicatedExitHealth{
		AccountID:   accountID,
		ListenerID:  listener.ID,
		Port:        listener.Port,
		ExitIP:      exitIP,
		CountryCode: country,
		ExitClass:   exitClass,
		CheckedAt:   time.Now(),
	}
	if violationReason != "" {
		health.Revoked = true
		health.AlertCode = violationCode
		health.Reason = violationReason
		if haSock != "" {
			_, _ = revokeAccountEgress(probeCtx, haSock, accountID, violationReason)
		}
		if quarantine, ok := s.deps.Browser.(core.AccountProxyQuarantineController); ok {
			quarantine.RevokeAccountProxyEgress(accountID, violationReason)
		}
		s.mu.Lock()
		if s.dedicatedExits == nil {
			s.dedicatedExits = make(map[string]DedicatedExitHealth)
		}
		s.dedicatedExits[accountID] = health
		s.mu.Unlock()
		s.publishSafety()
		return
	}

	s.mu.Lock()
	prev := s.dedicatedExits[accountID]
	if s.dedicatedExits == nil {
		s.dedicatedExits = make(map[string]DedicatedExitHealth)
	}
	s.dedicatedExits[accountID] = health
	s.mu.Unlock()
	if prev.Revoked {
		if haSock != "" {
			_ = clearAccountEgressRevoke(probeCtx, haSock, accountID)
		}
		if quarantine, ok := s.deps.Browser.(core.AccountProxyQuarantineController); ok {
			quarantine.ClearAccountProxyEgressRevoke(accountID)
		}
		s.publishSafety()
	}
}

// MonitorSafety runs a single synchronous safety monitoring tick (renewing the
// egress gate, checking exit IP drift when due, and monitoring guest clock drift).
// Overlapping invocations are coalesced via an atomic single-flight guard and
// never spawn unbounded background goroutines.
func (s *Service) MonitorSafety() {
	s.runMonitorTick(false)
}

// CancelMonitor cancels an in-flight monitor tick probe so foreground jobs acquire locks quickly.
func (s *Service) CancelMonitor() {
	s.mu.Lock()
	cancel := s.monitorCancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// MonitorNetworkTick performs one background monitor iteration verifying physical uplink,
// gate grant renewal, guest/browser settings consistency, exit policy, and subscription refreshes.
func (s *Service) MonitorNetworkTick() {
	s.runMonitorTick(true)
}

func (s *Service) runMonitorTick(full bool) {
	if s.deps.Runtime == nil {
		return
	}
	if !s.monitorInFlight.CompareAndSwap(false, true) {
		return
	}
	defer s.monitorInFlight.Store(false)

	if full {
		if !s.deps.Runtime.OpTryLock() {
			s.mu.Lock()
			s.consecutiveLockSkips++
			s.mu.Unlock()
			return
		}
		defer s.deps.Runtime.OpUnlock()
	}

	s.mu.Lock()
	skips := s.consecutiveLockSkips
	if full {
		s.consecutiveLockSkips = 0
	}
	paused := s.networkPaused
	lastVerified := s.verifiedAt
	s.mu.Unlock()

	if s.closing() || paused || (full && s.deps.Jobs != nil && s.deps.Jobs.Busy()) {
		return
	}
	if full && s.deps.Proxy != nil {
		s.deps.Proxy.MonitorProxyInterface()
	}
	if !s.vmRunning() {
		return
	}

	tickCtx, cancel := context.WithCancel(s.lifetimeContext())
	s.mu.Lock()
	s.monitorCancel = cancel
	s.mu.Unlock()
	defer func() {
		cancel()
		s.mu.Lock()
		s.monitorCancel = nil
		s.mu.Unlock()
	}()

	monitorName := "safety"
	if full {
		monitorName = "full"
	}
	timing := s.newMonitorTiming(monitorName)
	if !lastVerified.IsZero() {
		timing.setVerifiedAge(time.Since(lastVerified))
	}

	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		timing.record("config_error", skips, err)
		return
	}
	if full && s.deps.Proxy != nil {
		if healthErr := s.deps.Proxy.CheckProxyHealth(tickCtx); healthErr != nil {
			s.SetMonitorError(healthErr.Error())
		}
		timing.stage("proxy_health")
	}

	client, err := s.GateClient()
	if err != nil {
		timing.record("gate_error", skips, err)
		return
	}
	gate, err := client.Status(tickCtx)
	if err != nil {
		timing.record("gate_status_error", skips, err)
		return
	}
	timing.setGateMode(gate.Mode)
	s.PublishGate(gate)

	if gate.Mode == cage.GateOpen && gate.Report != nil {
		renewed, renewErr := client.Renew(tickCtx, gate.Report.ID)
		timing.stage("gate_renew")
		if renewErr != nil {
			s.SetMonitorError(renewErr.Error())
			s.scheduleNetworkRecovery(gate)
			timing.record("renew_error", skips, renewErr)
			return
		}
		timing.setGateMode(renewed.Mode)
		s.PublishGate(renewed)

		now := time.Now()
		cfgFP := cfg.Fingerprint()
		s.mu.Lock()
		probeDue, needEdgeTrace := s.shouldProbeExitIPLocked(now, cfgFP)
		lastTraceIP := s.lastTraceVerifiedIP
		prevIP := s.exitIP
		prevCountry := ""
		if s.location != nil {
			prevCountry = strings.ToUpper(strings.TrimSpace(s.location.CountryCode))
		}
		s.mu.Unlock()

		if probeDue {
			var hostIP string
			var hostErr error
			usedEdgeTrace := needEdgeTrace
			if needEdgeTrace {
				hostIP, hostErr = probeHostExitIP(tickCtx, cfg)
			} else {
				hostIP, hostErr = probeHostExitIPFast(tickCtx, cfg)
				if hostErr == nil && hostIP != "" && hostIP != lastTraceIP {
					// Exit IP changed during runtime: immediately upgrade to full edge/split-routing verification.
					usedEdgeTrace = true
					hostIP, hostErr = probeHostExitIP(tickCtx, cfg)
				}
			}
			timing.stage("exit_ip")

			if hostErr == nil {
				probeDoneAt := time.Now()
				drifted := prevIP != "" && hostIP != "" && hostIP != prevIP
				s.mu.Lock()
				s.exitIP = hostIP
				s.lastExitProbeAt = probeDoneAt
				s.nextExitProbeDelay = nextJitteredInterval(exitProbeMinInterval, exitProbeJitterWindow)
				s.consecutiveExitProbeFailures = 0
				if usedEdgeTrace {
					s.lastTraceVerifiedAt = probeDoneAt
					s.nextTraceVerifyDelay = nextJitteredInterval(edgeTraceMinInterval, edgeTraceJitterWindow)
					s.lastTraceVerifiedIP = hostIP
					s.lastTraceConfig = cfgFP
				}
				s.mu.Unlock()

				state, reason := s.checkExitPolicy(tickCtx, cfg, hostIP)
				if state != cage.CheckPassed {
					s.mu.Lock()
					if state == cage.CheckFailed {
						s.hardRevoked = true
						s.hardRevokeReason = reason
						s.clearNetworkRecoveryLocked()
					}
					s.mu.Unlock()
					_ = s.RevokeNetworkNow(reason, false)
					s.SetMonitorError(reason)
					if state == cage.CheckUnknown {
						s.scheduleNetworkRecovery(renewed)
					}
					timing.record("exit_revoked", skips, errors.New(reason))
					return
				}

				if drifted {
					// Drain active sockets & DoH pools immediately so long-lived H2/WS
					// sessions reconnect over the new IP rather than staying pinned.
					_, _ = client.Drain(tickCtx, "检测到出口 IP 漂移，已清理旧连接与 DNS 缓存")
					if s.deps.Guest != nil {
						flushCtx, flushCancel := context.WithTimeout(tickCtx, 3*time.Second)
						_, _ = s.deps.Guest.GuestQuick(flushCtx, "sudo -n resolvectl flush-caches 2>/dev/null || true")
						flushCancel()
					}
					locSnap := s.LocationSnapshot()
					newCountry := ""
					newASN := ""
					newTZ := ""
					newHosting := false
					if locSnap != nil {
						newCountry = strings.ToUpper(strings.TrimSpace(locSnap.CountryCode))
						newASN = strings.TrimSpace(locSnap.ASN)
						newTZ = strings.TrimSpace(locSnap.Timezone)
						_, asnHost := exitpolicy.ClassifyHostingASN(newASN)
						_, orgHost := exitpolicy.ClassifyHostingOrg(newASN)
						newHosting = locSnap.IsDatacenter || asnHost || orgHost
					}
					if ledger, ok := s.deps.Accounts.(core.DedicatedExitLedger); ok {
						bannedHit, crossHit, ledgerDetail := ledger.RecordAccountLiveExit("default", hostIP, newCountry, newASN, newHosting)
						if bannedHit {
							s.mu.Lock()
							s.hardRevoked = true
							s.hardRevokeReason = ledgerDetail
							s.clearNetworkRecoveryLocked()
							s.mu.Unlock()
							_ = s.RevokeNetworkNow(ledgerDetail, false)
							s.SetMonitorError(ledgerDetail)
							timing.record("exit_banned_revoked", skips, errors.New(ledgerDetail))
							return
						}
						if crossHit {
							s.mu.Lock()
							s.lastCountryFlipped = true
							s.lastCountryFlipDetail = ledgerDetail
							s.mu.Unlock()
						}
					}
					autoTZ := s.deps.Prefs != nil && s.deps.Prefs.GetPreferences().AutoTimezone
					driftDetail := fmt.Sprintf("出口 IP 由 %s 漂移至 %s，已自动刷新连接与 DNS 缓存", prevIP, hostIP)
					if autoTZ && newTZ != "" && cfg.Timezone != "" && newTZ != cfg.Timezone {
						driftDetail += fmt.Sprintf("；新出口时区（%s）与当前环境时区（%s）不一致", newTZ, cfg.Timezone)
					}
					s.mu.Lock()
					s.lastGlobalIPDrifted = true
					s.lastGlobalDriftDetail = driftDetail
					if prevCountry != "" && newCountry != "" && prevCountry != newCountry {
						s.lastCountryFlipped = true
						s.lastCountryFlipDetail = fmt.Sprintf("出口国家由 %s 变更为 %s（%s → %s）", prevCountry, newCountry, prevIP, hostIP)
					}
					s.mu.Unlock()
					s.publishSafety()
				}
			} else {
				if cage.IsHardExitProbeFailure(hostErr) {
					reason := hostErr.Error()
					s.mu.Lock()
					s.hardRevoked = true
					s.hardRevokeReason = reason
					s.clearNetworkRecoveryLocked()
					s.mu.Unlock()
					_ = s.RevokeNetworkNow(reason, false)
					s.SetMonitorError(reason)
					timing.record("exit_hard_revoked", skips, hostErr)
					return
				}
				s.mu.Lock()
				s.consecutiveExitProbeFailures++
				failures := s.consecutiveExitProbeFailures
				s.mu.Unlock()
				if failures >= maxConsecutiveExitProbeErrors {
					s.logger.Warn("consecutive background exit probes failed", slog.String("source", "network-monitor"), slog.Int("failures", failures), slog.Any("err", hostErr))
					reason := fmt.Sprintf("后台连续 %d 次未能验证代理出口；为防静默断连或异常出口，外网已关闭", failures)
					_ = s.RevokeNetworkNow(reason, false)
					s.SetMonitorError(reason)
					s.scheduleNetworkRecovery(renewed)
					timing.record("exit_probe_revoked", skips, hostErr)
					return
				}
			}
		}
		s.monitorDedicatedAccountExits(tickCtx, cfg)
		s.monitorGuestClockDrift(tickCtx, cfg)
	} else if full {
		if gate.Mode == cage.GateClosed && strings.Contains(gate.Reason, "休眠") {
			s.ClearHardRevoke()
		}
		if gate.Mode == cage.GateClosed && !s.HardRevoked() && s.profile() != "" && cfg.RequireManagedProxy(s.profile()) == nil && s.CurrentNetworkError() != "" {
			s.ensureNetworkRecoveryScheduled(gate)
		}
		s.RecoverNetwork()
		timing.stage("recovery")
	}

	if full && s.deps.Proxy != nil {
		s.deps.Proxy.RefreshProxySubscriptions(tickCtx)
		timing.stage("subscriptions")
	}
	timing.record("ok", skips, nil)
}

// CheckNetworkIfWanted runs a safety check when the VM is running and not manually paused.
func (s *Service) CheckNetworkIfWanted() error {
	if s.NetworkPaused() {
		return nil
	}
	return s.RunSafetyCheck()
}

func formatSafetyCheckReason(c cage.SafetyCheck) string {
	evidence := strings.TrimRight(strings.TrimSpace(c.Evidence), "。；;")
	remedy := strings.TrimRight(strings.TrimSpace(c.Remedy), "。；;")
	if remedy == "" {
		return c.Title + "：" + evidence
	}
	return c.Title + "：" + evidence + "。修复建议：" + remedy
}

func firstFailedCheckReason(report cage.SafetyReport) string {
	for _, c := range report.Checks {
		if c.Critical && c.State == cage.CheckFailed && c.Evidence != "" {
			return formatSafetyCheckReason(c)
		}
	}
	for _, c := range report.Checks {
		if c.Critical && c.State == cage.CheckUnknown && c.Evidence != "" {
			return formatSafetyCheckReason(c)
		}
	}
	for _, c := range report.Checks {
		if c.State == cage.CheckFailed && c.Evidence != "" {
			return formatSafetyCheckReason(c)
		}
	}
	for _, c := range report.Checks {
		if c.State == cage.CheckUnknown && c.Evidence != "" {
			return formatSafetyCheckReason(c)
		}
	}
	return "网络与隔离安全检查未通过，外网保持关闭"
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
