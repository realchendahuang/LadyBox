package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	_ "time/tzdata"
	"unicode"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
)

const (
	accountNetnsSlotsFile    = "account-netns-slots.json"
	maxAccountNetnsSlots     = 150 // slots 0..149 -> 192.168.105.100..249
	maxAccountNetnsSlotsSize = 1 << 20
)

type accountNetnsSlotRegistry struct {
	Version int            `json:"version"`
	Slots   map[string]int `json:"slots"`
}

type guestAccountNetnsEntry struct {
	IP       string `json:"ip"`
	Gateway  string `json:"gateway"`
	Timezone string `json:"timezone,omitempty"`
	Locale   string `json:"locale,omitempty"`
}

var (
	guestTZSegmentRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_+-]{0,31}$`)
	guestLocaleRe    = regexp.MustCompile(`^[a-z]{2,3}_[A-Z]{2}\.UTF-8$`)
)

// countryDefaultTimezone maps ISO-3166 alpha-2 country codes to canonical default
// IANA timezones, covering every region in proxy.LanguageSuggestion plus common
// exit regions. Exact per-node ExitPolicy / LocationSnapshot timezones always win
// when available.
var countryDefaultTimezone = map[string]string{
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
	"CO": "America/Bogota",
	"PE": "America/Lima",
	"LU": "Europe/Luxembourg",
	"IS": "Atlantic/Reykjavik",
	"SK": "Europe/Bratislava",
	"BG": "Europe/Sofia",
	"HR": "Europe/Zagreb",
	"SI": "Europe/Ljubljana",
	"EE": "Europe/Tallinn",
	"LV": "Europe/Riga",
	"LT": "Europe/Vilnius",
}

// timezoneToCountry provides reverse lookup for unambiguous country timezones so
// a node whose ExitPolicy binds only Timezone (without CountryCode) still receives
// the matching proxy.LanguageSuggestion locale.
var timezoneToCountry = func() map[string]string {
	m := make(map[string]string, len(countryDefaultTimezone)+16)
	for cc, tz := range countryDefaultTimezone {
		m[tz] = cc
	}
	for _, extra := range []struct{ tz, cc string }{
		{"America/New_York", "US"},
		{"America/Chicago", "US"},
		{"America/Denver", "US"},
		{"America/Phoenix", "US"},
		{"America/Anchorage", "US"},
		{"Pacific/Honolulu", "US"},
		{"America/Detroit", "US"},
		{"America/Vancouver", "CA"},
		{"America/Edmonton", "CA"},
		{"America/Winnipeg", "CA"},
		{"America/Halifax", "CA"},
		{"Australia/Melbourne", "AU"},
		{"Australia/Brisbane", "AU"},
		{"Australia/Perth", "AU"},
		{"Australia/Adelaide", "AU"},
		{"Europe/Kiev", "UA"},
	} {
		m[extra.tz] = extra.cc
	}
	return m
}()

// ambiguousTwoLetterTokens are valid ISO country codes that also appear frequently
// as generic uppercase identifiers in proxy names (e.g. "ID-01", "NO-TLS"). They
// require flag emojis or explicit country/city names rather than bare 2-letter tokens.
var ambiguousTwoLetterTokens = map[string]bool{
	"ID": true,
	"IN": true,
	"IT": true,
	"MY": true,
	"NO": true,
	"AT": true,
	"BE": true,
	"AR": true,
	"ES": true,
	"GR": true,
}

type regionKeywordHint struct {
	keyword  string
	country  string
	timezone string
}

// Ordered from more specific city/region names to broader country names.
var nodeNameRegionHints = []regionKeywordHint{
	// US East
	{"new york", "US", "America/New_York"},
	{"nyc", "US", "America/New_York"},
	{"virginia", "US", "America/New_York"},
	{"ashburn", "US", "America/New_York"},
	{"new jersey", "US", "America/New_York"},
	{"newark", "US", "America/New_York"},
	{"miami", "US", "America/New_York"},
	{"atlanta", "US", "America/New_York"},
	{"boston", "US", "America/New_York"},
	{"美东", "US", "America/New_York"},
	{"纽约", "US", "America/New_York"},
	{"弗吉尼亚", "US", "America/New_York"},
	{"阿什本", "US", "America/New_York"},
	{"新泽西", "US", "America/New_York"},
	{"迈阿密", "US", "America/New_York"},
	{"亚特兰大", "US", "America/New_York"},
	{"波士顿", "US", "America/New_York"},
	{"华盛顿", "US", "America/New_York"},
	// US Central
	{"chicago", "US", "America/Chicago"},
	{"dallas", "US", "America/Chicago"},
	{"houston", "US", "America/Chicago"},
	{"austin", "US", "America/Chicago"},
	{"texas", "US", "America/Chicago"},
	{"芝加哥", "US", "America/Chicago"},
	{"达拉斯", "US", "America/Chicago"},
	{"休斯顿", "US", "America/Chicago"},
	{"德州", "US", "America/Chicago"},
	{"美中", "US", "America/Chicago"},
	// US Mountain / Phoenix
	{"denver", "US", "America/Denver"},
	{"colorado", "US", "America/Denver"},
	{"丹佛", "US", "America/Denver"},
	{"phoenix", "US", "America/Phoenix"},
	{"arizona", "US", "America/Phoenix"},
	{"凤凰城", "US", "America/Phoenix"},
	// US West
	{"los angeles", "US", "America/Los_Angeles"},
	{"san jose", "US", "America/Los_Angeles"},
	{"silicon valley", "US", "America/Los_Angeles"},
	{"san francisco", "US", "America/Los_Angeles"},
	{"fremont", "US", "America/Los_Angeles"},
	{"seattle", "US", "America/Los_Angeles"},
	{"portland", "US", "America/Los_Angeles"},
	{"california", "US", "America/Los_Angeles"},
	{"las vegas", "US", "America/Los_Angeles"},
	{"美西", "US", "America/Los_Angeles"},
	{"洛杉矶", "US", "America/Los_Angeles"},
	{"圣何塞", "US", "America/Los_Angeles"},
	{"硅谷", "US", "America/Los_Angeles"},
	{"旧金山", "US", "America/Los_Angeles"},
	{"西雅图", "US", "America/Los_Angeles"},
	{"俄勒冈", "US", "America/Los_Angeles"},
	// Canada
	{"vancouver", "CA", "America/Vancouver"},
	{"温哥华", "CA", "America/Vancouver"},
	{"toronto", "CA", "America/Toronto"},
	{"montreal", "CA", "America/Toronto"},
	{"多伦多", "CA", "America/Toronto"},
	{"蒙特利尔", "CA", "America/Toronto"},
	// Australia
	{"perth", "AU", "Australia/Perth"},
	{"珀斯", "AU", "Australia/Perth"},
	{"melbourne", "AU", "Australia/Melbourne"},
	{"墨尔本", "AU", "Australia/Melbourne"},
	{"brisbane", "AU", "Australia/Brisbane"},
	{"布里斯班", "AU", "Australia/Brisbane"},
	{"sydney", "AU", "Australia/Sydney"},
	{"悉尼", "AU", "Australia/Sydney"},
	// Asia-Pacific & Europe major cities / countries
	{"tokyo", "JP", "Asia/Tokyo"},
	{"osaka", "JP", "Asia/Tokyo"},
	{"japan", "JP", "Asia/Tokyo"},
	{"东京", "JP", "Asia/Tokyo"},
	{"大阪", "JP", "Asia/Tokyo"},
	{"日本", "JP", "Asia/Tokyo"},
	{"singapore", "SG", "Asia/Singapore"},
	{"新加坡", "SG", "Asia/Singapore"},
	{"狮城", "SG", "Asia/Singapore"},
	{"seoul", "KR", "Asia/Seoul"},
	{"korea", "KR", "Asia/Seoul"},
	{"首尔", "KR", "Asia/Seoul"},
	{"韩国", "KR", "Asia/Seoul"},
	{"taipei", "TW", "Asia/Taipei"},
	{"taiwan", "TW", "Asia/Taipei"},
	{"台北", "TW", "Asia/Taipei"},
	{"台湾", "TW", "Asia/Taipei"},
	{"london", "GB", "Europe/London"},
	{"united kingdom", "GB", "Europe/London"},
	{"britain", "GB", "Europe/London"},
	{"伦敦", "GB", "Europe/London"},
	{"英国", "GB", "Europe/London"},
	{"frankfurt", "DE", "Europe/Berlin"},
	{"berlin", "DE", "Europe/Berlin"},
	{"germany", "DE", "Europe/Berlin"},
	{"法兰克福", "DE", "Europe/Berlin"},
	{"柏林", "DE", "Europe/Berlin"},
	{"德国", "DE", "Europe/Berlin"},
	{"paris", "FR", "Europe/Paris"},
	{"france", "FR", "Europe/Paris"},
	{"巴黎", "FR", "Europe/Paris"},
	{"法国", "FR", "Europe/Paris"},
	{"amsterdam", "NL", "Europe/Amsterdam"},
	{"netherlands", "NL", "Europe/Amsterdam"},
	{"阿姆斯特丹", "NL", "Europe/Amsterdam"},
	{"荷兰", "NL", "Europe/Amsterdam"},
	{"dublin", "IE", "Europe/Dublin"},
	{"ireland", "IE", "Europe/Dublin"},
	{"爱尔兰", "IE", "Europe/Dublin"},
	{"zurich", "CH", "Europe/Zurich"},
	{"switzerland", "CH", "Europe/Zurich"},
	{"苏黎世", "CH", "Europe/Zurich"},
	{"瑞士", "CH", "Europe/Zurich"},
	{"united states", "US", "America/Los_Angeles"},
	{"america", "US", "America/Los_Angeles"},
	{"美国", "US", "America/Los_Angeles"},
	{"canada", "CA", "America/Toronto"},
	{"加拿大", "CA", "America/Toronto"},
	{"australia", "AU", "Australia/Sydney"},
	{"澳大利亚", "AU", "Australia/Sydney"},
	{"澳洲", "AU", "Australia/Sydney"},
	{"indonesia", "ID", "Asia/Jakarta"},
	{"jakarta", "ID", "Asia/Jakarta"},
	{"印尼", "ID", "Asia/Jakarta"},
	{"india", "IN", "Asia/Kolkata"},
	{"mumbai", "IN", "Asia/Kolkata"},
	{"印度", "IN", "Asia/Kolkata"},
	{"malaysia", "MY", "Asia/Kuala_Lumpur"},
	{"马来西亚", "MY", "Asia/Kuala_Lumpur"},
	{"thailand", "TH", "Asia/Bangkok"},
	{"bangkok", "TH", "Asia/Bangkok"},
	{"泰国", "TH", "Asia/Bangkok"},
	{"vietnam", "VN", "Asia/Ho_Chi_Minh"},
	{"越南", "VN", "Asia/Ho_Chi_Minh"},
	{"philippines", "PH", "Asia/Manila"},
	{"菲律宾", "PH", "Asia/Manila"},
	{"italy", "IT", "Europe/Rome"},
	{"milan", "IT", "Europe/Rome"},
	{"意大利", "IT", "Europe/Rome"},
	{"spain", "ES", "Europe/Madrid"},
	{"madrid", "ES", "Europe/Madrid"},
	{"西班牙", "ES", "Europe/Madrid"},
	{"sweden", "SE", "Europe/Stockholm"},
	{"瑞典", "SE", "Europe/Stockholm"},
	{"norway", "NO", "Europe/Oslo"},
	{"oslo", "NO", "Europe/Oslo"},
	{"挪威", "NO", "Europe/Oslo"},
	{"finland", "FI", "Europe/Helsinki"},
	{"芬兰", "FI", "Europe/Helsinki"},
	{"poland", "PL", "Europe/Warsaw"},
	{"波兰", "PL", "Europe/Warsaw"},
	{"turkey", "TR", "Europe/Istanbul"},
	{"istanbul", "TR", "Europe/Istanbul"},
	{"土耳其", "TR", "Europe/Istanbul"},
	{"brazil", "BR", "America/Sao_Paulo"},
	{"巴西", "BR", "America/Sao_Paulo"},
	{"mexico", "MX", "America/Mexico_City"},
	{"墨西哥", "MX", "America/Mexico_City"},
	{"argentina", "AR", "America/Argentina/Buenos_Aires"},
	{"阿根廷", "AR", "America/Argentina/Buenos_Aires"},
	{"dubai", "AE", "Asia/Dubai"},
	{"迪拜", "AE", "Asia/Dubai"},
	{"阿联酋", "AE", "Asia/Dubai"},
	{"israel", "IL", "Asia/Jerusalem"},
	{"以色列", "IL", "Asia/Jerusalem"},
	{"new zealand", "NZ", "Pacific/Auckland"},
	{"新西兰", "NZ", "Pacific/Auckland"},
}

func validGuestIANATimezone(raw string) bool {
	tz := strings.TrimSpace(raw)
	if tz == "" || len(tz) > 64 || tz == "Local" {
		return false
	}
	if strings.ContainsAny(tz, "\\\x00") || strings.HasPrefix(tz, "/") || strings.HasSuffix(tz, "/") {
		return false
	}
	parts := strings.Split(tz, "/")
	if len(parts) < 1 || len(parts) > 3 {
		return false
	}
	if parts[0] == "posix" || parts[0] == "right" {
		return false
	}
	for _, part := range parts {
		if part == "." || part == ".." || !guestTZSegmentRe.MatchString(part) {
			return false
		}
	}
	_, err := time.LoadLocation(tz)
	return err == nil
}

func validGuestLocale(raw string) bool {
	loc := strings.TrimSpace(raw)
	if loc == "" || len(loc) > 32 {
		return false
	}
	return loc == "C.UTF-8" || guestLocaleRe.MatchString(loc)
}

func timezoneForCountryAndPlace(countryCode, region, city string) string {
	cc := strings.ToUpper(strings.TrimSpace(countryCode))
	if cc == "" {
		return ""
	}
	place := strings.ToLower(strings.TrimSpace(region + " " + city))
	if place != "" {
		for _, hint := range nodeNameRegionHints {
			if hint.country == cc && hint.timezone != "" && strings.Contains(place, hint.keyword) {
				return hint.timezone
			}
		}
	}
	return countryDefaultTimezone[cc]
}

// extractFlagEmojiCountry decodes Unicode Regional Indicator flag pairs (e.g. 🇺🇸 -> US, 🇯🇵 -> JP).
func extractFlagEmojiCountry(name string) string {
	runes := []rune(name)
	for i := 0; i+1 < len(runes); i++ {
		r1, r2 := runes[i], runes[i+1]
		if r1 >= 0x1F1E6 && r1 <= 0x1F1FF && r2 >= 0x1F1E6 && r2 <= 0x1F1FF {
			cc := string([]byte{byte('A' + (r1 - 0x1F1E6)), byte('A' + (r2 - 0x1F1E6))})
			if cc == "UK" {
				cc = "GB"
			}
			if _, ok := countryDefaultTimezone[cc]; ok {
				return cc
			}
		}
	}
	return ""
}

func containsHintKeyword(lowerName, kw string) bool {
	idx := strings.Index(lowerName, kw)
	if idx < 0 {
		return false
	}
	// Non-ASCII keywords (e.g. CJK city/country names) match directly.
	asciiOnly := true
	for i := 0; i < len(kw); i++ {
		if kw[i] >= 128 {
			asciiOnly = false
			break
		}
	}
	if !asciiOnly {
		return true
	}
	// ASCII keywords must start and end on non-letter boundaries so short names
	// like "nyc" or "la" do not match inside unrelated words.
	start := idx
	end := idx + len(kw)
	if start > 0 && unicode.IsLetter(rune(lowerName[start-1])) {
		return false
	}
	if end < len(lowerName) && unicode.IsLetter(rune(lowerName[end])) {
		return false
	}
	return true
}

func extractUppercaseCountryToken(name string) string {
	tokens := strings.FieldsFunc(name, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
	for _, tok := range tokens {
		if len(tok) < 2 {
			continue
		}
		prefix := tok[:2]
		if prefix[0] < 'A' || prefix[0] > 'Z' || prefix[1] < 'A' || prefix[1] > 'Z' {
			continue
		}
		rest := tok[2:]
		if rest != "" {
			allDigits := len(rest) <= 3
			for i := 0; i < len(rest); i++ {
				if rest[i] < '0' || rest[i] > '9' {
					allDigits = false
					break
				}
			}
			if !allDigits {
				continue
			}
		}
		cc := prefix
		if cc == "UK" {
			cc = "GB"
		}
		if ambiguousTwoLetterTokens[cc] {
			continue
		}
		if _, ok := countryDefaultTimezone[cc]; ok {
			return cc
		}
	}
	return ""
}

func inferRegionFromNodeName(nodeName string) (countryCode, timezone string) {
	trimmed := strings.TrimSpace(nodeName)
	if trimmed == "" {
		return "", ""
	}
	lower := strings.ToLower(trimmed)
	for _, hint := range nodeNameRegionHints {
		if containsHintKeyword(lower, hint.keyword) {
			return hint.country, hint.timezone
		}
	}
	if cc := extractFlagEmojiCountry(trimmed); cc != "" {
		return cc, countryDefaultTimezone[cc]
	}
	if cc := extractUppercaseCountryToken(trimmed); cc != "" {
		return cc, countryDefaultTimezone[cc]
	}
	return "", ""
}

func latestLedgerCountry(ledger ExitLedgerData, accountID string) string {
	entries := ledger.ByAccount[accountID]
	var best string
	var bestSeen time.Time
	for _, obs := range entries {
		cc := strings.ToUpper(strings.TrimSpace(obs.CountryCode))
		if len(cc) != 2 {
			continue
		}
		if best == "" || obs.LastSeen.After(bestSeen) {
			best = cc
			bestSeen = obs.LastSeen
		}
	}
	return best
}

// resolveAccountExitRegion resolves the IANA timezone and POSIX UTF-8 locale for a
// bound concurrent account node using authoritative sources in strict priority order:
//  1. Per-node ExitPolicy recorded in managedproxy.Store (Timezone / CountryCode / Region / City)
//  2. Live Safety LocationSnapshot / active config.json ExitPolicy when bound to store.Selected
//  3. Bound node name country/city hints (flag emojis, city names, uppercase ISO-2 codes)
//  4. Account's latest exit-ip-ledger.json observed country fallback
//
// Locale derivation always delegates to proxy.LanguageSuggestion so mappings stay
// strictly aligned with the primary proxy region settings.
func resolveAccountExitRegion(
	acct ClaudeAccount,
	node managedproxy.Node,
	store managedproxy.Store,
	activeCfg *cage.Config,
	activeLoc *core.Location,
	ledger ExitLedgerData,
) (timezone, locale string) {
	var country string

	// 1. Authoritative per-node exit policy in sources.json.
	if pol, ok := store.ExitPolicies[node.ID]; ok {
		pol = pol.Normalized()
		if validGuestIANATimezone(pol.Timezone) {
			timezone = pol.Timezone
		}
		if pol.CountryCode != "" {
			country = pol.CountryCode
		}
		if timezone == "" && country != "" {
			timezone = timezoneForCountryAndPlace(country, pol.Region, pol.City)
		}
	}

	// 2. Active global node live observation / config.json policy when bound to store.Selected.
	if store.Selected != "" && node.ID == store.Selected {
		if activeLoc != nil {
			locCountry := strings.ToUpper(strings.TrimSpace(activeLoc.CountryCode))
			if timezone == "" && validGuestIANATimezone(activeLoc.Timezone) {
				if country == "" || locCountry == "" || country == locCountry {
					timezone = strings.TrimSpace(activeLoc.Timezone)
				}
			}
			if country == "" && locCountry != "" {
				country = locCountry
			}
			if locale == "" && validGuestLocale(activeLoc.SuggestedLocale) {
				if country == "" || locCountry == "" || country == locCountry {
					locale = strings.TrimSpace(activeLoc.SuggestedLocale)
				}
			}
		}
		if activeCfg != nil {
			pol := activeCfg.ExitPolicy.Normalized()
			if timezone == "" && validGuestIANATimezone(pol.Timezone) {
				timezone = pol.Timezone
			}
			if country == "" && pol.CountryCode != "" {
				country = pol.CountryCode
			}
			if timezone == "" && country != "" {
				timezone = timezoneForCountryAndPlace(country, pol.Region, pol.City)
			}
		}
	}

	// 3. Node name hints (flag emojis, city/country keywords, uppercase ISO-2 code).
	if country == "" || timezone == "" {
		hintCC, hintTZ := inferRegionFromNodeName(node.Name)
		if country == "" && hintCC != "" {
			country = hintCC
		}
		if timezone == "" && hintTZ != "" && (country == "" || hintCC == "" || country == hintCC) {
			timezone = hintTZ
		}
	}

	// 4. Fallback to the account's latest exit ledger country when no node-level metadata exists.
	if country == "" && timezone == "" {
		if cc := latestLedgerCountry(ledger, acct.ID); cc != "" {
			country = cc
		}
	}

	// 5. Fill remaining timezone/country/locale from canonical mappings.
	if timezone == "" && country != "" {
		timezone = countryDefaultTimezone[country]
	}
	if country == "" && timezone != "" {
		country = timezoneToCountry[timezone]
	}
	if locale == "" && country != "" {
		if suggestedLocale, _ := proxy.LanguageSuggestion(country); validGuestLocale(suggestedLocale) {
			locale = suggestedLocale
		}
	}

	if !validGuestIANATimezone(timezone) {
		timezone = ""
	}
	if !validGuestLocale(locale) {
		locale = ""
	}
	return timezone, locale
}

func (s *Service) hasActiveConcurrentExit(accountID, targetNodeID string) bool {
	if s == nil || accountID == "" || targetNodeID == "" {
		return false
	}
	s.concurrentExitsMu.Lock()
	defer s.concurrentExitsMu.Unlock()
	return s.concurrentExits != nil && s.concurrentExits[accountID] == targetNodeID
}

func defaultAccountNetnsSlotRegistry() accountNetnsSlotRegistry {
	return accountNetnsSlotRegistry{
		Version: 1,
		Slots:   make(map[string]int),
	}
}

func (s *Service) loadAccountNetnsSlots(profileDir string) accountNetnsSlotRegistry {
	reg := defaultAccountNetnsSlotRegistry()
	if strings.TrimSpace(profileDir) == "" {
		return reg
	}
	path := filepath.Join(profileDir, accountNetnsSlotsFile)
	for attempt := 0; attempt < 2; attempt++ {
		lstatInfo, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return defaultAccountNetnsSlotRegistry()
		}
		if err != nil {
			return defaultAccountNetnsSlotRegistry()
		}
		if err := host.CheckPrivateFile(path); err != nil {
			return defaultAccountNetnsSlotRegistry()
		}
		f, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			return defaultAccountNetnsSlotRegistry()
		}
		if err != nil {
			return defaultAccountNetnsSlotRegistry()
		}
		openInfo, statErr := f.Stat()
		if statErr != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
			_ = f.Close()
			if attempt == 0 {
				continue
			}
			return defaultAccountNetnsSlotRegistry()
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, maxAccountNetnsSlotsSize+1))
		_ = f.Close()
		if readErr != nil || len(raw) > maxAccountNetnsSlotsSize {
			return defaultAccountNetnsSlotRegistry()
		}
		empty := len(bytes.TrimSpace(raw)) == 0
		var parsed accountNetnsSlotRegistry
		var unmarshalErr error
		if !empty {
			unmarshalErr = json.Unmarshal(raw, &parsed)
		}
		if empty || (unmarshalErr != nil && cage.IsCorruptJSON(unmarshalErr)) {
			backup, qErr := cage.QuarantineCorruptJSONFile(path, openInfo)
			if qErr == nil && backup == "" && attempt == 0 {
				if _, checkErr := os.Lstat(path); checkErr == nil {
					continue
				}
			}
			if backup != "" && s.logger != nil {
				s.logger.Warn("quarantined corrupt account-netns-slots.json, regenerating slot registry",
					"backup", filepath.Base(backup))
			}
			return defaultAccountNetnsSlotRegistry()
		}
		if unmarshalErr != nil || parsed.Slots == nil {
			return defaultAccountNetnsSlotRegistry()
		}
		// Sanitize deterministically by sorted account ID so invalid/duplicate
		// slots can never assign colliding GuestIPs.
		ids := make([]string, 0, len(parsed.Slots))
		for id := range parsed.Slots {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		used := make(map[int]bool, len(ids))
		clean := defaultAccountNetnsSlotRegistry()
		for _, id := range ids {
			trimmed := strings.TrimSpace(id)
			slot := parsed.Slots[id]
			if trimmed == "" || slot < 0 || slot >= maxAccountNetnsSlots || used[slot] {
				continue
			}
			used[slot] = true
			clean.Slots[trimmed] = slot
		}
		return clean
	}
	return reg
}

func saveAccountNetnsSlots(profileDir string, reg accountNetnsSlotRegistry) error {
	if strings.TrimSpace(profileDir) == "" {
		return nil
	}
	if reg.Version == 0 {
		reg.Version = 1
	}
	if reg.Slots == nil {
		reg.Slots = make(map[string]int)
	}
	return core.WritePrivate(filepath.Join(profileDir, accountNetnsSlotsFile), reg)
}

// SyncConcurrentAccountExits allocates per-account dedicated Mihomo listeners
// (17900-17999) and persistent, non-drifting guest netns IPs (192.168.105.100..249)
// for every enabled account with a BoundExitNode, hot-loads the source-IP routing
// table into vz-hostagent over ha.sock (zero VM restart), and syncs
// /etc/workbench/account-netns.json (including per-account timezone & locale)
// inside the running guest.
func (s *Service) SyncConcurrentAccountExits(ctx context.Context) ([]cage.AccountRouteSpec, error) {
	if s == nil {
		return nil, nil
	}
	profileDir := s.profileDir()
	if strings.TrimSpace(profileDir) == "" {
		return nil, nil
	}
	s.concurrentExitsSyncMu.Lock()
	defer s.concurrentExitsSyncMu.Unlock()

	list, err := s.loadClaudeAccounts()
	if err != nil {
		return nil, err
	}
	sort.Slice(list.Accounts, func(i, j int) bool {
		return list.Accounts[i].ID < list.Accounts[j].ID
	})

	knownAccounts := make(map[string]bool, len(list.Accounts))
	desiredListeners := make([]managedproxy.DedicatedListener, 0, len(list.Accounts))
	for _, acct := range list.Accounts {
		knownAccounts[acct.ID] = true
		bound := strings.TrimSpace(acct.BoundExitNode)
		if !acct.Enabled || acct.Archived || acct.Banned || bound == "" {
			continue
		}
		listenerID := "acct-" + acct.ID
		if len(listenerID) > 48 {
			listenerID = listenerID[:48]
		}
		label := acct.Label
		if label == "" {
			label = acct.Email
		}
		desiredListeners = append(desiredListeners, managedproxy.DedicatedListener{
			ID:     listenerID,
			Label:  label,
			NodeID: bound,
		})
	}

	var (
		resolvedListeners map[string]managedproxy.DedicatedListener
		store             managedproxy.Store
	)
	if s.deps.SyncDedicatedListeners != nil {
		resolvedListeners, store, err = s.deps.SyncDedicatedListeners(ctx, desiredListeners)
		if err != nil {
			return nil, err
		}
	} else {
		resolvedListeners, store, err = syncDedicatedListenersFallback(ctx, profileDir, desiredListeners)
		if err != nil {
			return nil, err
		}
	}

	var activeCfg *cage.Config
	if s.deps.Runtime != nil {
		if cfgPath := strings.TrimSpace(s.deps.Runtime.ConfigPath()); cfgPath != "" {
			if loaded, loadErr := core.LoadConfig(cfgPath); loadErr == nil {
				activeCfg = &loaded
			}
		}
	}
	var activeLoc *core.Location
	if s.deps.Safety != nil {
		activeLoc = s.deps.Safety.LocationSnapshot()
	}
	s.state.mu.Lock()
	ledger := s.loadExitLedgerLocked()
	s.state.mu.Unlock()

	type eligibleAccount struct {
		acct     ClaudeAccount
		node     managedproxy.Node
		listener managedproxy.DedicatedListener
	}
	eligible := make([]eligibleAccount, 0, len(list.Accounts))
	eligibleSet := make(map[string]bool, len(list.Accounts))
	for _, acct := range list.Accounts {
		bound := strings.TrimSpace(acct.BoundExitNode)
		if !acct.Enabled || acct.Archived || acct.Banned || bound == "" {
			continue
		}
		listenerID := "acct-" + acct.ID
		if len(listenerID) > 48 {
			listenerID = listenerID[:48]
		}
		dl, hasDL := resolvedListeners[listenerID]
		if !hasDL {
			continue
		}
		node, ok := store.Find(dl.NodeID)
		if !ok {
			continue
		}
		eligible = append(eligible, eligibleAccount{acct: acct, node: node, listener: dl})
		eligibleSet[acct.ID] = true
	}

	// Load and reconcile persistent GuestIP slots:
	// - Active/persisted assignments are NEVER mutated or shifted when other
	//   accounts are added, enabled, disabled, unbound, archived, or deleted.
	// - Slots belonging to genuinely removed accounts (no longer in claude-accounts.json)
	//   are freed and eligible for reuse by genuinely new assignments.
	slotReg := s.loadAccountNetnsSlots(profileDir)
	beforeSlots, _ := json.Marshal(slotReg)
	for id := range slotReg.Slots {
		if !knownAccounts[id] {
			delete(slotReg.Slots, id)
		}
	}
	usedSlots := make(map[int]string, len(slotReg.Slots))
	reclaimable := make([]string, 0)
	for id, slot := range slotReg.Slots {
		usedSlots[slot] = id
		if !eligibleSet[id] {
			reclaimable = append(reclaimable, id)
		}
	}
	sort.Strings(reclaimable)

	assignStableSlot := func(accountID string) (int, bool) {
		if slot, ok := slotReg.Slots[accountID]; ok && slot >= 0 && slot < maxAccountNetnsSlots {
			return slot, true
		}
		for cand := 0; cand < maxAccountNetnsSlots; cand++ {
			if _, taken := usedSlots[cand]; !taken {
				slotReg.Slots[accountID] = cand
				usedSlots[cand] = accountID
				return cand, true
			}
		}
		// Only when all 150 slots are occupied, reclaim an inactive
		// (disabled/archived/unbound) reservation rather than mutating an active slot.
		for len(reclaimable) > 0 {
			victim := reclaimable[0]
			reclaimable = reclaimable[1:]
			slot, ok := slotReg.Slots[victim]
			if !ok || eligibleSet[victim] {
				continue
			}
			delete(slotReg.Slots, victim)
			slotReg.Slots[accountID] = slot
			usedSlots[slot] = accountID
			return slot, true
		}
		return -1, false
	}

	routes := make([]cage.AccountRouteSpec, 0, len(eligible))
	guestNetns := make(map[string]guestAccountNetnsEntry, len(eligible))
	activeMap := make(map[string]string, len(eligible))

	for _, item := range eligible {
		acct := item.acct
		node := item.node
		dl := item.listener
		slot, ok := assignStableSlot(acct.ID)
		if !ok {
			continue
		}
		guestIP, err := vzengine.AccountGuestIP(slot)
		if err != nil {
			continue
		}
		tz, loc := resolveAccountExitRegion(acct, node, store, activeCfg, activeLoc, ledger)
		guestID := acct.guestID()
		var aliases []string
		if guestID != "" && guestID != acct.ID {
			aliases = []string{guestID}
		}
		routes = append(routes, cage.AccountRouteSpec{
			AccountID: acct.ID,
			Aliases:   aliases,
			GuestIP:   guestIP.String(),
			ProxyURL:  dl.Endpoint(),
		})
		guestNetns[guestID] = guestAccountNetnsEntry{
			IP:       guestIP.String(),
			Gateway:  vzengine.DefaultGatewayIP,
			Timezone: tz,
			Locale:   loc,
		}
		activeMap[acct.ID] = node.ID
	}

	afterSlots, _ := json.Marshal(slotReg)
	if string(beforeSlots) != string(afterSlots) {
		if err := saveAccountNetnsSlots(profileDir, slotReg); err != nil {
			return nil, fmt.Errorf("save account guest IP slots: %w", err)
		}
	}

	// Push live per-account source-IP egress routes into vz-hostagent via ha.sock.
	if s.deps.Guest != nil {
		if instDir := strings.TrimSpace(s.deps.Guest.InstanceDir()); instDir != "" {
			haSock := filepath.Join(instDir, vzengine.HostAgentSock)
			if _, statErr := os.Stat(haSock); statErr == nil {
				if err := vzengine.SyncAccountRoutes(ctx, haSock, routes); err != nil {
					s.concurrentExitsMu.Lock()
					s.concurrentExits = nil
					s.concurrentExitsMu.Unlock()
					return nil, err
				}
			}
		}
		// Atomically sync root-owned /etc/workbench/account-netns.json inside the running guest.
		raw, marshalErr := json.MarshalIndent(guestNetns, "", "  ")
		if marshalErr != nil {
			return nil, fmt.Errorf("marshal guest account-netns.json: %w", marshalErr)
		}
		script := fmt.Sprintf(
			"set -euo pipefail\nsudo install -d -m 0755 /etc/workbench\ntmp=\"$(sudo mktemp /etc/workbench/.account-netns.json.XXXXXX)\"\ntrap 'if [ -n \"${tmp:-}\" ]; then sudo rm -f -- \"$tmp\" 2>/dev/null || true; fi' EXIT\nprintf '%%s\\n' %s | sudo tee \"$tmp\" >/dev/null\nsudo chmod 0644 \"$tmp\"\nsudo mv -f -- \"$tmp\" /etc/workbench/account-netns.json\ntmp=\"\"",
			shellescape.Quote(string(raw)),
		)
		if _, guestErr := s.deps.Guest.GuestQuick(ctx, script); guestErr != nil {
			s.concurrentExitsMu.Lock()
			s.concurrentExits = nil
			s.concurrentExitsMu.Unlock()
			return nil, fmt.Errorf("sync guest account-netns.json: %w", guestErr)
		}
	}

	s.concurrentExitsMu.Lock()
	s.concurrentExits = activeMap
	s.concurrentExitsMu.Unlock()
	return routes, nil
}

// syncDedicatedListenersFallback reconciles acct-* listeners when accounts.Service
// is constructed standalone without a proxy.Service delegate (e.g. unit tests).
func syncDedicatedListenersFallback(ctx context.Context, profileDir string, desired []managedproxy.DedicatedListener) (map[string]managedproxy.DedicatedListener, managedproxy.Store, error) {
	previous, err := managedproxy.Load(profileDir)
	if err != nil {
		return nil, managedproxy.Store{}, err
	}
	store, err := managedproxy.Load(profileDir)
	if err != nil {
		return nil, managedproxy.Store{}, err
	}
	beforeListeners, _ := json.Marshal(store.Listeners)
	desiredIDs := make(map[string]bool, len(desired))
	resolved := make(map[string]managedproxy.DedicatedListener, len(desired))
	for _, spec := range desired {
		node, ok := store.FindByIDOrName(spec.NodeID)
		if !ok {
			continue
		}
		dl, err := store.EnsureDedicatedListener(spec.ID, spec.Label, node.ID, spec.Port)
		if err != nil {
			continue
		}
		desiredIDs[dl.ID] = true
		resolved[dl.ID] = dl
	}
	if len(store.Listeners) > 0 {
		kept := store.Listeners[:0]
		for _, l := range store.Listeners {
			if strings.HasPrefix(l.ID, "acct-") && !desiredIDs[l.ID] {
				continue
			}
			kept = append(kept, l)
		}
		store.Listeners = kept
	}
	afterListeners, _ := json.Marshal(store.Listeners)
	if string(beforeListeners) != string(afterListeners) {
		checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		coreRunning := previous.Selected != "" && (managedproxy.Running(checkCtx, profileDir, previous) ||
			managedproxy.API(checkCtx, profileDir, "GET", "/version", nil, nil) == nil)
		cancel()
		if err := store.Save(profileDir); err != nil {
			return nil, managedproxy.Store{}, fmt.Errorf("save dedicated listeners: %w", err)
		}
		if coreRunning {
			if reloadErr := managedproxy.ReloadListeners(ctx, profileDir, store); reloadErr != nil {
				_ = previous.Save(profileDir)
				return nil, managedproxy.Store{}, fmt.Errorf("reload dedicated listeners: %w", reloadErr)
			}
		}
	}
	return resolved, store, nil
}

// ResolveHostBrowserEgressAccount resolves a host Electron browser proxy account
// identifier ("default", account ID, or adopted ProfileID) into the canonical
// account key passed to vz-hostagent's AccountEgressRouter:
//   - Bound accounts (including bound "default" and adopted accounts) normalize
//     to their canonical acct.ID so AccountEgressRouter routes via their dedicated
//     Mihomo listener and fails closed if the route is missing.
//   - Explicitly unbound enabled managed/draft accounts (BoundExitNode == "")
//     normalize to "" so they legitimately share the global primary exit.
//   - Unbound "default" remains "default" (routed via dedicated route if present,
//     otherwise global primary).
//   - Unknown, disabled, archived, or banned non-default account IDs are returned
//     non-empty so AccountEgressRouter fails closed instead of falling back.
func (s *Service) ResolveHostBrowserEgressAccount(accountID string) string {
	id := strings.TrimSpace(accountID)
	if id == "" || s == nil {
		return id
	}
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return id
	}
	if id == "default" {
		for i := range list.Accounts {
			a := &list.Accounts[i]
			if a.Source == "default" && a.Enabled && !a.Archived && !a.Banned {
				if strings.TrimSpace(a.BoundExitNode) != "" {
					return a.ID
				}
				return "default"
			}
		}
		return "default"
	}
	acct := list.findByIDOrGuestID(id)
	if acct == nil {
		return id
	}
	if strings.TrimSpace(acct.BoundExitNode) != "" {
		return acct.ID
	}
	if acct.Enabled && !acct.Archived && !acct.Banned {
		return ""
	}
	return acct.ID
}
