package env

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/appupdate"
	"github.com/sylvinus/agent-vm/internal/version"
)

func TestAboutUsesLocalBuildAndAuthenticatedUpdateEgress(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	h := newTestHarness(t)
	if got := h.req("GET", "/api/client/about", "", "", false, false).Code; got != 401 {
		t.Fatalf("unauthenticated: %d", got)
	}
	if got := h.req("POST", "/api/client/about", "https://untrusted.example", "{}", true, false).Code; got != 403 {
		t.Fatalf("origin: %d", got)
	}
	w := h.req("GET", "/api/client/about", "", "", true, false)
	var build appupdate.AboutBuild
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &build) != nil || build.Version != version.Version || build.UpdateChannel == "" {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	// The desktop gateway uses a separate configuration; ensure that the local
	// app's update profile is used instead of the gateway or selected workload.
	h.svc.appUpdateConfigPath = filepath.Join(t.TempDir(), "not-configured.json")
	if got := h.req("PUT", "/api/client/about", "https://untrusted.example", `{"updateChannel":"prerelease"}`, true, false).Code; got != 403 {
		t.Fatalf("PUT origin: %d", got)
	}
	if got := h.req("PUT", "/api/client/about", h.svc.origin, `{"updateChannel":"nightly"}`, true, false).Code; got != 400 {
		t.Fatalf("PUT invalid channel: %d", got)
	}
	w = h.req("PUT", "/api/client/about", h.svc.origin, `{"updateChannel":"prerelease"}`, true, false)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &build) != nil || build.UpdateChannel != "prerelease" {
		t.Fatalf("PUT prerelease: %d %s", w.Code, w.Body.String())
	}
	w = h.req("GET", "/api/client/about", "", "", true, false)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &build) != nil || build.UpdateChannel != "prerelease" {
		t.Fatalf("GET after PUT: %d %s", w.Code, w.Body.String())
	}
	w = h.req("POST", "/api/client/about", h.svc.origin, "{}", true, false)
	var check appupdate.AboutCheck
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &check) != nil {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if check.Source.Status != "failed" || check.Release.Status != "failed" || check.UpdateChannel != "prerelease" {
		t.Fatalf("%+v", check)
	}
	if strings.Contains(w.Body.String(), "secret") {
		t.Fatal("credentials leaked")
	}
}
