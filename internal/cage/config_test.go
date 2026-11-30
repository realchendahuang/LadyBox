package cage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestConfigEqualAndEqualExceptExitPolicy(t *testing.T) {
	base := DefaultConfig()
	base.ExitPolicy = ExitPolicy{Mode: "dynamic", Scope: "any"}.Normalized()

	sameExceptExit := base
	sameExceptExit.ExitPolicy = ExitPolicy{
		Mode:        "dynamic",
		Scope:       "country",
		CountryCode: "JP",
	}.Normalized()

	if base.Equal(sameExceptExit) {
		t.Fatal("Equal must detect ExitPolicy changes")
	}
	if !base.EqualExceptExitPolicy(sameExceptExit) {
		t.Fatal("EqualExceptExitPolicy must ignore ExitPolicy-only changes")
	}

	staticPolicy := base
	staticPolicy.ExitPolicy = ExitPolicy{
		Mode:        "static",
		Scope:       "country",
		IP:          "203.0.113.42",
		CountryCode: "JP",
	}.Normalized()
	if base.Equal(staticPolicy) || !base.EqualExceptExitPolicy(staticPolicy) {
		t.Fatal("EqualExceptExitPolicy must ignore static IP ExitPolicy changes while Equal detects them")
	}

	diffTimezone := sameExceptExit
	diffTimezone.Timezone = "Asia/Tokyo"
	if base.EqualExceptExitPolicy(diffTimezone) {
		t.Fatal("EqualExceptExitPolicy must detect Timezone changes")
	}

	diffDNS := sameExceptExit
	diffDNS.DNSURL = "https://8.8.8.8/dns-query"
	if base.EqualExceptExitPolicy(diffDNS) {
		t.Fatal("EqualExceptExitPolicy must detect DNSURL changes")
	}

	diffProxy := sameExceptExit
	diffProxy.ProxyURL = "socks5://127.0.0.1:17999"
	if base.EqualExceptExitPolicy(diffProxy) {
		t.Fatal("EqualExceptExitPolicy must detect ProxyURL changes")
	}
}

func TestConfigValidateStrictTimezoneAndLocale(t *testing.T) {
	validTimezones := []string{
		"Etc/UTC",
		"UTC",
		"Asia/Shanghai",
		"America/New_York",
		"America/Argentina/Buenos_Aires",
		"Etc/GMT+8",
	}
	for _, tz := range validTimezones {
		cfg := DefaultConfig()
		cfg.Timezone = tz
		if err := cfg.Validate(); err != nil {
			t.Fatalf("expected valid timezone %q to pass, got: %v", tz, err)
		}
	}

	invalidTimezones := []string{
		"",
		"Local",
		"asia/shanghai",
		"Asia/shanghai",
		"ASIA/SHANGHAI",
		"etc/utc",
		"Etc/utc",
		"utc",
		"AMERICA/NEW_YORK",
		"America/Argentina/buenos_aires",
		"Asia//Shanghai",
		"Asia/Shanghai/",
		"/Asia/Shanghai",
		"Asia/./Shanghai",
		"posix/Etc/UTC",
		"right/Etc/UTC",
		"Mars/Olympus_Mons",
	}
	for _, tz := range invalidTimezones {
		cfg := DefaultConfig()
		cfg.Timezone = tz
		if err := cfg.Validate(); err == nil {
			t.Fatalf("expected invalid/wrong-case timezone %q to be rejected", tz)
		}
	}

	validLocales := []string{"en_US.UTF-8", "zh_CN.UTF-8", "ja_JP.UTF-8", "fil_PH.UTF-8"}
	for _, loc := range validLocales {
		cfg := DefaultConfig()
		cfg.Locale = loc
		if err := cfg.Validate(); err != nil {
			t.Fatalf("expected valid locale %q to pass, got: %v", loc, err)
		}
	}

	invalidLocales := []string{
		"",
		"en_us.UTF-8",
		"EN_US.UTF-8",
		"En_US.UTF-8",
		"en_USA.UTF-8",
		"en_uS.UTF-8",
		"en_US.utf8",
		"en_US",
		"C.UTF-8",
	}
	for _, loc := range invalidLocales {
		cfg := DefaultConfig()
		cfg.Locale = loc
		if err := cfg.Validate(); err == nil {
			t.Fatalf("expected invalid locale %q to be rejected", loc)
		}
	}
}

func TestConfigLoadChecksPrivateFilePermissionsAndSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix mode test")
	}
	dir := t.TempDir()
	raw, err := json.Marshal(DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}

	// 0600 regular file succeeds.
	okPath := filepath.Join(dir, "config.json")
	if err := os.WriteFile(okPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(okPath); err != nil {
		t.Fatalf("expected 0600 config.json to load, got: %v", err)
	}

	// 0644 file must be rejected.
	if err := os.Chmod(okPath, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(okPath); err == nil {
		t.Fatal("Load accepted world-readable 0644 config.json")
	} else if IsCorruptJSON(err) {
		t.Fatalf("permission failure must not be classified as corrupt JSON: %v", err)
	}

	// Symlink must be rejected.
	if err := os.Chmod(okPath, 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(dir, "link-config.json")
	if err := os.Symlink(okPath, linkPath); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(linkPath); err == nil {
		t.Fatal("Load accepted symlink config.json")
	}
}
