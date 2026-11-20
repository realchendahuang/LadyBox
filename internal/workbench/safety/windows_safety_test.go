package safety

import (
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestWindowsObservationDecodingAndSettingsMatching(t *testing.T) {
	if _, err := decodeWindowsObservation([]byte(`{"error":"safety_probe_failed","stage":"dns"}`)); err == nil || !strings.Contains(err.Error(), "公共 DNS 约束") {
		t.Fatalf("unexpected stage error formatting: %v", err)
	}
	if _, err := decodeWindowsObservation([]byte(`{"tz":"UTC","system_timezone":"UTC","process_locale":"en-US","system_locale":"en-US","locale_valid":true} trailing`)); err == nil {
		t.Fatal("trailing JSON accepted")
	}
	obs, err := decodeWindowsObservation([]byte(`{"tz":"Etc/UTC","system_timezone":"GMT","process_locale":"en-US","system_locale":"en-US","locale_valid":true}`))
	if err != nil {
		t.Fatalf("valid Windows observation rejected: %v", err)
	}
	cfg := cage.Config{Timezone: "UTC", Locale: "en_US.UTF-8", BrowserLanguage: "en-US"}
	if !windowsGuestSettingsMatch(obs, cfg) {
		t.Fatal("matching Windows settings rejected")
	}
	settingsPayload := windowsSettingsInput(cfg)
	if settingsPayload["action"] != "apply" || settingsPayload["timezone"] != "UTC" {
		t.Fatalf("unexpected settings payload: %+v", settingsPayload)
	}

	ptr := func(v int) *int { return &v }
	ev := &windowsRemoteEvidence{
		TokenVerified:  true,
		PolicyVerified: true,
		TCP:            map[string]int{"public": 10013, "dns": 10013, "dot": 10013},
		UDP4:           ptr(10013),
		SystemDNS:      ptr(11001),
	}
	if !remoteWindowsDenied(ev, "public") || remoteWindowsDenied(ev, "missing") {
		t.Fatal("remoteWindowsDenied check bug")
	}
	if !remoteWindowsDNSBlocked(guestObservation{Remote: ev}) {
		t.Fatal("valid remote Windows DNS block rejected")
	}
	h := newSafetyHarness(t)
	if h.svc.SafetySnapshot().WindowsNetworkRunning {
		t.Fatal("WindowsNetworkRunning unexpectedly true before StartWindowsNetwork")
	}
}
