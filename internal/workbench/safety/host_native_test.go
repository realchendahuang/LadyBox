package safety

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestBrowserSettingsMismatchHostNative(t *testing.T) {
	cfg := cage.Config{
		Timezone:        "America/Los_Angeles",
		BrowserLanguage: "en-US",
	}

	// Clean host-native macOS observation passes all checks.
	good := browserObservation{
		Mode:                "host-native",
		Timezone:            "America/Los_Angeles",
		ExpectedTimezone:    "America/Los_Angeles",
		Language:            "en-US",
		Platform:            "MacIntel",
		ProxyEnforced:       boolPtr(true),
		DNSLocalBlocked:     boolPtr(true),
		WebRTCPolicy:        "disable_non_proxied_udp",
		QUICDisabled:        boolPtr(true),
		UserAgentDataBrands: []string{"Chromium", "Not-A.Brand"},
		Device: &DeviceObservation{
			WorkerTimezone:   "America/Los_Angeles",
			ClientHintBrands: []string{"Chromium", "Not-A.Brand"},
		},
	}
	if issue := browserSettingsMismatch(good, cfg); issue != "" {
		t.Fatalf("clean host-native observation failed: %s", issue)
	}

	// Each anti-leak / anti-ban regression must fail explicitly.
	cases := []struct {
		name   string
		mutate func(*browserObservation)
		want   string
	}{
		{"wrong_platform", func(v *browserObservation) { v.Platform = "Win32" }, "系统标识不一致"},
		{"proxy_not_enforced", func(v *browserObservation) { v.ProxyEnforced = boolPtr(false) }, "本地防泄露代理"},
		{"dns_local_not_blocked", func(v *browserObservation) { v.DNSLocalBlocked = boolPtr(false) }, "本地 DNS"},
		{"bad_webrtc_policy", func(v *browserObservation) { v.WebRTCPolicy = "default" }, "WebRTC"},
		{"quic_enabled", func(v *browserObservation) { v.QUICDisabled = boolPtr(false) }, "QUIC"},
		{"electron_brand", func(v *browserObservation) { v.UserAgentDataBrands = []string{"Electron", "Chromium"} }, "Electron"},
		{"worker_tz_drift", func(v *browserObservation) { v.Device.WorkerTimezone = "Asia/Shanghai" }, "Worker 时区"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cp := good
			devCopy := *good.Device
			cp.Device = &devCopy
			tc.mutate(&cp)
			issue := browserSettingsMismatch(cp, cfg)
			if issue == "" || !strings.Contains(issue, tc.want) {
				t.Fatalf("case %s: issue = %q, want substring %q", tc.name, issue, tc.want)
			}
		})
	}
}

func TestEvaluateDeviceForModeHostNativeMetalAndBrands(t *testing.T) {
	prof := &guestprofile.Profile{Hostname: "devbox", Username: "devuser"}
	nativeTrue := true
	obs := &DeviceObservation{
		UserAgent:           "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
		Language:            "en-US",
		Platform:            "MacIntel",
		Timezone:            "America/Los_Angeles",
		ScreenWidth:         1728,
		ScreenHeight:        1117,
		InnerWidth:          1200,
		InnerHeight:         900,
		OuterWidth:          1440,
		OuterHeight:         960,
		DevicePixelRatio:    2,
		HardwareConcurrency: 12,
		WebGLVendor:         "Google Inc. (Apple)",
		WebGLRenderer:       "ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, Unspecified Version)",
		WebDriver:           false,
		WebDriverNative:     &nativeTrue,
		WorkerTimezone:      "America/Los_Angeles",
		ClientHintBrands:    []string{"Google Chrome", "Chromium"},
	}
	items, class := evaluateDeviceForMode(prof, obs, true)
	if class != "hardware-or-driver" {
		t.Fatalf("Metal GPU renderer class = %q, want hardware-or-driver", class)
	}
	for _, it := range items {
		if it.Status != "passed" {
			t.Fatalf("expected all clean host-native device checks to pass, got %+v", it)
		}
	}

	// Leaked Electron brand must fail.
	obs.ClientHintBrands = []string{"Electron", "Chromium"}
	items, _ = evaluateDeviceForMode(prof, obs, true)
	foundFail := false
	for _, it := range items {
		if it.ID == "browser-brand" && it.Status == "failed" {
			foundFail = true
		}
	}
	if !foundFail {
		t.Fatalf("expected browser-brand=failed when Electron leaks, got %+v", items)
	}
}

type fakeHostBrowserController struct {
	core.BrowserController
	hostNative bool
}

func (f *fakeHostBrowserController) IsHostBrowserMode() bool                          { return f.hostNative }
func (f *fakeHostBrowserController) BrowserMode() string                              { return "host-native" }
func (f *fakeHostBrowserController) SetHostBrowser(string, string, string) error      { return nil }
func (f *fakeHostBrowserController) PushRuntimePolicy(context.Context) error          { return nil }
func (f *fakeHostBrowserController) SwitchHostAccount(context.Context, string) error  { return nil }
func (f *fakeHostBrowserController) CleanupHostAccount(context.Context, string) error { return nil }
func (f *fakeHostBrowserController) SyncGuestOpenReverseBridge(context.Context) error { return nil }
func (f *fakeHostBrowserController) ClearGuestOpenReverseBridge(context.Context)      {}
func (f *fakeHostBrowserController) CloseActiveProxyConnections()                     {}

func TestArmorReportHostNativeAutoCreditsB4(t *testing.T) {
	svc := New(Deps{
		Browser: &fakeHostBrowserController{hostNative: true},
	})
	defer func() { _ = svc.Close() }()

	report := svc.BuildArmorReport(context.Background())
	var b4 *ArmorModule
	for i := range report.UpgradeModules {
		if report.UpgradeModules[i].ID == "display_hardware" {
			b4 = &report.UpgradeModules[i]
			break
		}
	}
	if b4 == nil {
		t.Fatal("missing display_hardware (B4) armor module")
	}
	if b4.EarnedPoints != 4 || b4.MaxPoints != 4 || b4.Status != "active" {
		t.Fatalf("host-native B4 = %d/%d (%s), want 4/4 (active)", b4.EarnedPoints, b4.MaxPoints, b4.Status)
	}
	if b4.ApplyAction != "" {
		t.Fatalf("host-native B4 must not expose ApplyAction, got %q", b4.ApplyAction)
	}
}

type fakeRPCGuest struct {
	*fakeGuest
	rpcFn func(ctx context.Context, method string, params, result any) error
}

func (f *fakeRPCGuest) CallGuestRPC(ctx context.Context, method string, params, result any) error {
	return f.rpcFn(ctx, method, params, result)
}

func TestDeviceCheckFallsBackWhenLegacyRPCReturnsRoot(t *testing.T) {
	h := newSafetyHarness(t)
	h.auth.trustedView.Store(true)
	h.rt.vmRunning.Store(true)

	p, err := guestprofile.Create(h.rt.profile, guestprofile.Options{})
	if err != nil {
		t.Fatalf("create test profile: %v", err)
	}
	if p.Username == "root" {
		t.Fatalf("expected non-root test profile username")
	}

	fallbackCalled := false
	h.guest.guestFn = func(context.Context, string) ([]byte, error) {
		fallbackCalled = true
		return json.Marshal(DeviceSystemObservation{
			Hostname: p.Hostname,
			Username: p.Username,
			Home:     p.WorkHomePath(),
		})
	}
	h.svc.deps.Guest = &fakeRPCGuest{
		fakeGuest: h.guest,
		rpcFn: func(_ context.Context, method string, _ any, result any) error {
			if method != "device.system" {
				return nil
			}
			raw, _ := json.Marshal(DeviceSystemObservation{
				Hostname: p.Hostname,
				Username: "root",
				Home:     "/root",
			})
			return json.Unmarshal(raw, result)
		},
	}
	h.guestAPI.handler = func(context.Context, string, string, []byte) ([]byte, error) {
		return json.Marshal(browserObservation{
			Mode:     "host-native",
			Timezone: cage.DefaultConfig().Timezone,
			Language: cage.DefaultConfig().BrowserLanguage,
			Platform: "MacIntel",
			Device: &DeviceObservation{
				UserAgent:        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
				Language:         "en-US",
				Platform:         "MacIntel",
				Timezone:         cage.DefaultConfig().Timezone,
				ScreenWidth:      1728,
				ScreenHeight:     1117,
				InnerWidth:       1200,
				InnerHeight:      900,
				DevicePixelRatio: 2,
				WebGLVendor:      "Google Inc. (Apple)",
				WebGLRenderer:    "ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro)",
			},
		})
	}

	w := h.request("POST", "/api/environment/device-check", h.origin, `{"target":"browser"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("device-check failed: %d %s", w.Code, w.Body.String())
	}
	if !fallbackCalled {
		t.Fatal("expected fallback to Guest(deviceSystemProbe) when device.system RPC returned root")
	}
	var report DeviceCheckReport
	if err := json.Unmarshal(w.Body.Bytes(), &report); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if report.System == nil || report.System.Username != p.Username || report.System.Home != p.WorkHomePath() {
		t.Fatalf("unexpected report.System: %+v, want username=%q home=%q", report.System, p.Username, p.WorkHomePath())
	}
	for _, wantID := range []string{"hostname", "username", "home"} {
		found := false
		for _, chk := range report.Checks {
			if chk.ID == wantID {
				found = true
				if chk.Status != "passed" {
					t.Fatalf("check %s status=%q (evidence=%q), want passed", wantID, chk.Status, chk.Evidence)
				}
			}
		}
		if !found {
			t.Fatalf("missing check %q in %+v", wantID, report.Checks)
		}
	}
}

func TestBrowserSettingsMismatchLinuxGuestWebRTCQUICAndWebDriver(t *testing.T) {
	cfg := cage.Config{
		Timezone:        "Asia/Tokyo",
		BrowserLanguage: "ja-JP",
	}
	clean := browserObservation{
		Timezone:         "Asia/Tokyo",
		ExpectedTimezone: "Asia/Tokyo",
		Language:         "ja-JP",
		Platform:         "Linux aarch64",
		WebDriver:        boolPtr(false),
		WebRTCPolicy:     "disable_non_proxied_udp",
		QUICDisabled:     boolPtr(true),
		Device: &DeviceObservation{
			WorkerTimezone: "Asia/Tokyo",
		},
	}
	if issue := browserSettingsMismatch(clean, cfg); issue != "" {
		t.Fatalf("clean Linux guest observation failed: %s", issue)
	}

	for _, tc := range []struct {
		name   string
		mutate func(*browserObservation)
		want   string
	}{
		{"linux_webrtc_leak", func(v *browserObservation) { v.WebRTCPolicy = "default_public_interface_only" }, "WebRTC"},
		{"linux_quic_leak", func(v *browserObservation) { v.QUICDisabled = boolPtr(false) }, "QUIC"},
		{"linux_webdriver_true", func(v *browserObservation) { v.WebDriver = boolPtr(true) }, "自动化标记"},
		{"linux_worker_tz_drift", func(v *browserObservation) { v.Device.WorkerTimezone = "UTC" }, "Worker 时区"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cp := clean
			dev := *clean.Device
			cp.Device = &dev
			tc.mutate(&cp)
			if issue := browserSettingsMismatch(cp, cfg); !strings.Contains(issue, tc.want) {
				t.Fatalf("%s: issue = %q, want %q", tc.name, issue, tc.want)
			}
		})
	}
}
