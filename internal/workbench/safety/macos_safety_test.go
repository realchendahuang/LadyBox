package safety

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMacOSIPv6LinkAndSettingsChecks(t *testing.T) {
	before := cage.GateStatus{Mode: cage.GateChecking, RunID: "r1", CheckID: "c1", PolicyVerified: true}
	after := cage.GateStatus{Mode: cage.GateChecking, RunID: "r1", CheckID: "c1", PolicyVerified: true, IPv6LinkProbeCheck: "c1"}
	base := guestObservation{
		IPv6UnscopedAbsent:     true,
		IPv6LinkSent:           true,
		IPv6LinkInterfaceValid: true,
		IPv6DefaultRoutes:      1,
		IPv6Unbound:            core.MacIPv6Probe{Result: "no-route"},
		IPv6Scoped: []core.MacIPv6Probe{
			{Name: "utun4", Result: "timeout", BoundIndex: 4, RouteVerified: true},
		},
	}
	if !macOSIPv6LinkVerified(base, before, after) {
		t.Fatal("valid macOS IPv6 link probe rejected")
	}
	badCheck := after
	badCheck.IPv6LinkProbeCheck = "old-check"
	if macOSIPv6LinkVerified(base, before, badCheck) {
		t.Fatal("stale IPv6LinkProbeCheck accepted")
	}
	badIf := base
	badIf.IPv6Scoped = []core.MacIPv6Probe{{Name: "en0", Result: "timeout", BoundIndex: 1, RouteVerified: true}}
	if macOSIPv6LinkVerified(badIf, before, after) {
		t.Fatal("non-utun scoped interface accepted")
	}

	h := newSafetyHarness(t)
	h.rt.macProfile = &guestos.MacOSProfile{User: "work"}
	cfg := cage.Config{Timezone: "Etc/UTC", Locale: "en_US.UTF-8", BrowserLanguage: "en-US"}
	if !h.svc.GuestSettingsOK(core.MacOSGuestObservation{
		TZ:             "UTC",
		SystemTimezone: "GMT",
		ProcessLocale:  "en_US.UTF-8",
		SystemLocale:   "en-US",
		SystemLanguage: "en_US",
	}, cfg) {
		t.Fatal("valid macOS timezone/locale alias rejected")
	}
	if issue := h.svc.browserSettingsIssue(browserObservation{
		Platform:         "MacIntel",
		Timezone:         "UTC",
		ExpectedTimezone: "UTC",
		Language:         "en-US",
	}, cfg); issue != "" {
		t.Fatalf("valid macOS browser settings rejected: %s", issue)
	}
	if issue := h.svc.browserSettingsIssue(browserObservation{
		Platform:         "Linux x86_64",
		Timezone:         "UTC",
		ExpectedTimezone: "UTC",
		Language:         "en-US",
	}, cfg); issue == "" {
		t.Fatal("non-Mac browser platform accepted on macOS guest")
	}
}

func TestBindMacOSExitPolicyHTTPFlow(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.macProfile = &guestos.MacOSProfile{User: "work"}
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	cfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	candidate := macOSStaticCandidate(cfg, gate.Status().RunID, "8.8.8.8",
		core.NetworkObservation{Status: 200, IP: "8.8.8.8"},
		core.NetworkObservation{Status: 200, IP: "8.8.8.8"},
	)
	if candidate == nil {
		t.Fatal("expected static candidate")
	}
	h.svc.mu.Lock()
	h.svc.macOSExitCandidate = candidate
	h.svc.mu.Unlock()

	if w := h.request("POST", "/api/macos/exit-policy", h.origin, `{"ip":"9.9.9.9"}`, true); w.Code != http.StatusConflict {
		t.Fatalf("mismatched exit IP accepted: %d", w.Code)
	}
	h.proxy.probeLocation = func(context.Context, cage.Config) (core.Location, error) {
		return core.Location{IP: "8.8.8.8", CountryCode: "US", Timezone: "America/Los_Angeles"}, nil
	}
	w := h.request("POST", "/api/macos/exit-policy", h.origin, `{"ip":"8.8.8.8"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("bindMacOSExit failed: %d %s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		job := h.jobs.Snapshot()
		if !job.Running {
			if job.Error != "" {
				t.Fatalf("bind job failed: %s", job.Error)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("bind job timed out")
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.proxy.mu.Lock()
	savedLen := len(h.proxy.savedConfigs)
	var savedPolicy cage.ExitPolicy
	if savedLen > 0 {
		savedPolicy = h.proxy.savedConfigs[0].ExitPolicy
	}
	h.proxy.mu.Unlock()
	if savedLen != 1 || savedPolicy.Mode != "static" || savedPolicy.IP != "8.8.8.8" {
		t.Fatalf("static exit policy was not saved: len=%d policy=%+v", savedLen, savedPolicy)
	}
	if gate.Status().Mode != cage.GateClosed || h.svc.SafetySnapshot().MacOSExitCandidate != nil {
		t.Fatalf("gate not closed or candidate not cleared after static bind: mode=%s snap=%+v", gate.Status().Mode, h.svc.SafetySnapshot())
	}
}
