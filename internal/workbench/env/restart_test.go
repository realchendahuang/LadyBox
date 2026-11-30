package env

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestStatusResponseIncludesMountModesAndVirtioFSUpgrade(t *testing.T) {
	h := newTestHarness(t)

	// Empty mount modes / false upgrade flag should be omitted from JSON.
	w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/status failed: %d %s", w.Code, w.Body.String())
	}
	var raw map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if _, exists := raw["project_mount_modes"]; exists {
		t.Fatalf("expected project_mount_modes omitted when empty, got %v", raw["project_mount_modes"])
	}
	if _, exists := raw["virtiofs_upgrade_available"]; exists {
		t.Fatalf("expected virtiofs_upgrade_available omitted when false, got %v", raw["virtiofs_upgrade_available"])
	}

	h.projects.mu.Lock()
	h.projects.mountModes = map[string]string{
		"/tmp/repo-a": "virtiofs",
		"/tmp/repo-b": "sshfs",
	}
	h.projects.virtioFSUpgrade = true
	h.projects.mu.Unlock()

	w = h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/status failed: %d %s", w.Code, w.Body.String())
	}
	var status StatusResponse
	if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if !status.VirtioFSUpgradeAvailable {
		t.Fatal("expected virtiofs_upgrade_available=true in status response")
	}
	if status.ProjectMountModes["/tmp/repo-a"] != "virtiofs" || status.ProjectMountModes["/tmp/repo-b"] != "sshfs" {
		t.Fatalf("unexpected project_mount_modes: %+v", status.ProjectMountModes)
	}
}

func TestRestartEnvironmentRunsStopThenStartAtomically(t *testing.T) {
	h := newTestHarness(t)
	removeManagedProxyForOfflineTest(t, h)
	startOfflineGateForEnvTest(t, h)

	// Mark base image prepared and VM instance present so StopEnvironment invokes `stop --keep-proxy`.
	if err := os.MkdirAll(filepath.Join(h.svc.profile, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.svc.profile, "state", ".agent-vm-base-version"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(h.svc.InstanceDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.svc.InstanceDir(), "lima.yaml"), []byte("mountType: virtiofs\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var cageCalls [][]string
	booted := false
	h.svc.runCageHook = func(args ...string) error {
		cageCalls = append(cageCalls, append([]string(nil), args...))
		if len(args) > 0 && args[0] == "stop" {
			booted = false
		}
		if len(args) > 0 && args[0] == "up" {
			booted = true
		}
		return nil
	}
	h.svc.attachHook = func() error {
		if !booted {
			return errors.New("环境尚未启动")
		}
		return nil
	}

	if got := jobName("restart"); got != "重启环境" {
		t.Fatalf("jobName(restart) = %q, want 重启环境", got)
	}

	w := h.req(http.MethodPost, "/api/restart", h.svc.origin, "", true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/restart failed: %d %s", w.Code, w.Body.String())
	}
	var job Job
	if err := json.Unmarshal(w.Body.Bytes(), &job); err != nil {
		t.Fatal(err)
	}
	if job.Kind != "restart" || !job.Running {
		t.Fatalf("unexpected restart job response: %+v", job)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		snap := h.svc.Snapshot()
		if !snap.Running {
			if snap.Error != "" {
				t.Fatalf("restart job failed: %+v", snap)
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if snap := h.svc.Snapshot(); snap.Running || snap.Error != "" {
		t.Fatalf("restart job did not finish cleanly: %+v", snap)
	}

	if len(cageCalls) != 2 || !slices.Equal(cageCalls[0], []string{"stop", "--keep-proxy"}) || !slices.Equal(cageCalls[1], []string{"up"}) {
		t.Fatalf("expected [stop --keep-proxy, up] sequence, got %v", cageCalls)
	}
	h.projects.mu.Lock()
	closedShares := h.projects.closedShares
	h.projects.mu.Unlock()
	if closedShares == 0 {
		t.Fatal("expected restart to close existing project shares during stop phase")
	}
}

func TestRestartEnvironmentRejectsWhenAnotherJobIsRunning(t *testing.T) {
	h := newTestHarness(t)
	release := make(chan struct{})
	started := make(chan struct{})
	if _, err := h.svc.SubmitJob("start", func() error {
		close(started)
		<-release
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		close(release)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && h.svc.Busy() {
			time.Sleep(10 * time.Millisecond)
		}
	})
	<-started

	w := h.req(http.MethodPost, "/api/restart", h.svc.origin, "{}", true, false)
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 conflict while another job runs, got %d %s", w.Code, w.Body.String())
	}
}
