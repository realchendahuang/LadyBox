package safety

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestDeviceCheckEvaluatorsAndHTTPHandler(t *testing.T) {
	obs := &DeviceObservation{
		UserAgent:           "Mozilla/5.0 (X11; Linux x86_64)",
		Language:            "en-US",
		Platform:            "Linux x86_64",
		Timezone:            "America/New_York",
		ScreenWidth:         1920,
		ScreenHeight:        1080,
		InnerWidth:          1440,
		InnerHeight:         900,
		DevicePixelRatio:    1,
		HardwareConcurrency: 4,
		WebGLVendor:         "Google Inc. (NVIDIA)",
		WebGLRenderer:       "ANGLE (NVIDIA, OpenGL)",
		WebDriver:           false,
	}
	items, class := evaluateDevice(nil, obs)
	if class != "hardware-or-driver" || len(items) < 3 {
		t.Fatalf("unexpected device evaluation: class=%s items=%+v", class, items)
	}
	sw := *obs
	sw.WebGLRenderer = "SwiftShader"
	sw.WebDriver = true
	items, class = evaluateDevice(nil, &sw)
	if class != "software-renderer" {
		t.Fatalf("expected software-renderer, got %s", class)
	}
	foundWD := false
	for _, item := range items {
		if item.ID == "browser-webdriver" && item.Status == "failed" {
			foundWD = true
		}
	}
	if !foundWD {
		t.Fatal("webdriver=true not flagged as failed")
	}

	iso := evaluateHostAndAccountIsolation("/Users/alice", "/Users/alice/work", &DeviceSystemObservation{
		Hostname:     "workbox",
		Username:     "worker",
		Home:         "/home/worker",
		SandboxLeaks: []string{"dmi:QEMU"},
	}, []core.AccountIsolationSummary{
		{ID: "a1", Enabled: true},
		{ID: "a2", Enabled: true},
	})
	var sawLeak, sawWorkspace, sawAccounts bool
	for _, item := range iso {
		switch item.ID {
		case "sandbox-leaks":
			sawLeak = item.Status == "warning"
		case "workspace-path":
			sawWorkspace = item.Status == "warning"
		case "account-exit-isolation":
			sawAccounts = item.Status == "warning"
		}
	}
	if !sawLeak || !sawWorkspace || !sawAccounts {
		t.Fatalf("missing isolation warnings: %+v", iso)
	}

	h := newSafetyHarness(t)
	h.auth.trustedView.Store(false)
	if w := h.request("POST", "/api/environment/device-check", h.origin, `{"target":"browser"}`, true); w.Code != http.StatusForbidden {
		t.Fatalf("untrusted view accepted: %d", w.Code)
	}
	h.auth.trustedView.Store(true)
	if w := h.request("POST", "/api/environment/device-check", h.origin, `{"target":"browser"}`, true); w.Code != http.StatusConflict {
		t.Fatalf("stopped VM accepted: %d", w.Code)
	}

	h.rt.vmRunning.Store(true)
	h.svc.mu.Lock()
	h.svc.location = &core.Location{IP: "1.2.3.4", ASN: "AS16509"}
	h.svc.mu.Unlock()
	h.guest.guestFn = func(context.Context, string) ([]byte, error) {
		return json.Marshal(DeviceSystemObservation{
			Hostname: "work-host",
			Username: "work",
			Home:     "/home/work",
		})
	}
	h.guestAPI.handler = func(context.Context, string, string, []byte) ([]byte, error) {
		return json.Marshal(browserObservation{
			Device:   obs,
			Timezone: cage.DefaultConfig().Timezone,
			Language: cage.DefaultConfig().BrowserLanguage,
			Platform: "Linux x86_64",
		})
	}
	w := h.request("POST", "/api/environment/device-check", h.origin, `{"target":"browser"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("device-check failed: %d %s", w.Code, w.Body.String())
	}
	var report DeviceCheckReport
	if err := json.Unmarshal(w.Body.Bytes(), &report); err != nil || report.RendererClass != "hardware-or-driver" {
		t.Fatalf("unexpected report response: %s (%v)", w.Body.String(), err)
	}
	if !strings.Contains(w.Body.String(), "exit-asn") {
		t.Fatalf("expected exit-asn warning in device-check response: %s", w.Body.String())
	}
	_ = filepath.Join
}

func TestDeviceObservationUnmarshalsNestedBrowserAuditPayload(t *testing.T) {
	// Matches the exact nested schema emitted by internal/cage/device-observation.mjs.
	nestedPayload := `{
		"user_agent": "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
		"platform": "Linux aarch64",
		"language": "en-US",
		"timezone": "America/New_York",
		"hardware_concurrency": 4,
		"webdriver": false,
		"webdriver_native": true,
		"client_hints": {
			"brands": [{"brand": "Chromium", "version": "136"}, {"brand": "Not.A/Brand", "version": "99"}],
			"platform": "Linux",
			"mobile": false
		},
		"screen": {"width": 1920, "height": 1080, "avail_width": 1920, "avail_height": 1080, "color_depth": 24, "pixel_ratio": 2},
		"viewport": {"width": 1920, "height": 1080, "outer_width": 1920, "outer_height": 1080},
		"worker": {"state": "observed", "timezone": "UTC", "language": "en-US"},
		"canvas": {"state": "blocked"},
		"webgl": {"state": "passed", "api": "webgl2", "vendor": "Google Inc. (Google)", "renderer": "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))"}
	}`
	var obs DeviceObservation
	if err := json.Unmarshal([]byte(nestedPayload), &obs); err != nil {
		t.Fatalf("unmarshal nested payload failed: %v", err)
	}
	if !obs.valid() {
		t.Fatalf("nested observation rejected as invalid: %+v", obs)
	}
	items, class := evaluateDevice(nil, &obs)
	if class != "software-renderer" {
		t.Fatalf("expected software-renderer for SwiftShader, got %q", class)
	}
	wantStatuses := map[string]string{
		"browser-webgl":              "warning",
		"browser-viewport":           "warning",
		"browser-canvas":             "warning",
		"browser-worker-consistency": "failed",
		"browser-brand":              "warning",
	}
	for id, want := range wantStatuses {
		found := false
		for _, item := range items {
			if item.ID == id {
				found = true
				if item.Status != want {
					t.Fatalf("check %s status=%q, want %q (evidence=%s)", id, item.Status, want, item.Evidence)
				}
			}
		}
		if !found {
			t.Fatalf("missing expected check %q in %+v", id, items)
		}
	}
}
