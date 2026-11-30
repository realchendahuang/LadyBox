package env

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestGuestConnectionRequiresSuccessfulMatchingManifest(t *testing.T) {
	req := cage.RequiredGuestManifest()
	credsLine, err := json.Marshal(core.GuestCredentials{
		Token:        "secret-token",
		DisplayScale: 2,
		DynamicScale: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	reqLine, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	badRevLine, err := json.Marshal(cage.GuestManifest{
		Protocol:   req.Protocol,
		Revision:   "outdated-revision",
		AppVersion: req.AppVersion,
	})
	if err != nil {
		t.Fatal(err)
	}
	badProtoLine, err := json.Marshal(cage.GuestManifest{
		Protocol:   req.Protocol + 1,
		Revision:   req.Revision,
		AppVersion: req.AppVersion,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		raw  []byte
	}{
		{name: "missing manifest", raw: append(append([]byte{}, credsLine...), []byte("\nvnc-pass\nnull")...)},
		{name: "mismatched revision", raw: append(append(append([]byte{}, credsLine...), []byte("\nvnc-pass\n")...), badRevLine...)},
		{name: "mismatched protocol", raw: append(append(append([]byte{}, credsLine...), []byte("\nvnc-pass\n")...), badProtoLine...)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := parseGuestConnection(tc.raw)
			if !errors.Is(err, core.ErrGuestUpdateRequired) {
				t.Fatalf("parseGuestConnection err = %v, want %v", err, core.ErrGuestUpdateRequired)
			}
		})
	}

	okRaw := append(append(append([]byte{}, credsLine...), []byte("\nvnc-pass\n")...), reqLine...)
	creds, manifest, err := parseGuestConnection(okRaw)
	if err != nil {
		t.Fatalf("valid guest connection failed: %v", err)
	}
	if creds.Token != "secret-token" || creds.VNCPassword != "vnc-pass" {
		t.Fatalf("unexpected credentials: %+v", creds)
	}
	if manifest == nil || !manifest.Current() {
		t.Fatalf("expected current manifest, got %+v", manifest)
	}
}

func TestToolsNetworkAllowedHonorsClosingState(t *testing.T) {
	h := newTestHarness(t)
	if !h.svc.ToolsNetworkAllowed() {
		t.Fatal("expected ToolsNetworkAllowed true when open")
	}
	h.svc.SetClosing(true)
	if h.svc.ToolsNetworkAllowed() {
		t.Fatal("expected ToolsNetworkAllowed false when closing")
	}
}

func TestEnvironmentVersionsReportsStoppedComponentsAndProxyTool(t *testing.T) {
	h := newTestHarness(t)
	w := h.req(http.MethodGet, "/api/environment/versions", h.svc.origin, "", true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/environment/versions status = %d: %s", w.Code, w.Body.String())
	}
	var resp EnvironmentVersionsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.VMRunning {
		t.Fatal("expected stopped VM in unit test")
	}
	if resp.Components.Status != "stopped" {
		t.Fatalf("components status = %q, want stopped", resp.Components.Status)
	}
	if _, ok := resp.Tools["proxy"]; !ok {
		t.Fatalf("missing proxy entry in tools: %#v", resp.Tools)
	}
	if resp.ToolsUpdateAllowed {
		t.Fatal("expected ToolsUpdateAllowed false when stopped")
	}
	if resp.ToolsUpdateReason == "" {
		t.Fatal("expected non-empty ToolsUpdateReason when stopped")
	}
}

func TestToolsUpdateEligibilityRequiresManagedProxy(t *testing.T) {
	h := newTestHarness(t)
	// With managed proxy configured (default test harness), running + current + idle is allowed.
	if ok, msg := h.svc.toolsUpdateEligibility(true, false, true, "current"); !ok || msg != "" {
		t.Fatalf("expected allowed with managed proxy, got (%v, %q)", ok, msg)
	}
	// Remove managed proxy to simulate offline / local-provider-only mode.
	removeManagedProxyForOfflineTest(t, h)
	allowed, reason := h.svc.toolsUpdateEligibility(true, false, true, "current")
	if allowed {
		t.Fatal("expected tools update disallowed when no managed proxy is configured")
	}
	if reason != offlineToolsUpdateReason {
		t.Fatalf("reason = %q, want %q", reason, offlineToolsUpdateReason)
	}
	// Verify closing / stopped / update_required / busy each produce clear Chinese reasons.
	for _, tc := range []struct {
		running, busy, open bool
		status              string
	}{
		{true, false, false, "current"},
		{false, false, true, "stopped"},
		{true, false, true, "update_required"},
		{true, true, true, "current"},
	} {
		ok, msg := h.svc.toolsUpdateEligibility(tc.running, tc.busy, tc.open, tc.status)
		if ok || msg == "" {
			t.Fatalf("case %+v = (%v, %q), want (false, non-empty)", tc, ok, msg)
		}
	}
}

func TestEnvironmentVersionRoutesRequireHostSession(t *testing.T) {
	h := newTestHarness(t)
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/environment/versions"},
		{http.MethodPost, "/api/environment/update"},
		{http.MethodPost, "/api/environment/tools"},
	} {
		w := h.req(tc.method, tc.path, h.svc.origin, "", false, false)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s without auth = %d, want 401", tc.method, tc.path, w.Code)
		}
		if tc.method == http.MethodPost {
			wBadOrigin := h.req(tc.method, tc.path, "https://evil.example", "", true, false)
			if wBadOrigin.Code != http.StatusForbidden {
				t.Fatalf("%s %s bad origin = %d, want 403", tc.method, tc.path, wBadOrigin.Code)
			}
		}
	}
}
