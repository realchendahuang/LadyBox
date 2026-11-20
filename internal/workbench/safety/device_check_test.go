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
			Hostname:         "work-host",
			Username:         "work",
			Home:             "/home/work",
			AudioDescription: "Analog Stereo",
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

	h.desktop.deviceState = &core.DesktopStatusSummary{Installed: true, Running: true, Version: "1.2.3"}
	dw := h.request("POST", "/api/environment/device-check", h.origin, `{"target":"desktop"}`, true)
	if dw.Code != http.StatusOK || !strings.Contains(dw.Body.String(), "desktop-process") {
		t.Fatalf("desktop device-check failed: %d %s", dw.Code, dw.Body.String())
	}
	_ = filepath.Join
}
