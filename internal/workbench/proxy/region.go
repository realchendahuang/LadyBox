package proxy

import (
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// These are product defaults for common regions, not a claim that a country
// has one language. Unlisted regions retain the user's applied language.
var regionLanguage = map[string]string{
	"US": "en", "GB": "en", "CA": "en", "AU": "en", "NZ": "en", "IE": "en", "SG": "en", "IN": "en", "PH": "en", "ZA": "en",
	"JP": "ja", "KR": "ko", "CN": "zh", "TW": "zh", "HK": "zh",
	"DE": "de", "AT": "de", "CH": "de", "FR": "fr", "BE": "nl", "NL": "nl", "SE": "sv", "FI": "fi", "NO": "nb", "DK": "da",
	"ES": "es", "MX": "es", "AR": "es", "CL": "es", "PT": "pt", "BR": "pt", "IT": "it", "PL": "pl", "CZ": "cs", "RO": "ro", "HU": "hu", "GR": "el",
	"ID": "id", "MY": "ms", "VN": "vi", "IL": "he", "TR": "tr", "UA": "uk", "RU": "ru", "AE": "ar", "SA": "ar",
}

// LanguageSuggestion returns default Linux locale and browser Accept-Language tags for a country code.
func LanguageSuggestion(country string) (locale, browser string) {
	if language := regionLanguage[country]; language != "" {
		return language + "_" + country + ".UTF-8", language + "-" + country
	}
	return "", ""
}

// AcceptLanguageChain expands a primary language tag (e.g. "en-US", "ja-JP")
// into a realistic Chrome language preference list ("en-US,en" or "ja-JP,ja,en-US,en")
// so navigator.languages and Accept-Language never collapse to a single bare tag.
func AcceptLanguageChain(language string) []string {
	var out []string
	push := func(tag string) {
		tag = strings.TrimSpace(strings.SplitN(tag, ";", 2)[0])
		if tag == "" {
			return
		}
		for _, existing := range out {
			if strings.EqualFold(existing, tag) {
				return
			}
		}
		out = append(out, tag)
	}
	for _, item := range strings.Split(language, ",") {
		push(item)
	}
	if len(out) == 0 {
		out = []string{"en-US"}
	}
	primary := out[0]
	base := strings.ToLower(strings.SplitN(primary, "-", 2)[0])
	if strings.Contains(primary, "-") {
		push(base)
	}
	if base != "en" {
		push("en-US")
		push("en")
	}
	return out
}

// AcceptLanguageHeader formats an Accept-Language HTTP header with descending quality weights.
func AcceptLanguageHeader(language string) string {
	chain := AcceptLanguageChain(language)
	var parts []string
	for i, tag := range chain {
		if i == 0 {
			parts = append(parts, tag)
			continue
		}
		q := max(1, 10-i)
		parts = append(parts, tag+";q=0."+string(rune('0'+q)))
	}
	return strings.Join(parts, ",")
}

// IsChineseLocale reports whether locale or language specifies a Chinese variant.
func IsChineseLocale(locale, language string) bool {
	l := strings.ToLower(strings.TrimSpace(language))
	loc := strings.ToLower(strings.TrimSpace(locale))
	return strings.HasPrefix(l, "zh") || strings.HasPrefix(loc, "zh")
}

// AutoRegionSettings updates cfg's timezone and language fields according to preferences and location.
func AutoRegionSettings(cfg cage.Config, preferences core.Preferences, location core.Location) cage.Config {
	if preferences.AutoTimezone && location.Timezone != "" {
		cfg.Timezone = location.Timezone
	}
	if preferences.AutoLanguage {
		if locale, browser := LanguageSuggestion(location.CountryCode); locale != "" {
			cfg.Locale, cfg.BrowserLanguage = locale, browser
		}
	}
	return cfg
}
