package proxy

import (
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestAutomaticRegionSettingsPreserveManualOverrides(t *testing.T) {
	cfg := cage.DefaultConfig()
	loc := core.Location{CountryCode: "JP", Timezone: "Asia/Tokyo"}
	manual := AutoRegionSettings(cfg, core.Preferences{}, loc)
	if manual != cfg {
		t.Fatal("location changed manually selected settings")
	}
	tzOnly := AutoRegionSettings(cfg, core.Preferences{AutoTimezone: true}, loc)
	if tzOnly.Timezone != "Asia/Tokyo" || tzOnly.Locale != cfg.Locale {
		t.Fatal("timezone option changed language")
	}
	languageOnly := AutoRegionSettings(cfg, core.Preferences{AutoLanguage: true}, loc)
	if languageOnly.Locale != "ja_JP.UTF-8" || languageOnly.BrowserLanguage != "ja-JP" || languageOnly.Timezone != cfg.Timezone {
		t.Fatal("language option did not preserve independent timezone")
	}
	unknown := AutoRegionSettings(cfg, core.Preferences{AutoLanguage: true}, core.Location{CountryCode: "ZZ"})
	if unknown != cfg {
		t.Fatal("unknown region invented a language setting")
	}
	if got := AcceptLanguageHeader("en-US"); got != "en-US,en;q=0.9" {
		t.Fatalf("AcceptLanguageHeader(en-US) = %q", got)
	}
	if got := AcceptLanguageHeader("ja-JP"); got != "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7" {
		t.Fatalf("AcceptLanguageHeader(ja-JP) = %q", got)
	}
}

func TestMissingExitPolicyDoesNotRelaxSavedStaticRule(t *testing.T) {
	profile := t.TempDir()
	old := cage.DefaultConfig()
	old.ExitPolicy = cage.ExitPolicy{Mode: "static", Scope: "country", IP: "8.8.8.8"}
	input := core.SettingsView(old, core.Preferences{Keyboard: "mac"})
	input.ExitPolicy = cage.ExitPolicy{}
	got, _, err := core.ProposedSettings(input, old, profile)
	if err != nil {
		t.Fatal(err)
	}
	if got.ExitPolicy != old.ExitPolicy {
		t.Fatal("legacy form silently relaxed static IP")
	}
}
