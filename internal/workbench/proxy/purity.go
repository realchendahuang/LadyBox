package proxy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// PurityRequest asks the proxy service to probe Claude-friendliness and exit purity.
type PurityRequest struct {
	NodeID string `json:"node_id,omitempty"`
}

// PurityReport describes a node's Claude reachability, exit consistency, and IP class.
type PurityReport struct {
	NodeID             string    `json:"node_id"`
	NodeName           string    `json:"node_name"`
	ActiveNode         bool      `json:"active_node"`
	ExitIP             string    `json:"exit_ip,omitempty"`
	CloudflareIP       string    `json:"cloudflare_ip,omitempty"`
	ConsistentExit     *bool     `json:"consistent_exit,omitempty"`
	CountryCode        string    `json:"country_code,omitempty"`
	Country            string    `json:"country,omitempty"`
	RIRCountry         string    `json:"rir_country,omitempty"`
	NativeIP           *bool     `json:"native_ip,omitempty"`
	RiskScore          *int      `json:"risk_score,omitempty"`
	IsProxy            bool      `json:"is_proxy,omitempty"`
	IsVPN              bool      `json:"is_vpn,omitempty"`
	IntelSource        string    `json:"intel_source,omitempty"`
	ASN                string    `json:"asn,omitempty"`
	ExitClass          string    `json:"exit_class"` // "residential" | "clean" | "hosting" | "high_risk" | "unknown"
	HostingProvider    string    `json:"hosting_provider,omitempty"`
	IsTor              bool      `json:"is_tor,omitempty"`
	SupportedRegion    *bool     `json:"supported_region,omitempty"`
	GeneralLatencyMs   int       `json:"general_latency_ms"`
	ClaudeLatencyMs    int       `json:"claude_latency_ms"`
	AnthropicLatencyMs int       `json:"anthropic_latency_ms"`
	PurityScore        int       `json:"purity_score"` // 0-100
	Verdict            string    `json:"verdict"`      // "recommended" | "acceptable" | "caution" | "blocked"
	Summary            string    `json:"summary"`
	CheckedAt          time.Time `json:"checked_at"`
}

var residentialKeywords = []string{
	"comcast", "xfinity", "at&t", "verizon", "charter", "spectrum", "cox", "t-mobile", "frontier",
	"ntt", "kddi", "softbank", "sony network", "ocn", "nifty", "biglobe", "rakuten",
	"singtel", "starhub", "m1 limited", "myrepublic", "viewqwest",
	"chunghwa", "hinet", "taiwan mobile", "far eastone", "kbro",
	"bt ", "british telecom", "virgin media", "sky uk", "vodafone", "talktalk",
	"deutsche telekom", "orange", "free sas", "sfr", "bouygues", "swisscom", "kpn",
	"rogers", "bell canada", "telus", "shaw", "telstra", "optus", "tpg", "spark nz",
	"sk broadband", "kt corp", "lg uplus", "residential", "broadband", "telecom", "fiber", "cable",
}

func classifyPurityExitClass(asn string) (class string, provider string) {
	trimmed := strings.TrimSpace(asn)
	if trimmed == "" {
		return "unknown", ""
	}
	if p, ok := exitpolicy.ClassifyHostingASN(trimmed); ok {
		return "hosting", p
	}
	if p, ok := exitpolicy.ClassifyHostingOrg(trimmed); ok {
		return "hosting", p
	}
	lower := strings.ToLower(trimmed)
	for _, kw := range residentialKeywords {
		if strings.Contains(lower, kw) {
			return "residential", ""
		}
	}
	return "clean", ""
}

func probeNodeURLDelay(ctx context.Context, profile, nodeID, targetURL string) int {
	var resp DelayResponse
	probeCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	path := "/proxies/" + url.PathEscape(nodeID) + "/delay?timeout=5000&url=" + url.QueryEscape(targetURL)
	if err := managedproxy.API(probeCtx, profile, "GET", path, nil, &resp); err != nil {
		return 0
	}
	return resp.Delay
}

func probeCloudflareTrace(ctx context.Context, cfg cage.Config) (ip, loc string, isTor bool) {
	e, err := cage.NewEgress(cfg)
	if err != nil {
		return "", "", false
	}
	tr := &http.Transport{Proxy: nil, DialContext: e.DialContext, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport: tr,
		Timeout:   6 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("redirect refused")
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.cloudflare.com/cdn-cgi/trace", nil)
	if err != nil {
		return "", "", false
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", "", false
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	for _, line := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "ip":
			ip = strings.TrimSpace(v)
		case "loc":
			loc = strings.ToUpper(strings.TrimSpace(v))
		}
	}
	return ip, loc, loc == "T1"
}

var (
	probeNodeDelayFunc     = probeNodeURLDelay
	probeExitIPFunc        = cage.ProbeExitIPWithoutTrace
	probeCFTraceFunc       = probeCloudflareTrace
	probeLocationForIPFunc = ProbeLocationForIP
)

func (s *Service) proxyPurity(c *gin.Context) {
	var in PurityRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	nodeID := strings.TrimSpace(in.NodeID)
	if nodeID == "" {
		nodeID = p.Selected
	}
	node, ok := p.Find(nodeID)
	if !ok {
		core.RequestError(c, s.logger, errors.New("节点不存在或尚未选择有效出口"))
		return
	}

	ctx := c.Request.Context()
	cfg, cfgErr := core.LoadConfig(s.configPath())
	activeNode := false
	if cfgErr == nil {
		if appliedStore, appliedErr := managedproxy.Applied(profile, cfg.ProxyURL, cfg.ProxyRevision); appliedErr == nil && node.ID == p.Selected && node.ID == appliedStore.Selected {
			activeNode = true
		}
	}
	report := PurityReport{
		NodeID:     node.ID,
		NodeName:   node.Name,
		ActiveNode: activeNode,
		ExitClass:  "unknown",
		CheckedAt:  time.Now(),
	}

	// Run all three per-node latency probes concurrently under ctx, and for the
	// verified applied active node run exit-IP/GeoIP and Cloudflare trace in
	// parallel so total wall-clock latency stays bounded and cancels promptly.
	var (
		wg           sync.WaitGroup
		generalMs    int
		claudeMs     int
		anthropicMs  int
		exitIP       string
		ipErr        error
		loc          core.Location
		locErr       error
		cfIP         string
		cfLoc        string
		isTor        bool
		probedActive bool
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		generalMs = probeNodeDelayFunc(ctx, profile, node.ID, "https://www.gstatic.com/generate_204")
	}()
	go func() {
		defer wg.Done()
		claudeMs = probeNodeDelayFunc(ctx, profile, node.ID, "https://claude.ai/cdn-cgi/trace")
	}()
	go func() {
		defer wg.Done()
		anthropicMs = probeNodeDelayFunc(ctx, profile, node.ID, "https://api.anthropic.com/")
	}()

	if report.ActiveNode && cfgErr == nil && cfg.ProxyURL != "" {
		probedActive = true
		wg.Add(2)
		go func() {
			defer wg.Done()
			exitIP, ipErr = probeExitIPFunc(ctx, cfg)
			if ipErr == nil && exitIP != "" && ctx.Err() == nil {
				loc, locErr = probeLocationForIPFunc(ctx, cfg, exitIP)
			} else {
				locErr = errors.New("no exit ip")
			}
		}()
		go func() {
			defer wg.Done()
			cfIP, cfLoc, isTor = probeCFTraceFunc(ctx, cfg)
		}()
	}

	wg.Wait()
	if ctx.Err() != nil {
		core.AbortErrorCode(c, http.StatusRequestTimeout, "canceled", "体检已取消")
		return
	}

	report.GeneralLatencyMs = generalMs
	report.ClaudeLatencyMs = claudeMs
	report.AnthropicLatencyMs = anthropicMs

	score := 0
	if report.GeneralLatencyMs > 0 {
		score += 15
	}
	if report.ClaudeLatencyMs > 0 {
		score += 20
		if report.ClaudeLatencyMs <= 350 {
			score += 5
		}
	}
	if report.AnthropicLatencyMs > 0 {
		score += 15
		if report.AnthropicLatencyMs <= 350 {
			score += 5
		}
	}

	// For the active exit node, perform full exit IP consistency, Cloudflare trace, Tor, and ASN classification.
	// Use ProbeExitIPWithoutTrace first so split-routing or Tor exits are still reported explicitly instead of short-circuiting.
	// Always retain Cloudflare Trace's IsTor and cfLoc even if the regular IP probe timed out or failed.
	if probedActive {
		if cfIP != "" {
			report.CloudflareIP = cfIP
		}
		report.IsTor = isTor
		if ipErr == nil && exitIP != "" {
			report.ExitIP = exitIP
			if cfIP != "" {
				consistent := cfIP == exitIP
				report.ConsistentExit = &consistent
				if consistent {
					score += 10
				}
			}
			if locErr == nil {
				report.CountryCode = strings.ToUpper(strings.TrimSpace(loc.CountryCode))
				report.Country = loc.Country
				report.RIRCountry = loc.RIRCountry
				report.NativeIP = loc.NativeIP
				report.RiskScore = loc.RiskScore
				report.IsProxy = loc.IsProxy
				report.IsVPN = loc.IsVPN
				report.IntelSource = loc.IntelSource
				report.ASN = loc.ASN
				intel := exitpolicy.IPIntel{
					IP:           report.ExitIP,
					CountryCode:  report.CountryCode,
					RIRCountry:   loc.RIRCountry,
					NativeIP:     loc.NativeIP,
					ASN:          loc.ASN,
					IsDatacenter: loc.IsDatacenter,
					IsProxy:      loc.IsProxy,
					IsVPN:        loc.IsVPN,
					IsTor:        report.IsTor,
					IsMobile:     loc.IsMobile,
					RiskScore:    loc.RiskScore,
					Source:       loc.IntelSource,
				}
				report.ExitClass, report.HostingProvider = exitpolicy.ClassifyExitClass(intel, loc.ASN)
			}
		}
		if report.CountryCode == "" && cfLoc != "" && cfLoc != "T1" {
			report.CountryCode = cfLoc
		}
	}

	// Evaluate region support and IP purity contribution.
	if report.IsTor {
		supported := false
		report.SupportedRegion = &supported
		score = min(score, 20)
	} else if report.CountryCode != "" {
		_, unsupported := exitpolicy.UnsupportedCountryReason(report.CountryCode)
		supported := !unsupported
		report.SupportedRegion = &supported
		if supported {
			score += 10
		} else {
			score = min(score, 20)
		}
	}
	switch report.ExitClass {
	case "residential":
		if report.NativeIP != nil && !*report.NativeIP {
			score += 16
		} else {
			score += 20
		}
	case "clean":
		if report.NativeIP != nil && !*report.NativeIP {
			score += 10
		} else {
			score += 14
		}
	case "hosting":
		score += 6
	case "high_risk":
		score = min(score, 25)
	}
	if score > 100 {
		score = 100
	}
	report.PurityScore = score

	switch {
	case report.IsTor || (report.SupportedRegion != nil && !*report.SupportedRegion):
		report.Verdict = "blocked"
		if report.IsTor {
			report.Summary = "检测到 Tor 出口（T1），Claude 高概率直接拦截"
		} else {
			report.Summary = "出口地区（" + report.CountryCode + "）不在 Anthropic 支持范围内"
		}
	case report.ExitClass == "high_risk":
		report.Verdict = "blocked"
		report.Summary = "检测到高风险/共享代理特征，极易触发 Claude 跳盾或封号，强烈建议更换节点"
	case report.ClaudeLatencyMs == 0 && report.AnthropicLatencyMs == 0:
		report.Verdict = "blocked"
		report.Summary = "节点无法连通 claude.ai 或 api.anthropic.com，请更换节点或先应用节点列表"
	case report.ConsistentExit != nil && !*report.ConsistentExit:
		report.Verdict = "caution"
		report.Summary = "检测到出口分流（常规 IP 与 Cloudflare 边缘 IP 不一致），可能触发风控校验"
	case report.ExitClass == "residential" && score >= 85:
		report.Verdict = "recommended"
		if report.NativeIP != nil && !*report.NativeIP {
			report.Summary = "广播住宅出口（RIR=" + report.RIRCountry + "→" + report.CountryCode + "），Claude 与 API 连通良好"
		} else {
			report.Summary = "原生住宅/ISP 级纯净出口，Claude 与 API 连通良好，强烈推荐"
		}
	case report.ExitClass == "clean" && score >= 75:
		report.Verdict = "recommended"
		if report.NativeIP != nil && !*report.NativeIP {
			report.Summary = "广播非机房出口（RIR=" + report.RIRCountry + "→" + report.CountryCode + "），日常可用"
		} else {
			report.Summary = "原生非机房纯净出口，Claude 友好度优秀"
		}
	case report.ExitClass == "hosting":
		report.Verdict = "acceptable"
		report.Summary = "机房/云主机出口（" + report.HostingProvider + "），日常可用；追求高分可升级原生/住宅出口"
	case report.ActiveNode:
		report.Verdict = "acceptable"
		report.Summary = "节点已连通 Claude 边缘，基础可用"
	default:
		if report.ClaudeLatencyMs > 0 && report.AnthropicLatencyMs > 0 {
			report.Verdict = "acceptable"
			report.Summary = "Claude 与 API 均可达（切换为当前出口后可进一步检验三路一致与住宅/机房属性）"
		} else {
			report.Verdict = "caution"
			report.Summary = "部分 Claude 域名不可达，建议复测或更换节点"
		}
	}

	c.JSON(http.StatusOK, report)
}
