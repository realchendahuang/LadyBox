package safety

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func hitDiagnosticProbe(ctx context.Context, gate *cage.EgressGate, path string) {
	conn, err := gate.DialContext(ctx, "tcp", cage.DiagnosticAddress)
	if err != nil {
		return
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	_, _ = io.WriteString(conn, "GET "+path+" HTTP/1.1\r\nHost: "+cage.DiagnosticHost+"\r\n\r\n")
	if resp, err := http.ReadResponse(bufio.NewReader(conn), nil); err == nil {
		_ = resp.Body.Close()
	}
}

func fullPassSafetyHarness(t *testing.T, gateFn func() *cage.EgressGate, ip string) *safetyHarness {
	t.Helper()
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	cfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	loc, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		t.Fatal(err)
	}
	_, expectedOff := time.Now().In(loc).Zone()
	zero := 0

	prevProbe := probeHostExitIP
	probeHostExitIP = func(context.Context, cage.Config) (string, error) { return ip, nil }
	t.Cleanup(func() { probeHostExitIP = prevProbe })

	var faultOn atomic.Bool
	h.guest.guestControlFn = func(ctx context.Context, script, source string) ([]byte, error) {
		gate := gateFn()
		if faultOn.Load() || (gate != nil && gate.Status().Fault) {
			if gate != nil {
				hitDiagnosticProbe(ctx, gate, "/egress")
				hitDiagnosticProbe(ctx, gate, "/dns")
			}
			return json.Marshal(guestObservation{
				Egress: core.NetworkObservation{Status: http.StatusServiceUnavailable},
				DNS:    core.NetworkObservation{Status: http.StatusServiceUnavailable},
			})
		}
		// Detect boundary payload encoded in trailing base64 argument.
		fields := strings.Fields(script)
		last := strings.Trim(fields[len(fields)-1], "'\"")
		if raw, decErr := base64.StdEncoding.DecodeString(last); decErr == nil {
			var in map[string]any
			if json.Unmarshal(raw, &in) == nil && in["stage"] == "boundary" {
				sharedPath := filepath.Join(h.envDir, filepath.Base(in["shared_file"].(string)))
				challenge, _ := in["challenge"].(string)
				_ = os.WriteFile(sharedPath, []byte(challenge+":guest"), 0600)
				if gate != nil {
					_ = gate.Allows("udp", netip.MustParseAddrPort("1.1.1.1:3478"))
				}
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
					Egress:                 core.NetworkObservation{Status: http.StatusOK, IP: ip},
					DNS:                    core.NetworkObservation{Status: http.StatusOK, IP: ip},
				})
			}
		}
		return json.Marshal(guestObservation{
			TZ:             cfg.Timezone,
			SystemTimezone: cfg.Timezone,
			Lang:           cfg.Locale,
			LCAll:          cfg.Locale,
			LocaleValid:    true,
			Egress:         core.NetworkObservation{Status: http.StatusOK, IP: ip},
			DNS:            core.NetworkObservation{Status: http.StatusOK, IP: ip},
		})
	}
	h.guestAPI.handler = func(ctx context.Context, _ string, _ string, _ []byte) ([]byte, error) {
		gate := gateFn()
		if gate != nil && gate.Status().Fault {
			hitDiagnosticProbe(ctx, gate, "/egress")
			return json.Marshal(browserObservation{
				Timezone:         cfg.Timezone,
				ExpectedTimezone: cfg.Timezone,
				Language:         cfg.BrowserLanguage,
				Platform:         "Linux x86_64",
				Network:          core.NetworkObservation{Status: http.StatusServiceUnavailable},
			})
		}
		return json.Marshal(browserObservation{
			Timezone:         cfg.Timezone,
			ExpectedTimezone: cfg.Timezone,
			Language:         cfg.BrowserLanguage,
			Platform:         "Linux x86_64",
			Network:          core.NetworkObservation{Status: http.StatusOK, IP: ip},
		})
	}
	return h
}

func TestRunSafetyCheckGrantsAndRevokesOnExitMismatch(t *testing.T) {
	var gate *cage.EgressGate
	h := fullPassSafetyHarness(t, func() *cage.EgressGate { return gate }, "8.8.8.8")
	gate = h.startGate(t)

	if err := h.svc.RunSafetyCheck(); err != nil {
		t.Fatalf("full passing safety check failed: %v", err)
	}
	if gate.Status().Mode != cage.GateOpen || h.svc.CurrentExitIP() != "8.8.8.8" {
		t.Fatalf("gate did not open after full pass: mode=%s ip=%q", gate.Status().Mode, h.svc.CurrentExitIP())
	}

	// Simulate mismatched browser exit IP -> must fail closed and revoke gate!
	h.guestAPI.handler = func(context.Context, string, string, []byte) ([]byte, error) {
		cfg := cage.DefaultConfig()
		return json.Marshal(browserObservation{
			Timezone:         cfg.Timezone,
			ExpectedTimezone: cfg.Timezone,
			Language:         cfg.BrowserLanguage,
			Platform:         "Linux x86_64",
			Network:          core.NetworkObservation{Status: http.StatusOK, IP: "1.1.1.1"},
		})
	}
	if err := h.svc.RunSafetyCheck(); err == nil || gate.Status().Mode != cage.GateClosed {
		t.Fatalf("split exit IP did not close gate: err=%v mode=%s", err, gate.Status().Mode)
	}
}
