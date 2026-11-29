package exitpolicy

import (
	_ "embed"
	"fmt"
	"net/netip"
	"strings"
)

// The list applies to observed EXIT addresses, never destination servers or
// proxy entry points. IPv6 business egress is separately denied by EgressGate.
//
//go:embed data/mainland-ipv4.txt
var mainlandIPv4 string

var mainlandPrefixes, mainlandListError = parseMainlandPrefixes(mainlandIPv4)

func parseMainlandPrefixes(data string) ([]netip.Prefix, error) {
	var prefixes []netip.Prefix
	for _, line := range strings.Fields(data) {
		prefix, err := netip.ParsePrefix(line)
		if err != nil || !prefix.Addr().Is4() || prefix.Bits() < 8 || prefix != prefix.Masked() {
			return nil, fmt.Errorf("invalid bundled mainland prefix %q", line)
		}
		prefixes = append(prefixes, prefix)
	}
	if len(prefixes) == 0 {
		return nil, fmt.Errorf("bundled mainland prefix list is empty")
	}
	return prefixes, nil
}

var unsupportedExitCountries = map[string]string{
	"CN": "中国大陆",
	"HK": "中国香港",
	"MO": "中国澳门",
	"RU": "俄罗斯",
	"BY": "白俄罗斯",
	"KP": "朝鲜",
	"IR": "伊朗",
	"SY": "叙利亚",
	"CU": "古巴",
	"VE": "委内瑞拉",
	"AF": "阿富汗",
	"MM": "缅甸",
	"SD": "苏丹",
	"SS": "南苏丹",
	"SO": "索马里",
	"YE": "也门",
	"LY": "利比亚",
	"NI": "尼加拉瓜",
	"ZW": "津巴布韦",
	"CF": "中非共和国",
	"CD": "刚果民主共和国",
	"ER": "厄立特里亚",
	"ET": "埃塞俄比亚",
	"ML": "马里",
	"NE": "尼日尔",
	"BF": "布基纳法索",
}

// UnsupportedCountryReason returns the localized region name and true when
// countryCode is outside Anthropic's supported consumer regions.
func UnsupportedCountryReason(countryCode string) (string, bool) {
	code := strings.ToUpper(strings.TrimSpace(countryCode))
	name, unsupported := unsupportedExitCountries[code]
	return name, unsupported
}

// CheckExitCountry is mandatory independently of the user-selected IP rule.
// A mainland list match is enough to deny; absence from the list cannot prove
// a non-mainland exit and still requires matching country evidence.
func CheckExitCountry(ip string, location *Location) (State, string) {
	address, err := netip.ParseAddr(ip)
	if err != nil || !address.Is4() || !address.IsGlobalUnicast() || address.IsPrivate() {
		return Unknown, "尚未取得有效的检测出口"
	}
	if mainlandListError != nil {
		return Unknown, "大陆出口网段库不可用，外网保持关闭"
	}
	for _, prefix := range mainlandPrefixes {
		if prefix.Contains(address) {
			return Failed, "检测出口命中中国大陆 IP 网段，LadyBox 禁止使用大陆出口，外网保持关闭"
		}
	}
	if location == nil || location.IP != address.String() {
		return Unknown, "无法确认出口国家或地区，外网保持关闭"
	}
	country := strings.ToUpper(strings.TrimSpace(location.CountryCode))
	if len(country) != 2 || country[0] < 'A' || country[0] > 'Z' || country[1] < 'A' || country[1] > 'Z' || country == "ZZ" || country == "XX" {
		return Unknown, "无法确认出口国家或地区，外网保持关闭"
	}
	if name, unsupported := UnsupportedCountryReason(country); unsupported {
		if country == "CN" {
			return Failed, "检测出口位于中国大陆，LadyBox 禁止使用大陆出口，外网保持关闭"
		}
		return Failed, fmt.Sprintf("检测出口位于 Anthropic 不支持地区（%s / %s），外网保持关闭", name, country)
	}
	return Passed, "检测出口未命中受限网段，国家或地区信息符合 Anthropic 支持地区要求"
}
