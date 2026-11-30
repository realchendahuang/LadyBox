package workbench

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
)

func storageRecoveryServer(t *testing.T) *Server {
	t.Helper()
	s := testServer(t)
	workspace := filepath.Join(t.TempDir(), "workspace")
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": workspace}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestStorageRecoveryKeepsHostAccessAndBlocksEnvironmentMutations(t *testing.T) {
	s := storageRecoveryServer(t)
	s.envSvc.SetReady(true)
	const wantNetworkError = "synthetic independent network failure"
	s.safetySvc.SetNetworkIntentError(wantNetworkError)
	_ = s.envSvc.FailStorageRecovery(errors.New("synthetic storage recovery required"))
	for _, endpoint := range []string{"/api/status", "/api/settings", "/api/environment/storage", "/api/environment/initialization", "/api/diagnostics", "/api/diagnostics/export"} {
		response := trustedBrowserRequestForTest(s, http.MethodGet, endpoint, nil)
		if response.Code != http.StatusOK {
			t.Fatalf("host access %s returned %d %s", endpoint, response.Code, response.Body.String())
		}
		if endpoint == "/api/status" {
			var view struct {
				Ready           bool                     `json:"ready"`
				NetworkError    string                   `json:"network_error"`
				StorageRecovery core.StorageRecoveryView `json:"storage_recovery"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
				t.Fatal(err)
			}
			if view.Ready || !view.StorageRecovery.Required || view.StorageRecovery.Error != "synthetic storage recovery required" || view.NetworkError != wantNetworkError {
				t.Fatal("recovery did not preserve the independent causes", view)
			}
		}
		if endpoint == "/api/diagnostics/export" {
			if _, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len())); err != nil {
				t.Fatal("pending recovery prevented a valid diagnostic export", err)
			}
		}
	}
	for _, endpoint := range []string{
		"/api/start", "/api/stop", "/api/restart", "/api/settings", "/api/projects/open", "/api/environment/resources",
		"/api/environment/storage", "/api/environment/update", "/api/environment/initialization",
		"/api/browser/open", "/api/input", "/api/input/paste/start",
	} {
		response := trustedBrowserRequestForTest(s, http.MethodPost, endpoint, []byte(`{}`))
		if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "synthetic storage recovery required") {
			t.Fatalf("mutation %s reached its receiver: %d %s", endpoint, response.Code, response.Body.String())
		}
	}
	for _, endpoint := range []string{"/api/browser/state", "/api/vnc", "/api/terminals"} {
		if response := trustedBrowserRequestForTest(s, http.MethodGet, endpoint, nil); response.Code != http.StatusConflict {
			t.Fatalf("guest session %s was admitted: %d", endpoint, response.Code)
		}
	}
	if _, err := s.envSvc.SubmitJob("network-recovery", func() error { t.Error("background mutation ran"); return nil }); err == nil {
		t.Fatal("background job bypassed recovery")
	}
	s.safetySvc.MonitorNetworkTick()
	if s.envSvc.Snapshot().ID != "" {
		t.Fatal("recovery gate created an environment job")
	}
}

func TestStorageRecoverySuccessfulRetryPreparesEnvironment(t *testing.T) {
	s := storageRecoveryServer(t)
	_ = s.envSvc.FailStorageRecovery(errors.New("previous attempt lost its storage location"))
	response := trustedBrowserRequestForTest(s, http.MethodPost, "/api/environment/storage/recover", []byte(`{}`))
	if response.Code != http.StatusOK {
		t.Fatal(response.Code, response.Body.String())
	}
	job := awaitJobIdle(t, s)
	if job.Error != "" || job.Kind != "storage-recovery" || s.envSvc.StorageRecoveryStatus().Required || s.envSvc.IsReady() {
		t.Fatal("successful retry failed to restore admission without starting a VM", job, s.envSvc.StorageRecoveryStatus())
	}
	if info, err := os.Stat(s.envSvc.EnvironmentDir()); err != nil || !info.IsDir() {
		t.Fatal("normal environment preparation did not run", err)
	}
	if response := trustedBrowserRequestForTest(s, http.MethodGet, "/api/environment/storage", nil); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"directory"`) {
		t.Fatal("recovered storage form remained unavailable", response.Code, response.Body.String())
	}
	admitted := false
	if _, err := s.envSvc.SubmitJob("start", func() error { admitted = true; return nil }); err != nil {
		t.Fatal("successful recovery kept normal start admission closed", err)
	}
	awaitJobIdle(t, s)
	if !admitted {
		t.Fatal("normal start was not executed")
	}
}

func TestStorageRecoveryPreparationFailureKeepsWritesClosed(t *testing.T) {
	s := storageRecoveryServer(t)
	if err := os.WriteFile(s.envSvc.EnvironmentDir(), []byte("synthetic occupied workspace path"), 0600); err != nil {
		t.Fatal(err)
	}
	_ = s.envSvc.FailStorageRecovery(errors.New("previous recovery failure"))
	response := trustedBrowserRequestForTest(s, http.MethodPost, "/api/environment/storage/recover", []byte(`{}`))
	if response.Code != http.StatusOK {
		t.Fatal(response.Code, response.Body.String())
	}
	job := awaitJobIdle(t, s)
	if job.Error == "" || !s.envSvc.StorageRecoveryStatus().Required || s.envSvc.IsReady() {
		t.Fatal("failed workspace preparation resumed environment writes", job)
	}
	if response := trustedBrowserRequestForTest(s, http.MethodPost, "/api/start", []byte(`{}`)); response.Code != http.StatusConflict {
		t.Fatal("preparation failure opened start admission", response.Code)
	}
}

func TestStorageRecoveryRequiresAuthentication(t *testing.T) {
	s := storageRecoveryServer(t)
	_ = s.envSvc.FailStorageRecovery(errors.New("synthetic pending recovery"))
	if response := request(s, http.MethodPost, "/api/environment/storage/recover", s.origin, `{}`, false); response.Code != http.StatusUnauthorized {
		t.Fatal("unauthenticated recovery was admitted", response.Code)
	}
}

func TestStorageRecoveryDoesNotCaptureUnrelatedNetworkFailure(t *testing.T) {
	s := storageRecoveryServer(t)
	const wantNetworkError = "synthetic proxy connection failure"
	s.safetySvc.SetNetworkIntentError(wantNetworkError)
	response := trustedBrowserRequestForTest(s, http.MethodGet, "/api/status", nil)
	if response.Code != http.StatusOK || s.envSvc.StorageRecoveryStatus().Required || !strings.Contains(response.Body.String(), wantNetworkError) {
		t.Fatal("network failure became a storage failure", response.Code, response.Body.String())
	}
}

func TestStorageRecoveryProductionStartupKeepsLoginAndDiagnostics(t *testing.T) {
	const helper = "CAGE_TEST_STORAGE_RECOVERY_CONFIG"
	if config := os.Getenv(helper); config != "" {
		if err := Serve(config); err != nil {
			t.Fatal(err)
		}
		return
	}

	s := storageRecoveryServer(t)
	if err := os.WriteFile(s.envSvc.EnvironmentDir(), []byte("synthetic occupied workspace path"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(s.profile, "initialization.json"), map[string]any{"version": 1, "started": true}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestStorageRecoveryProductionStartupKeepsLoginAndDiagnostics$", "-test.timeout=20s")
	command.Env = append(os.Environ(), "CAGE_TEST_STORAGE_RECOVERY_CONFIG="+s.configPath)
	var output bytes.Buffer
	command.Stdout, command.Stderr = &output, &output
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	finished := false
	t.Cleanup(func() {
		if !finished {
			_ = command.Process.Kill()
			<-done
		}
		if t.Failed() {
			t.Log(output.String())
		}
	})
	var control core.ControlFile
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(filepath.Join(s.profile, "control.json"))
		if err == nil && json.Unmarshal(data, &control) == nil && control.PID == command.Process.Pid {
			break
		}
		select {
		case err := <-done:
			finished = true
			t.Fatalf("storage recovery terminated the production workbench: %v", err)
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	if control.PID != command.Process.Pid {
		t.Fatal("pending recovery did not publish a reachable workbench")
	}
	origin := fmt.Sprintf("http://localhost:%d", control.Port)
	base, _ := url.Parse(origin)
	jar, _ := cookiejar.New(nil)
	jar.SetCookies(base, []*http.Cookie{{Name: core.CookieName + "_" + base.Port() + "-desktop", Value: core.TrustedViewProof(control.Token), Path: "/"}})
	client := &http.Client{Jar: jar, Timeout: 3 * time.Second}
	call := func(method, path, body string, expected int) []byte {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, method, origin+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Origin", origin)
		request.Header.Set("Content-Type", "application/json")
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		data, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
		if err != nil || response.StatusCode != expected {
			t.Fatalf("%s %s returned %d %s (%v)", method, path, response.StatusCode, data, err)
		}
		return data
	}
	var launch core.LaunchResponse
	if err := json.Unmarshal(call(http.MethodPost, "/api/launch", fmt.Sprintf(`{"token":%q}`, control.Token), http.StatusOK), &launch); err != nil {
		t.Fatal(err)
	}
	entry, err := url.Parse(launch.URL)
	if err != nil || entry.Fragment == "" {
		t.Fatal("launcher did not issue a workbench ticket", err)
	}
	call(http.MethodPost, "/api/session", fmt.Sprintf(`{"token":%q}`, entry.Fragment), http.StatusOK)
	var status struct {
		Ready    bool                     `json:"ready"`
		Recovery core.StorageRecoveryView `json:"storage_recovery"`
	}
	if err := json.Unmarshal(call(http.MethodGet, "/api/status", "", http.StatusOK), &status); err != nil || status.Ready || !status.Recovery.Required || status.Recovery.Error == "" {
		t.Fatal("startup did not retain the actual recovery failure", status, err)
	}
	call(http.MethodGet, "/api/settings", "", http.StatusOK)
	var initialization env.InitializationView
	if err := json.Unmarshal(call(http.MethodGet, "/api/environment/initialization", "", http.StatusOK), &initialization); err != nil || initialization.Required {
		t.Fatal("old initialization record hid the storage recovery screen", initialization, err)
	}
	call(http.MethodPost, "/api/start", `{}`, http.StatusConflict)
	bundle := call(http.MethodGet, "/api/diagnostics/export", "", http.StatusOK)
	if _, err := zip.NewReader(bytes.NewReader(bundle), int64(len(bundle))); err != nil {
		t.Fatal("live workbench did not export a valid diagnostic bundle", err)
	}
	if current, err := os.ReadFile(s.envSvc.EnvironmentDir()); err != nil || string(current) != "synthetic occupied workspace path" {
		t.Fatal("workspace preparation failure changed the occupied file", err)
	}
}
