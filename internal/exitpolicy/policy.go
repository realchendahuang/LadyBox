package exitpolicy

import (
	"errors"
	"net/netip"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata"
)

// Policy is user configuration. Its anchor survives checks and restarts;
// observations must never silently replace a configured address or region.
type Policy struct {
	Mode        string `json:"mode"`
	Scope       string `json:"scope"`
	IP          string `json:"ip,omitempty"`
	CountryCode string `json:"country_code,omitempty"`
	Region      string `json:"region,omitempty"`
	City        string `json:"city,omitempty"`
	Timezone    string `json:"timezone,omitempty"`
	ASN         string `json:"asn,omitempty"`
}

type Location struct {
	IP, CountryCode, Region, City string
	Country, RegionCode, Timezone string
	ASN                           string
	ISP, Org                      string
	CheckedAt                     time.Time
}

// ASNDisplay combines the canonical ASN with ISP/Org text when available so
// downstream residential/datacenter classifiers see full carrier context.
func (l Location) ASNDisplay() string {
	asn := strings.TrimSpace(l.ASN)
	org := strings.TrimSpace(l.ISP)
	if org == "" {
		org = strings.TrimSpace(l.Org)
	}
	if asn == "" {
		return org
	}
	if org == "" {
		return asn
	}
	if strings.Contains(strings.ToUpper(asn), strings.ToUpper(org)) {
		return asn
	}
	return asn + " " + org
}

type State string

const (
	Passed  State = "passed"
	Failed  State = "failed"
	Unknown State = "unknown"
)

func isASDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func normalizeASN(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" || s == "0" || s == "AS0" {
		return ""
	}
	if fields := strings.Fields(s); len(fields) > 0 {
		first := fields[0]
		if first == "0" || first == "AS0" {
			return ""
		}
		if strings.HasPrefix(first, "AS") && isASDigits(first[2:]) {
			return first
		}
		if isASDigits(first) {
			return "AS" + first
		}
	}
	return s
}

func canonicalPlace(raw string) string {
	s := strings.ToLower(strings.Join(strings.Fields(raw), " "))
	for _, suffix := range []string{" state", " province", " prefecture", " city"} {
		if len(s) > len(suffix) && strings.HasSuffix(s, suffix) {
			s = strings.TrimSpace(strings.TrimSuffix(s, suffix))
			break
		}
	}
	return s
}

func samePlace(a, b string) bool {
	return canonicalPlace(a) != "" && canonicalPlace(a) == canonicalPlace(b)
}

func (p Policy) Normalized() Policy {
	if p.Mode == "" {
		p.Mode = "dynamic"
	}
	if p.Scope == "" {
		p.Scope = "country"
	}
	p.IP = strings.TrimSpace(p.IP)
	p.CountryCode = strings.ToUpper(strings.TrimSpace(p.CountryCode))
	p.Region = strings.Join(strings.Fields(p.Region), " ")
	p.City = strings.Join(strings.Fields(p.City), " ")
	p.Timezone = strings.TrimSpace(p.Timezone)
	p.ASN = normalizeASN(p.ASN)
	return p
}

func (p Policy) Validate() error {
	p = p.Normalized()
	if p.Mode != "static" && p.Mode != "dynamic" {
		return errors.New("请选择静态或动态 IP")
	}
	if p.Scope != "any" && p.Scope != "country" && p.Scope != "region" && p.Scope != "city" {
		return errors.New("请选择动态 IP 的允许范围")
	}
	if p.IP != "" {
		ip, err := netip.ParseAddr(p.IP)
		if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
			return errors.New("固定出口应填写公网 IPv4 地址")
		}
	}
	if p.CountryCode != "" && !regexp.MustCompile(`^[A-Z]{2}$`).MatchString(p.CountryCode) {
		return errors.New("国家或地区代码应为两个字母，例如 US")
	}
	if len(p.Region) > 120 || len(p.City) > 120 {
		return errors.New("地区名称过长")
	}
	if p.Timezone != "" {
		if p.Timezone == "Local" {
			return errors.New("出口时区应使用标准 IANA 时区名称")
		}
		if _, err := time.LoadLocation(p.Timezone); err != nil {
			return errors.New("出口时区名称无效")
		}
	}
	if p.ASN != "" && !regexp.MustCompile(`^AS[1-9][0-9]{0,9}$`).MatchString(p.ASN) {
		return errors.New("出口 ASN 格式无效，例如 AS15169")
	}
	return nil
}

func (p Policy) NeedsBinding() bool {
	p = p.Normalized()
	if p.Mode == "static" {
		return p.IP == ""
	}
	return p.Scope != "any" && (p.CountryCode == "" || (p.Scope == "region" || p.Scope == "city") && p.Region == "" || p.Scope == "city" && p.City == "")
}

// BindMissing is used only for a previously unconfigured anchor. It leaves
// existing values intact, including when the new observation violates them.
func (p Policy) BindMissing(location Location) Policy {
	p = p.Normalized()
	if state, _ := CheckExitCountry(location.IP, &location); state != Passed {
		return p
	}
	if p.Mode == "static" && p.IP == "" {
		p.IP = location.IP
	}
	if p.Mode == "dynamic" && p.Scope != "any" {
		if p.CountryCode == "" {
			p.CountryCode = location.CountryCode
		}
		if (p.Scope == "region" || p.Scope == "city") && strings.EqualFold(p.CountryCode, location.CountryCode) {
			if p.Region == "" {
				p.Region = location.Region
			}
			if p.Scope == "city" && p.City == "" {
				p.City = location.City
			}
		}
	}
	return p.Normalized()
}

// CheckBasicPolicy verifies mandatory country restrictions and configured
// static IP / country bounds using trace evidence without external GeoIP.
func CheckBasicPolicy(policy Policy, ip, countryCode string) (State, string) {
	loc := &Location{IP: ip, CountryCode: countryCode}
	if state, msg := CheckExitCountry(ip, loc); state != Passed {
		return state, msg
	}
	policy = policy.Normalized()
	if policy.Mode == "static" && policy.IP != "" && policy.IP != ip {
		return Failed, "检测出口已偏离绑定的静态 IP"
	}
	if policy.Mode == "dynamic" && policy.Scope != "any" && policy.CountryCode != "" && !strings.EqualFold(policy.CountryCode, loc.CountryCode) {
		return Failed, "检测出口超出允许的国家或地区"
	}
	return Passed, "检测出口符合基本策略与受限地区要求"
}

func (p Policy) Evaluate(ip string, location *Location) (State, string) {
	p = p.Normalized()
	if err := p.Validate(); err != nil {
		return Unknown, err.Error()
	}
	if state, message := CheckExitCountry(ip, location); state != Passed {
		return state, message
	}
	if p.NeedsBinding() {
		if p.Mode == "dynamic" && p.CountryCode == "" {
			return Unknown, "动态 IP 的允许国家或地区尚未绑定，外网保持关闭。请在网络与代理设置中确认出口地区"
		}
		return Unknown, "尚未绑定出口规则，请在设置中确认检测到的 IP 或地区"
	}
	if p.Timezone != "" {
		if location.Timezone == "" {
			return Unknown, "当前位置缺少时区，不能确认绑定时区"
		}
		if p.Timezone != location.Timezone {
			return Failed, "检测出口时区已偏离绑定时区"
		}
	}
	if p.ASN != "" {
		if location.ASN == "" {
			return Unknown, "当前位置缺少网络运营商（ASN），不能确认绑定网络"
		}
		if !strings.EqualFold(p.ASN, normalizeASN(location.ASN)) {
			return Failed, "检测出口网络运营商（ASN）已变化"
		}
	}
	if p.Mode == "static" {
		if p.IP != ip {
			return Failed, "检测出口已偏离绑定的静态 IP"
		}
		return Passed, "检测出口与绑定的静态 IP 一致"
	}
	if p.Scope == "any" {
		return Passed, "动态 IP 可在非中国大陆地区变化，流量仍须经指定代理"
	}
	if !strings.EqualFold(p.CountryCode, location.CountryCode) {
		return Failed, "检测出口超出允许的国家或地区"
	}
	if p.Scope == "country" {
		return Passed, "检测出口位于允许的国家或地区"
	}
	if location.Region == "" {
		return Unknown, "当前位置缺少州或省，不能确认允许范围"
	}
	if !samePlace(p.Region, location.Region) {
		return Failed, "检测出口超出允许的州或省范围"
	}
	if p.Scope == "region" {
		return Passed, "检测出口位于允许的州或省"
	}
	if location.City == "" {
		return Unknown, "当前位置缺少州、省或城市，不能确认城市范围"
	}
	if !samePlace(p.City, location.City) {
		return Failed, "检测出口超出允许的城市范围"
	}
	return Passed, "检测出口位于允许的城市及其所属州、省"
}
