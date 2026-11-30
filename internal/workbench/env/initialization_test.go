package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func validSafetyReport(runID, configFingerprint string, now time.Time) *cage.SafetyReport {
	ids := []string{
		"egress_policy", "proxy_transport", "dns_transport", "guest_settings",
		"browser_settings", "filesystem_boundary", "management_boundary",
		"fail_closed", "udp_policy", "ipv6_policy", "exit_consistency",
	}
	checks := make([]cage.SafetyCheck, 0, len(ids))
	for _, id := range ids {
		checks = append(checks, cage.SafetyCheck{
			ID:        id,
			State:     cage.CheckPassed,
			Critical:  true,
			Evidence:  "ok",
			CheckedAt: now,
		})
	}
	return &cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            "report-1",
		RunID:         runID,
		CheckID:       "check-1",
		Configuration: configFingerprint,
		CreatedAt:     now,
		Checks:        checks,
	}
}

func TestInitializationPersistsBeforeDiskCreationAndDoesNotResetExisting(t *testing.T) {
	h := newTestHarness(t)

	w := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"begin"}`, true, true)
	if w.Code != http.StatusOK {
		t.Fatalf("begin initialization = %d: %s", w.Code, w.Body.String())
	}
	raw, err := os.ReadFile(filepath.Join(h.svc.profile, "initialization.json"))
	if err != nil {
		t.Fatal(err)
	}
	var rec initializationRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Version != 1 || rec.Completed {
		t.Fatalf("unexpected begin record: %+v", rec)
	}

	wInstall := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"install"}`, true, true)
	if wInstall.Code != http.StatusOK {
		t.Fatalf("install initialization = %d: %s", wInstall.Code, wInstall.Body.String())
	}

	if err := core.WritePrivate(filepath.Join(h.svc.profile, "initialization.json"), initializationRecord{
		Version:   1,
		Completed: true,
	}); err != nil {
		t.Fatal(err)
	}
	wAfter := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"begin"}`, true, true)
	if wAfter.Code != http.StatusOK {
		t.Fatalf("begin on completed env = %d: %s", wAfter.Code, wAfter.Body.String())
	}
	afterRaw, err := os.ReadFile(filepath.Join(h.svc.profile, "initialization.json"))
	if err != nil {
		t.Fatal(err)
	}
	var afterRec initializationRecord
	if err := json.Unmarshal(afterRaw, &afterRec); err != nil {
		t.Fatal(err)
	}
	if !afterRec.Completed {
		t.Fatal("completed initialization record was reset")
	}
}

func TestInitializationCompletionRequiresReadyGuestAndCurrentNetworkEvidence(t *testing.T) {
	h := newTestHarness(t)

	// Fail when VM is not running / ready.
	wNotReady := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"complete"}`, true, true)
	if wNotReady.Code == http.StatusOK {
		t.Fatalf("expected failure before guest ready, got 200: %s", wNotReady.Body.String())
	}

	// Mark guest ready and running, but supply stale config fingerprint.
	dir := h.svc.InstanceDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(dir, "cage-running.json"), map[string]any{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.mu.Unlock()

	now := time.Now()
	h.safety.PublishGate(cage.GateStatus{
		PolicyVerified: true,
		RunID:          "run-1",
		Configuration:  "stale-fingerprint",
		Mode:           cage.GateOpen,
		Until:          now.Add(time.Hour),
		Report:         validSafetyReport("run-1", "stale-fingerprint", now),
	})
	wStale := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"complete"}`, true, true)
	if wStale.Code == http.StatusOK {
		t.Fatalf("expected stale fingerprint to fail completion, got 200: %s", wStale.Body.String())
	}

	cfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	fp := cfg.Fingerprint()
	h.safety.PublishGate(cage.GateStatus{
		PolicyVerified: true,
		RunID:          "run-1",
		Configuration:  fp,
		Mode:           cage.GateOpen,
		Until:          now.Add(time.Hour),
		Report:         validSafetyReport("run-1", fp, now),
	})
	wOK := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"complete"}`, true, true)
	if wOK.Code != http.StatusOK {
		t.Fatalf("complete with valid ready+evidence = %d: %s", wOK.Code, wOK.Body.String())
	}
	var resp InitializationActionResponse
	if err := json.Unmarshal(wOK.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.Completed {
		t.Fatal("expected Completed true in response")
	}
}

func TestInitializationCompletionAllowsOfflineLocalProviderMode(t *testing.T) {
	h := newTestHarness(t)
	removeManagedProxyForOfflineTest(t, h)

	dir := h.svc.InstanceDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(dir, "cage-running.json"), map[string]any{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.mu.Unlock()

	// Faulty gate must still block completion even in offline mode.
	h.safety.PublishGate(cage.GateStatus{Mode: cage.GateClosed, Fault: true})
	if w := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"complete"}`, true, true); w.Code == http.StatusOK {
		t.Fatalf("expected faulted offline gate to fail completion, got 200: %s", w.Body.String())
	}

	// Fail-closed offline gate allows completing initialization cleanly.
	h.safety.PublishGate(cage.GateStatus{Mode: cage.GateClosed, Reason: offlineNoProxyReason})
	wOK := h.req(http.MethodPost, "/api/environment/initialization", h.svc.origin, `{"action":"complete"}`, true, true)
	if wOK.Code != http.StatusOK {
		t.Fatalf("expected offline completion 200, got %d: %s", wOK.Code, wOK.Body.String())
	}
	var resp InitializationActionResponse
	if err := json.Unmarshal(wOK.Body.Bytes(), &resp); err != nil || !resp.Completed {
		t.Fatalf("unexpected offline completion response: %s (%v)", wOK.Body.String(), err)
	}
}
