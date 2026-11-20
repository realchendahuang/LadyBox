package safety

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
)

func TestBrowserExitRetryUsesFreshSampleAndKeepsFailureEvidence(t *testing.T) {
	for _, condition := range []string{"recovers", "unavailable", "settings mismatch", "invalid address", "canceled", "fault drill"} {
		t.Run(condition, func(t *testing.T) {
			h := newSafetyHarness(t)
			cfg := cage.DefaultConfig()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var requests atomic.Int32
			h.guestAPI.handler = func(_ context.Context, method, path string, _ []byte) ([]byte, error) {
				if method != http.MethodPost || path != "/audit" {
					t.Errorf("unexpected browser request: %s %s", method, path)
				}
				count := requests.Add(1)
				v := browserObservation{
					Timezone:         cfg.Timezone,
					ExpectedTimezone: cfg.Timezone,
					Language:         cfg.BrowserLanguage,
					Platform:         "Linux x86_64",
					Network:          core.NetworkObservation{Status: 503},
				}
				switch condition {
				case "recovers":
					if count == 2 {
						v.Network = core.NetworkObservation{Status: 200, IP: "8.8.8.8"}
					}
				case "settings mismatch":
					v.Language = "wrong-language"
				case "invalid address":
					v.Network = core.NetworkObservation{Status: 200}
				case "canceled":
					cancel()
				}
				return json.Marshal(v)
			}
			var v browserObservation
			var err error
			if condition == "fault drill" {
				v, err = h.svc.browserObservation(ctx, cfg, true)
			} else {
				v, err = h.svc.browserExitObservation(ctx, cfg)
			}
			wantRequests := int32(1)
			if condition == "recovers" || condition == "unavailable" {
				wantRequests = 2
			}
			if requests.Load() != wantRequests {
				t.Fatalf("requests=%d want=%d", requests.Load(), wantRequests)
			}
			if condition == "canceled" {
				if ctx.Err() == nil || err == nil {
					t.Fatal("canceled check continued", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if condition == "recovers" {
				if v.Network.Status != 200 || v.Network.IP != "8.8.8.8" {
					t.Fatal("retry did not replace the failed sample", v)
				}
			} else if condition == "unavailable" {
				good := core.NetworkObservation{Status: 200, IP: "8.8.8.8"}
				message := proxy.IncompleteExitSamples(good.IP, nil, good, nil, v.Network, nil)
				if !strings.Contains(message, "浏览器：检测通道返回 HTTP 503") {
					t.Fatal("retry concealed the failure", message)
				}
			}
		})
	}
}
