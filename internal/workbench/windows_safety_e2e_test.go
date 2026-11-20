package workbench

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Uses a supplied private QA profile and its actual selected proxy. Every
// critical check and the grant are produced by the shipped HTTP job handler.
func TestWindowsGuestSafetyWorkbench(t *testing.T) {
	profile, executable := os.Getenv("CAGE_WINDOWS_GUEST_QA_PROFILE"), os.Getenv("CAGE_WINDOWS_GUEST_QA_EXECUTABLE")
	if runtime.GOOS != "windows" || profile == "" || executable == "" {
		t.Skip("requires an isolated paired Windows profile and current Cage executable")
	}
	binding, err := guestos.LoadWindowsProfile(profile)
	if err != nil || binding == nil || binding.NetworkPairingFile == "" {
		t.Fatal("paired packet-network profile unavailable")
	}
	s := newServer(serverOptions{
		profile:      profile,
		configPath:   filepath.Join(profile, "config.json"),
		exe:          executable,
		origin:       "http://localhost:17777",
		token:        strings.Repeat("a", 64),
		session:      strings.Repeat("b", 64),
		windowsGuest: binding,
	})
	t.Cleanup(func() { _ = s.Close() })
	s.envSvc.SetPreferences(core.Preferences{Workspace: s.envSvc.EnvironmentDir(), Keyboard: "windows"})
	s.envSvc.LifetimeContext()
	defer s.envSvc.LifeCancel()
	defer s.browserSvc.CloseWindowsBrowser()
	defer s.safetySvc.CloseWindowsNetwork()
	defer s.projectsSvc.CloseProjectShares()
	if err = host.EnsurePrivateDir(s.envSvc.EnvironmentDir()); err != nil {
		t.Fatal(err)
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err = cfg.RequireManagedProxy(profile); err != nil {
		t.Fatal("QA managed proxy configuration is not internally consistent")
	}
	ctx, cancel := context.WithTimeout(s.envSvc.LifetimeContext(), 15*time.Second)
	err = s.safetySvc.ApplyWindowsGuestSettings(ctx, cfg)
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(s.handler())
	defer server.Close()
	s.setOrigin(server.URL)
	request, _ := http.NewRequest("POST", server.URL+"/api/safety/check", strings.NewReader("{}"))
	request.Header.Set("Origin", server.URL)
	request.Header.Set("Content-Type", "application/json")
	request.AddCookie(&http.Cookie{Name: s.cookieName(), Value: s.session})
	request.AddCookie(&http.Cookie{Name: s.cookieName() + "-desktop", Value: core.TrustedViewProof(s.token)})
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var job Job
	err = json.NewDecoder(response.Body).Decode(&job)
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || job.ID == "" {
		t.Fatal("real safety job was not admitted")
	}
	deadline := time.Now().Add(190 * time.Second)
	for s.envSvc.Snapshot().Running && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	job = s.envSvc.Snapshot()
	if job.Running {
		s.envSvc.CancelRunningJob()
		t.Fatal("real safety job timed out")
	}
	snap := s.safetySvc.SafetySnapshot()
	report, gate := snap.Report, snap.Gate
	if report == nil {
		t.Fatalf("real checks produced no report (job error: %s)", job.Error)
	}
	for _, check := range report.Checks {
		t.Logf("actual check %s: %s", check.ID, check.State)
	}
	if job.Error != "" || gate == nil || gate.Mode != cage.GateOpen || gate.Report == nil {
		t.Fatalf("real checks did not authorize the gate: %s", job.Error)
	}
	if err = report.Authorizes(gate.RunID, cfg.Fingerprint(), time.Now()); err != nil {
		t.Fatal(err)
	}
	t.Log("Actual Windows workbench safety report authorized the selected proxy; no fabricated check or grant was used")
	// An explicit QA-only window permits normal evaluation activation while the
	// real controller continues lease supervision. It is never an open bypass.
	if os.Getenv("CAGE_WINDOWS_GUEST_QA_ACTIVATION_WINDOW") == "1" {
		t.Log("Actual gate open; 45-second supervised QA activation window started")
		until := time.Now().Add(45 * time.Second)
		for time.Now().Before(until) {
			s.safetySvc.MonitorSafety()
			time.Sleep(time.Second)
		}
	}
}
