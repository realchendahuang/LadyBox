package safety

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMonitorSafetyDoesNotLeakGoroutines(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(false)

	runtime.GC()
	before := runtime.NumGoroutine()
	for range 40 {
		h.svc.MonitorSafety()
	}
	runtime.GC()
	after := runtime.NumGoroutine()
	if after > before+4 {
		t.Fatalf("MonitorSafety leaked goroutines: before=%d after=%d", before, after)
	}
}

func TestUDPPolicyRejectsUndeniedUDPProbe(t *testing.T) {
	var gate *cage.EgressGate
	h := fullPassSafetyHarness(t, func() *cage.EgressGate { return gate }, "8.8.8.8")
	gate = h.startGate(t)

	// Override boundary observation so guest emits UDP probe WITHOUT hitting gate.Allows("udp", ...).
	orig := h.guest.guestControlFn
	h.guest.guestControlFn = func(ctx context.Context, script, source string) ([]byte, error) {
		fields := strings.Fields(script)
		last := strings.Trim(fields[len(fields)-1], "'\"")
		if raw, decErr := base64.StdEncoding.DecodeString(last); decErr == nil {
			var in map[string]any
			if json.Unmarshal(raw, &in) == nil && in["stage"] == "boundary" {
				sharedPath := filepath.Join(h.envDir, filepath.Base(in["shared_file"].(string)))
				challenge, _ := in["challenge"].(string)
				_ = os.WriteFile(sharedPath, []byte(challenge+":guest"), 0600)
				cfg, _ := core.LoadConfig(h.configPath)
				loc, _ := time.LoadLocation(cfg.Timezone)
				_, expectedOff := time.Now().In(loc).Zone()
				zero := 0
				return json.Marshal(guestObservation{
					TZ:                     cfg.Timezone,
					SystemTimezone:         cfg.Timezone,
					Lang:                   cfg.Locale,
					LCAll:                  cfg.Locale,
					LocaleValid:            true,
					UTCOffsetExpected:      &expectedOff,
					UTCOffsetActual:        &expectedOff,
					UTCOffsetSystem:        &expectedOff,
					PrivateFile:            "unreachable",
					SharedFile:             true,
					LinkLocalConnected:     boolPtr(false),
					ProxyEndpointConnected: boolPtr(false),
					UDPAttempted:           true,
					DNSUDPAttempted:        true,
					DNSTCPConnected:        boolPtr(false),
					DoTConnected:           boolPtr(false),
					Resolvers:              resolverObservation{Count: intPtr(1), Confined: boolPtr(true)},
					IPv6GlobalAddresses:    &zero,
				})
			}
		}
		return orig(ctx, script, source)
	}

	if err := h.svc.RunSafetyCheck(); err == nil {
		t.Fatal("expected safety check to fail when UDP probe was not observed as denied by gate")
	}
	if gate.Status().Mode != cage.GateClosed {
		t.Fatalf("expected gate closed when udp_policy fails, mode=%s", gate.Status().Mode)
	}
}

func TestIPv6PolicyRequiresSignedLinkProbeWhenAttempted(t *testing.T) {
	h := newSafetyHarness(t)
	zero := 0
	before := cage.GateStatus{CheckID: "chk-1", PolicyVerified: true}
	afterMissing := cage.GateStatus{CheckID: "chk-1", PolicyVerified: true}
	afterVerified := cage.GateStatus{CheckID: "chk-1", PolicyVerified: true, IPv6LinkProbeCheck: "chk-1"}

	obsAttempted := guestObservation{
		IPv6GlobalAddresses:    &zero,
		IPv6DefaultRoutes:      0,
		IPv6LinkProbeAttempted: true,
	}
	if h.svc.ipv6PolicyVerified(obsAttempted, before, afterMissing, true) {
		t.Fatal("ipv6PolicyVerified accepted unverified link probe")
	}
	if !h.svc.ipv6PolicyVerified(obsAttempted, before, afterVerified, true) {
		t.Fatal("ipv6PolicyVerified rejected signed link probe attestation")
	}
	if h.svc.ipv6PolicyVerified(obsAttempted, before, afterVerified, false) {
		t.Fatal("ipv6PolicyVerified accepted bad network layout")
	}
}
