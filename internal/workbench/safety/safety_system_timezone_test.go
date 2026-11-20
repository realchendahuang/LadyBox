package safety

import (
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestLinuxSystemTimezoneAndOffsetValidation(t *testing.T) {
	cfg := cage.Config{Timezone: "America/Los_Angeles", Locale: "en_US.UTF-8"}
	loc, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		t.Fatal(err)
	}
	_, expectedOff := time.Now().In(loc).Zone()
	wrongOff := expectedOff + 3600

	good := guestObservation{
		TZ:                cfg.Timezone,
		SystemTimezone:    cfg.Timezone,
		Lang:              cfg.Locale,
		LCAll:             cfg.Locale,
		LocaleValid:       true,
		UTCOffsetExpected: &expectedOff,
		UTCOffsetActual:   &expectedOff,
		UTCOffsetSystem:   &expectedOff,
	}
	if issue := linuxGuestSettingsMismatch(good, cfg); issue != "" {
		t.Fatalf("clean timezone/locale rejected: %s", issue)
	}

	staleSystem := good
	staleSystem.UTCOffsetSystem = &wrongOff
	if issue := linuxGuestSettingsMismatch(staleSystem, cfg); !strings.Contains(issue, "UTC 偏移") {
		t.Fatalf("stale /etc/localtime offset accepted: %q", issue)
	}

	badSymlink := guestObservation{
		TZ:              cfg.Timezone,
		SystemTimezone:  cfg.Timezone,
		Lang:            cfg.Locale,
		LCAll:           cfg.Locale,
		LocaleValid:     true,
		LocaltimeTarget: "/usr/share/zoneinfo/Asia/Shanghai",
	}
	if issue := linuxGuestSettingsMismatch(badSymlink, cfg); !strings.Contains(issue, "/etc/localtime") {
		t.Fatalf("mismatched localtime target accepted: %q", issue)
	}

	invalidLocale := good
	invalidLocale.LocaleValid = false
	if issue := linuxGuestSettingsMismatch(invalidLocale, cfg); !strings.Contains(issue, "系统语言环境") {
		t.Fatalf("invalid locale accepted: %q", issue)
	}
}
