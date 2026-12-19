package exitpolicy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// IPIntel holds multi-source exit IP intelligence combining:
// 1. ipquery.io risk/type profile (datacenter, proxy, vpn, tor, mobile, risk_score)
// 2. IANA/RIR RDAP official registration country vs GeoIP country (true native vs broadcast IP)
// 3. Local ASN/Org classifier fallback when external endpoints are unreachable.
type IPIntel struct {
	IP           string    `json:"ip"`
	CountryCode  string    `json:"country_code,omitempty"`
	RIRCountry   string    `json:"rir_country,omitempty"`
	NativeIP     *bool     `json:"native_ip,omitempty"`
	ASN          string    `json:"asn,omitempty"`
	Org          string    `json:"org,omitempty"`
	IsDatacenter bool      `json:"is_datacenter,omitempty"`
	IsProxy      bool      `json:"is_proxy,omitempty"`
	IsVPN        bool      `json:"is_vpn,omitempty"`
	IsTor        bool      `json:"is_tor,omitempty"`
	IsMobile     bool      `json:"is_mobile,omitempty"`
	RiskScore    *int      `json:"risk_score,omitempty"`
	Source       string    `json:"source,omitempty"`
	CheckedAt    time.Time `json:"checked_at,omitempty"`
}

const (
	ipIntelCacheTTL   = 6 * time.Hour
	ipIntelCacheLimit = 256
	ipIntelTimeout    = 3500 * time.Millisecond
)

var (
	ipIntelCacheMu sync.RWMutex
	ipIntelCache   = map[string]IPIntel{}

	ipQueryBaseURL        = "https://api.ipquery.io/"
	rdapBaseURL           = "https://rdap.org/ip/"
	allowLocalRDAPForTest = false
)

var residentialISPKeywords = []string{
	"comcast", "xfinity", "at&t", "verizon", "charter", "spectrum", "cox", "t-mobile", "frontier",
	"ntt", "kddi", "softbank", "sony network", "ocn", "nifty", "biglobe", "rakuten",
	"singtel", "starhub", "m1 limited", "myrepublic", "viewqwest",
	"chunghwa", "hinet", "taiwan mobile", "far eastone", "kbro",
	"bt ", "british telecom", "virgin media", "sky uk", "vodafone", "talktalk",
	"deutsche telekom", "orange", "free sas", "sfr", "bouygues", "swisscom", "kpn",
	"rogers", "bell canada", "telus", "shaw", "telstra", "optus", "tpg", "spark nz",
	"sk broadband", "kt corp", "lg uplus", "residential", "broadband", "telecom", "fiber", "cable",
}

// ClearIPIntelCache resets the in-memory IP intelligence cache (for tests).
func ClearIPIntelCache() {
	ipIntelCacheMu.Lock()
	defer ipIntelCacheMu.Unlock()
	ipIntelCache = map[string]IPIntel{}
}

// LookupIPIntelCached returns cached IP intelligence (6h TTL per IP) or queries
// ipquery.io and RDAP concurrently using the supplied proxy-bound HTTP client.
func LookupIPIntelCached(ctx context.Context, client *http.Client, ip string, geoCountry string, fallbackASN string) IPIntel {
	targetIP := strings.TrimSpace(ip)
	if parsed := net.ParseIP(targetIP); parsed == nil {
		return IPIntel{IP: targetIP, Source: "local_fallback", CheckedAt: time.Now()}
	}
	geo := strings.ToUpper(strings.TrimSpace(geoCountry))

	ipIntelCacheMu.RLock()
	cached, ok := ipIntelCache[targetIP]
	ipIntelCacheMu.RUnlock()
	if ok && time.Since(cached.CheckedAt) < ipIntelCacheTTL && cached.Source != "local_fallback" {
		if geo != "" && cached.CountryCode == "" {
			cached.CountryCode = geo
			cached.NativeIP = computeNativeIP(cached.RIRCountry, geo)
		}
		return cached
	}

	intel := LookupIPIntel(ctx, client, targetIP, geo, fallbackASN)
	if intel.Source != "local_fallback" {
		ipIntelCacheMu.Lock()
		if len(ipIntelCache) >= ipIntelCacheLimit {
			now := time.Now()
			for k, v := range ipIntelCache {
				if now.Sub(v.CheckedAt) >= ipIntelCacheTTL {
					delete(ipIntelCache, k)
				}
			}
			if len(ipIntelCache) >= ipIntelCacheLimit {
				ipIntelCache = map[string]IPIntel{}
			}
		}
		ipIntelCache[targetIP] = intel
		ipIntelCacheMu.Unlock()
	}
	return intel
}

// LookupIPIntel performs a live concurrent lookup against ipquery.io (risk/type)
// and rdap.org (official RIR registration country) through client, falling back
// cleanly to local ASN heuristics if external sources time out or fail.
func LookupIPIntel(ctx context.Context, client *http.Client, ip string, geoCountry string, fallbackASN string) IPIntel {
	now := time.Now()
	targetIP := strings.TrimSpace(ip)
	geo := strings.ToUpper(strings.TrimSpace(geoCountry))
	result := IPIntel{
		IP:          targetIP,
		CountryCode: geo,
		ASN:         strings.TrimSpace(fallbackASN),
		CheckedAt:   now,
	}

	if client == nil || net.ParseIP(targetIP) == nil {
		applyLocalFallback(&result, fallbackASN)
		return result
	}

	queryCtx, cancel := context.WithTimeout(ctx, ipIntelTimeout)
	defer cancel()

	type ipQueryRes struct {
		ok           bool
		country      string
		asn          string
		org          string
		isDatacenter bool
		isProxy      bool
		isVPN        bool
		isTor        bool
		isMobile     bool
		riskScore    int
	}
	type rdapRes struct {
		ok      bool
		country string
	}

	iqCh := make(chan ipQueryRes, 1)
	rdapCh := make(chan rdapRes, 1)

	go func() {
		iq, err := fetchIPQuery(queryCtx, client, targetIP)
		if err != nil {
			iqCh <- ipQueryRes{}
			return
		}
		iqCh <- ipQueryRes{
			ok:           true,
			country:      iq.country,
			asn:          iq.asn,
			org:          iq.org,
			isDatacenter: iq.isDatacenter,
			isProxy:      iq.isProxy,
			isVPN:        iq.isVPN,
			isTor:        iq.isTor,
			isMobile:     iq.isMobile,
			riskScore:    iq.riskScore,
		}
	}()

	go func() {
		country, err := fetchRDAPCountry(queryCtx, client, targetIP)
		if err != nil || country == "" {
			rdapCh <- rdapRes{}
			return
		}
		rdapCh <- rdapRes{ok: true, country: country}
	}()

	iq := <-iqCh
	rd := <-rdapCh

	if iq.ok {
		if result.CountryCode == "" && iq.country != "" {
			result.CountryCode = iq.country
		}
		if iq.asn != "" {
			if iq.org != "" && !strings.Contains(strings.ToLower(iq.asn), strings.ToLower(iq.org)) {
				result.ASN = strings.TrimSpace(iq.asn + " " + iq.org)
			} else {
				result.ASN = iq.asn
			}
		}
		if iq.org != "" {
			result.Org = iq.org
		}
		result.IsDatacenter = iq.isDatacenter
		result.IsProxy = iq.isProxy
		result.IsVPN = iq.isVPN
		result.IsTor = iq.isTor
		result.IsMobile = iq.isMobile
		score := iq.riskScore
		result.RiskScore = &score
	}

	if rd.ok {
		result.RIRCountry = rd.country
		result.NativeIP = computeNativeIP(rd.country, result.CountryCode)
	}

	switch {
	case iq.ok && rd.ok:
		result.Source = "ipquery+rdap"
	case iq.ok:
		result.Source = "ipquery"
	case rd.ok:
		result.Source = "rdap"
		applyLocalDatacenterFlag(&result, fallbackASN)
	default:
		applyLocalFallback(&result, fallbackASN)
	}

	return result
}

func computeNativeIP(rirCountry, geoCountry string) *bool {
	rir := strings.ToUpper(strings.TrimSpace(rirCountry))
	geo := strings.ToUpper(strings.TrimSpace(geoCountry))
	if len(rir) != 2 || len(geo) != 2 {
		return nil
	}
	// RIPE uses "EU" for pan-European allocations; treat only concrete ISO countries as broadcast mismatch.
	if rir == "EU" || rir == "ZZ" || rir == "AP" {
		return nil
	}
	native := rir == geo
	return &native
}

func applyLocalDatacenterFlag(intel *IPIntel, fallbackASN string) {
	asnText := strings.TrimSpace(intel.ASN)
	if asnText == "" {
		asnText = strings.TrimSpace(fallbackASN)
	}
	if _, hosting := ClassifyHostingASN(asnText); hosting {
		intel.IsDatacenter = true
		return
	}
	if _, hosting := ClassifyHostingOrg(asnText); hosting {
		intel.IsDatacenter = true
	}
}

func applyLocalFallback(intel *IPIntel, fallbackASN string) {
	intel.Source = "local_fallback"
	applyLocalDatacenterFlag(intel, fallbackASN)
}

// ClassifyExitClass maps multi-source IPIntel + fallback ASN text into a unified
// exit class: "high_risk" | "hosting" | "residential" | "clean" | "unknown".
func ClassifyExitClass(intel IPIntel, fallbackASN string) (class string, hostingProvider string) {
	asnText := strings.TrimSpace(intel.ASN)
	if asnText == "" {
		asnText = strings.TrimSpace(fallbackASN)
	}
	if intel.Org != "" && !strings.Contains(strings.ToLower(asnText), strings.ToLower(intel.Org)) {
		asnText = strings.TrimSpace(asnText + " " + intel.Org)
	}

	// 1. Hard high-risk signals (Tor / known proxy pool / high abuse risk score)
	if intel.IsTor || intel.IsProxy || (intel.RiskScore != nil && *intel.RiskScore >= 65) {
		return "high_risk", ""
	}

	// 2. Datacenter / Hosting classification (external signal OR local ASN/org list)
	if provider, hosting := ClassifyHostingASN(asnText); hosting {
		return "hosting", provider
	}
	if provider, hosting := ClassifyHostingOrg(asnText); hosting {
		return "hosting", provider
	}
	if intel.IsDatacenter {
		if intel.Org != "" {
			return "hosting", intel.Org
		}
		return "hosting", "Datacenter"
	}

	// 3. Residential / Clean distinction
	if asnText == "" && intel.Source == "" {
		return "unknown", ""
	}
	if intel.IsMobile {
		return "residential", ""
	}
	lower := strings.ToLower(asnText)
	for _, kw := range residentialISPKeywords {
		if strings.Contains(lower, kw) {
			return "residential", ""
		}
	}
	// Verified external profile: non-datacenter, non-proxy, non-vpn, low risk, native
	// (or unknown RIR), AND backed by a known non-empty ASN/Org (never promote empty/unknown ASN).
	if strings.Contains(intel.Source, "ipquery") && !intel.IsVPN {
		if asnText != "" && intel.RiskScore != nil && *intel.RiskScore < 25 && (intel.NativeIP == nil || *intel.NativeIP) {
			return "residential", ""
		}
		if asnText != "" {
			return "clean", ""
		}
		return "unknown", ""
	}
	if asnText != "" {
		return "clean", ""
	}
	return "unknown", ""
}

// EvaluateReputation applies LadyBox's unified exit reputation policy shared by
// preflight checks and continuous background monitoring:
//   - Tor exits (intel.IsTor) are unconditionally rejected regardless of blockHosting.
//   - When blockHosting is true, high_risk (IsProxy or RiskScore >= 65), hosting
//     (IsDatacenter or hosting ASN/Org), and public VPN exits (IsVPN) are uniformly rejected.
func EvaluateReputation(intel IPIntel, fallbackASN string, blockHosting bool) (State, string) {
	if intel.IsTor {
		return Failed, "当前出口为 Tor 匿名节点，高风控风险，已拒绝放行"
	}
	class, hostingProvider := ClassifyExitClass(intel, fallbackASN)
	if blockHosting {
		if intel.IsProxy {
			return Failed, "当前出口被识别为代理池高风险 IP，已按防封策略阻断"
		}
		if intel.RiskScore != nil && *intel.RiskScore >= 65 {
			return Failed, fmt.Sprintf("当前出口风险评分过高（%d/100），已按防封策略阻断", *intel.RiskScore)
		}
		if class == "high_risk" {
			return Failed, "当前出口属于高风险 IP，已按防封策略阻断"
		}
		if class == "hosting" || intel.IsDatacenter {
			if hostingProvider != "" {
				return Failed, fmt.Sprintf("当前出口属于机房/数据中心网络（%s），已按住宅出口策略阻断", hostingProvider)
			}
			return Failed, "当前出口属于机房/数据中心网络，已按住宅出口策略阻断"
		}
		if intel.IsVPN {
			return Failed, "当前出口被识别为公共 VPN 出口，已按住宅出口策略阻断"
		}
	}
	switch class {
	case "residential":
		return Passed, "当前出口为住宅/宽带网络，信誉检查通过"
	case "clean":
		return Passed, "当前出口未检出机房或高风险标记"
	case "hosting":
		if hostingProvider != "" {
			return Passed, fmt.Sprintf("当前出口为机房网络（%s），已按当前策略允许", hostingProvider)
		}
		return Passed, "当前出口为机房网络，已按当前策略允许"
	case "high_risk":
		return Passed, "当前出口存在风险标记，已按当前策略允许"
	default:
		return Passed, "当前出口信誉状态未知，未发现阻断项"
	}
}

type ipQueryParsed struct {
	country      string
	asn          string
	org          string
	isDatacenter bool
	isProxy      bool
	isVPN        bool
	isTor        bool
	isMobile     bool
	riskScore    int
}

func fetchIPQuery(ctx context.Context, client *http.Client, targetIP string) (ipQueryParsed, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ipQueryBaseURL+url.PathEscape(targetIP), nil)
	if err != nil {
		return ipQueryParsed{}, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return ipQueryParsed{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ipQueryParsed{}, errors.New("ipquery non-200 status")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024))
	if err != nil {
		return ipQueryParsed{}, err
	}
	var payload struct {
		IP  string `json:"ip"`
		ISP struct {
			ASN string `json:"asn"`
			Org string `json:"org"`
			ISP string `json:"isp"`
		} `json:"isp"`
		Location struct {
			CountryCode string `json:"country_code"`
		} `json:"location"`
		Risk struct {
			IsMobile     bool `json:"is_mobile"`
			IsVPN        bool `json:"is_vpn"`
			IsTor        bool `json:"is_tor"`
			IsProxy      bool `json:"is_proxy"`
			IsDatacenter bool `json:"is_datacenter"`
			RiskScore    int  `json:"risk_score"`
		} `json:"risk"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return ipQueryParsed{}, err
	}
	if strings.TrimSpace(payload.IP) != "" && strings.TrimSpace(payload.IP) != targetIP {
		return ipQueryParsed{}, errors.New("ipquery ip mismatch")
	}
	org := strings.TrimSpace(payload.ISP.Org)
	if org == "" {
		org = strings.TrimSpace(payload.ISP.ISP)
	}
	score := payload.Risk.RiskScore
	if score < 0 {
		score = 0
	}
	if score > 100 {
		score = 100
	}
	return ipQueryParsed{
		country:      strings.ToUpper(strings.TrimSpace(payload.Location.CountryCode)),
		asn:          strings.TrimSpace(payload.ISP.ASN),
		org:          org,
		isDatacenter: payload.Risk.IsDatacenter,
		isProxy:      payload.Risk.IsProxy,
		isVPN:        payload.Risk.IsVPN,
		isTor:        payload.Risk.IsTor,
		isMobile:     payload.Risk.IsMobile,
		riskScore:    score,
	}, nil
}

func isAllowedRDAPURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if allowLocalRDAPForTest && (scheme == "http" || scheme == "https") && (host == "127.0.0.1" || host == "localhost") {
		return true
	}
	if scheme != "https" {
		return false
	}
	return isAllowedRDAPHost(host)
}

func isAllowedRDAPHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "rdap.org" {
		return true
	}
	for _, suffix := range []string{
		".arin.net", ".ripe.net", ".apnic.net", ".lacnic.net", ".afrinic.net",
		".registro.br", ".nic.ad.jp", ".cnnic.cn", ".twnic.net.tw", ".krnic.or.kr",
	} {
		if strings.HasSuffix(h, suffix) {
			return true
		}
	}
	return false
}

func fetchRDAPCountry(ctx context.Context, baseClient *http.Client, targetIP string) (string, error) {
	// RDAP bootstrap (rdap.org) returns a 302 redirect to the authoritative RIR.
	// Clone the client with the exact same proxy-bound Transport while allowing
	// up to 3 redirects strictly over HTTPS within authoritative RIR domains.
	rdapClient := &http.Client{
		Transport: baseClient.Transport,
		Timeout:   ipIntelTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("rdap redirect limit exceeded")
			}
			if !isAllowedRDAPURL(req.URL) {
				return errors.New("rdap redirect target not allowed")
			}
			return nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rdapBaseURL+url.PathEscape(targetIP), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/rdap+json, application/json")
	resp, err := rdapClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", errors.New("rdap non-200 status")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return "", err
	}
	var payload struct {
		Country string `json:"country"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	country := strings.ToUpper(strings.TrimSpace(payload.Country))
	if len(country) != 2 {
		return "", errors.New("rdap missing 2-letter country")
	}
	return country, nil
}
