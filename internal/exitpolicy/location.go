package exitpolicy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"
)

var (
	lookupProviderTimeout = 8 * time.Second
	lookupStaggerDelay    = 1 * time.Second
	lookupTotalBudget     = 12 * time.Second
)

func formatLookupFailure(failures []string) error {
	return fmt.Errorf("已测得出口 IP，但位置查询均失败（%s）；请重试或切换节点。未使用直连回退", strings.Join(failures, "；"))
}

// Lookup queries the configured providers using staggered concurrent racing so
// a stalled provider cannot block the safety gate for tens of seconds. The first
// valid response immediately cancels all remaining in-flight requests.
// The caller supplies the shared proxy-only client, including for fallback.
func Lookup(ctx context.Context, client *http.Client, address net.IP) (Location, error) {
	if err := ctx.Err(); err != nil {
		return Location{}, err
	}
	providers := []struct {
		name           string
		url            string
		requireSuccess bool
	}{
		{"ipwho.is", "https://ipwho.is/" + address.String() + "?fields=success,ip,country,country_code,region,region_code,city,timezone.id,connection.asn,connection.isp,connection.org", true},
		{"IP.SB", "https://api.ip.sb/geoip/" + address.String(), false},
		{"ipwhois.app", "https://ipwhois.app/json/" + address.String(), true},
		{"GeoJS", "https://get.geojs.io/v1/ip/geo/" + address.String() + ".json", false},
		{"ipapi.co", "https://ipapi.co/" + address.String() + "/json/", false},
	}

	lookupCtx, cancel := context.WithTimeout(ctx, lookupTotalBudget)
	var wg sync.WaitGroup
	defer func() {
		cancel()
		wg.Wait()
	}()

	type providerResult struct {
		idx int
		loc Location
		err error
	}
	results := make(chan providerResult, len(providers))
	failures := make([]string, len(providers))

	launched := 0
	completed := 0
	launchNext := func() {
		idx := launched
		launched++
		p := providers[idx]
		wg.Add(1)
		go func() {
			defer wg.Done()
			loc, err := queryLocation(lookupCtx, client, p.url, p.requireSuccess, address)
			results <- providerResult{idx: idx, loc: loc, err: err}
		}()
	}

	var staggerTimer *time.Timer
	var staggerCh <-chan time.Time
	resetStagger := func() {
		if staggerTimer != nil {
			if !staggerTimer.Stop() {
				select {
				case <-staggerTimer.C:
				default:
				}
			}
		}
		if launched < len(providers) {
			if staggerTimer == nil {
				staggerTimer = time.NewTimer(lookupStaggerDelay)
			} else {
				staggerTimer.Reset(lookupStaggerDelay)
			}
			staggerCh = staggerTimer.C
		} else {
			staggerCh = nil
		}
	}
	defer func() {
		if staggerTimer != nil {
			staggerTimer.Stop()
		}
	}()

	launchNext()
	resetStagger()

	for completed < len(providers) {
		select {
		case res := <-results:
			completed++
			if res.err == nil {
				return res.loc, nil
			}
			// Only our own summaries reach the UI; transport errors may contain
			// local network details and provider bodies are untrusted text.
			failures[res.idx] = providers[res.idx].name + "：" + res.err.Error()
			if launched < len(providers) {
				launchNext()
				resetStagger()
			}
		case <-staggerCh:
			if launched < len(providers) {
				launchNext()
				resetStagger()
			}
		case <-lookupCtx.Done():
			if err := ctx.Err(); err != nil {
				return Location{}, err
			}
			cancel()
			for completed < launched {
				res := <-results
				completed++
				if res.err == nil {
					return res.loc, nil
				}
				failures[res.idx] = providers[res.idx].name + "：" + res.err.Error()
			}
			for i := launched; i < len(providers); i++ {
				failures[i] = providers[i].name + "：连接失败或超时"
			}
			return Location{}, formatLookupFailure(failures)
		}
	}
	if err := ctx.Err(); err != nil {
		return Location{}, err
	}
	return Location{}, formatLookupFailure(failures)
}

func queryLocation(ctx context.Context, client *http.Client, endpoint string, requireSuccess bool, address net.IP) (Location, error) {
	ctx, cancel := context.WithTimeout(ctx, lookupProviderTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return Location{}, errors.New("查询地址无效")
	}
	r, err := client.Do(req)
	if err != nil {
		return Location{}, errors.New("连接失败或超时")
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusOK {
		return Location{}, fmt.Errorf("HTTP %d", r.StatusCode)
	}
	var v struct {
		Success          *bool           `json:"success"`
		Error            *bool           `json:"error"`
		IP               string          `json:"ip"`
		Country          string          `json:"country"`
		CountryName      string          `json:"country_name"`
		CountryCode      string          `json:"country_code"`
		Region           string          `json:"region"`
		RegionCode       string          `json:"region_code"`
		City             string          `json:"city"`
		Timezone         json.RawMessage `json:"timezone"`
		ASN              json.RawMessage `json:"asn"`
		ISP              string          `json:"isp"`
		Org              string          `json:"org"`
		Organization     string          `json:"organization"`
		OrganizationName string          `json:"organization_name"`
		ASNOrganization  string          `json:"asn_organization"`
		Connection       struct {
			ASN json.RawMessage `json:"asn"`
			ISP string          `json:"isp"`
			Org string          `json:"org"`
		} `json:"connection"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, 128<<10)).Decode(&v) != nil ||
		(v.Error != nil && *v.Error) ||
		(requireSuccess && (v.Success == nil || !*v.Success)) ||
		net.ParseIP(v.IP) == nil || !net.ParseIP(v.IP).Equal(address) {
		return Location{}, errors.New("响应无效或 IP 不匹配")
	}
	country := strings.ToUpper(strings.TrimSpace(v.CountryCode))
	if len(country) != 2 || country[0] < 'A' || country[0] > 'Z' || country[1] < 'A' || country[1] > 'Z' {
		return Location{}, errors.New("缺少有效国家或地区")
	}
	// 同时兼容字符串时区（如 IP.SB/ipwhois.app/GeoJS/ipapi.co）与对象格式（ipwho.is 的 timezone.id）
	var timezone string
	if json.Unmarshal(v.Timezone, &timezone) != nil {
		var zone struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(v.Timezone, &zone) == nil {
			timezone = zone.ID
		}
	}
	if timezone == "" || timezone == "Local" {
		return Location{}, errors.New("缺少有效时区")
	}
	if _, err = time.LoadLocation(timezone); err != nil {
		return Location{}, errors.New("缺少有效时区")
	}
	// ipapi.co 的 country 字段为两位代码，完整国家名位于 country_name
	countryName := v.CountryName
	if countryName == "" {
		countryName = v.Country
	}
	asn, asnOrg := parseJSONASNWithOrg(v.ASN)
	if asn == "" {
		var connOrg string
		asn, connOrg = parseJSONASNWithOrg(v.Connection.ASN)
		if asnOrg == "" {
			asnOrg = connOrg
		}
	}
	isp := firstNonEmptyTrimmed(v.Connection.ISP, v.ISP)
	org := firstNonEmptyTrimmed(v.Connection.Org, v.ASNOrganization, v.OrganizationName, v.Org, stripLeadingASN(v.Organization), asnOrg)
	if isp == "" {
		isp = org
	}
	return Location{
		IP:          address.String(),
		Country:     countryName,
		CountryCode: country,
		Region:      v.Region,
		RegionCode:  v.RegionCode,
		City:        v.City,
		Timezone:    timezone,
		ASN:         asn,
		ISP:         isp,
		Org:         org,
		CheckedAt:   time.Now(),
	}, nil
}

func firstNonEmptyTrimmed(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func stripLeadingASN(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	fields := strings.Fields(trimmed)
	if len(fields) >= 2 {
		first := strings.ToUpper(fields[0])
		if strings.HasPrefix(first, "AS") && isASDigits(first[2:]) {
			return strings.TrimSpace(strings.Join(fields[1:], " "))
		}
	}
	return trimmed
}

func parseJSONASNWithOrg(raw json.RawMessage) (string, string) {
	if len(raw) == 0 {
		return "", ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		// Handle values like "AS15169" or "AS15169 Google LLC".
		fields := strings.Fields(strings.TrimSpace(s))
		if len(fields) > 0 {
			asn := normalizeASN(fields[0])
			org := ""
			if len(fields) > 1 {
				org = strings.Join(fields[1:], " ")
			}
			return asn, org
		}
		return "", ""
	}
	var n uint64
	if json.Unmarshal(raw, &n) == nil && n > 0 {
		return fmt.Sprintf("AS%d", n), ""
	}
	return "", ""
}
