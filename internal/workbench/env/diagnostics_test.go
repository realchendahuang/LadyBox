package env

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestDiagnosticRoutesAuthenticateRedactAndExport(t *testing.T) {
	h := newTestHarness(t)
	for _, path := range []string{"/api/diagnostics", "/api/diagnostics/export"} {
		if w := h.req("GET", path, "", "", false, false); w.Code != 401 {
			t.Fatalf("anonymous %s: %d", path, w.Code)
		}
	}
	body := `{"source":"frontend","level":"error","message":"token=sample-private-token https://user:pass@example.com/secret Error: UI failed"}`
	if w := h.req("POST", "/api/diagnostics/events", "http://evil.example", body, true, false); w.Code != 403 {
		t.Fatal("cross-origin event accepted")
	}
	if w := h.req("POST", "/api/diagnostics/events", h.svc.origin, body, true, false); w.Code != 200 {
		t.Fatalf("event rejected: %d %s", w.Code, w.Body.String())
	}
	w := h.req("GET", "/api/diagnostics/export", "", "", true, false)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("export failed: %d %s", w.Code, w.Body.String())
	}
	archive, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var content string
	for _, f := range archive.File {
		r, _ := f.Open()
		b, _ := io.ReadAll(r)
		_ = r.Close()
		content += string(b)
	}
	if strings.Contains(content, "sample-private-token") || strings.Contains(content, "example.com") || !strings.Contains(content, "UI failed") {
		t.Fatalf("invalid exported content: %s", content)
	}
	if w := h.req("POST", "/api/diagnostics/events", h.svc.origin, `{"source":"native","message":"spoof"}`, true, false); w.Code != 400 {
		t.Fatal("source spoof accepted")
	}
	if w := h.req("POST", "/api/diagnostics/events", h.svc.origin, `{"source":"frontend","message":"`+strings.Repeat("x", 33<<10)+`"}`, true, false); w.Code != 400 {
		t.Fatal("oversized event accepted")
	}
	for range 65 {
		w = h.req("POST", "/api/diagnostics/events", h.svc.origin, body, true, false)
	}
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("no rate limit: %d", w.Code)
	}
}

func TestOfflineExportPreservesDestinationOnErrorAndNoArchiveSymlink(t *testing.T) {
	profile := t.TempDir()
	path := filepath.Join(profile, "config.json")
	output := filepath.Join(t.TempDir(), "bundle.zip")
	if err := diagnostics.New(profile).Record("error", "native", "password=offline-secret startup failed"); err != nil {
		t.Fatal(err)
	}
	if err := ExportDiagnostics(path, output); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.OpenReader(output)
	if err != nil {
		t.Fatal(err)
	}
	_ = archive.Close()
	if err := ExportDiagnostics(path, "relative.zip"); err == nil {
		t.Fatal("relative destination accepted")
	}
	if err := os.Mkdir(filepath.Join(profile, "control.json"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := ExportDiagnostics(path, output); err != nil {
		t.Fatal("corrupt controller record blocked offline recovery", err)
	}
	original, _ := os.ReadFile(output)
	if err := os.Rename(filepath.Join(profile, "logs"), filepath.Join(profile, "logs.saved")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profile, "logs"), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ExportDiagnostics(path, output); err == nil {
		t.Fatal("invalid log storage accepted")
	}
	got, _ := os.ReadFile(output)
	if !bytes.Equal(original, got) {
		t.Fatal("failed export overwrote destination")
	}
}

func TestTaskPanicRecordsFailureBeforeProcessExit(t *testing.T) {
	const flag = "CAGE_DIAGNOSTICS_PANIC_TEST"
	if profile := os.Getenv(flag); profile != "" {
		store := diagnostics.New(profile)
		diagnostics.SetDefault(store)
		m := &jobManager{store: store, log: core.NewDomainLogger(store, "task")}
		var operation sync.Mutex
		_, err := m.submit(&operation, "test", 0, nil, nil, func() error { panic("token=panic-private-secret task broke") })
		if err != nil {
			os.Exit(3)
		}
		select {}
	}
	profile := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestTaskPanicRecordsFailureBeforeProcessExit$")
	cmd.Env = append(os.Environ(), flag+"="+profile)
	if err := cmd.Run(); err == nil {
		t.Fatal("task panic unexpectedly kept process alive")
	}
	var bundle bytes.Buffer
	if err := diagnostics.New(profile).Export(&bundle, "test", nil, "offline"); err != nil {
		t.Fatal(err)
	}
	archive, _ := zip.NewReader(bytes.NewReader(bundle.Bytes()), int64(bundle.Len()))
	var messages string
	for _, f := range archive.File {
		r, _ := f.Open()
		b, _ := io.ReadAll(r)
		_ = r.Close()
		messages += string(b)
	}
	if strings.Contains(messages, "panic-private-secret") || !strings.Contains(messages, "task broke") {
		t.Fatal("panic evidence missing or not redacted")
	}
}

func TestDiagnosticExportBusyAndManifest(t *testing.T) {
	h := newTestHarness(t)
	h.svc.diagnosticMu.Lock()
	w := h.req("GET", "/api/diagnostics/export", "", "", true, false)
	h.svc.diagnosticMu.Unlock()
	if w.Code != 409 {
		t.Fatal("parallel bundle generation allowed")
	}
	info := h.req("GET", "/api/diagnostics", "", "", true, false)
	var v diagnostics.Info
	if json.Unmarshal(info.Body.Bytes(), &v) != nil || v.MaxBytes+v.GuestMaxBytes != 50<<20 || v.RetentionDays != 14 {
		t.Fatalf("policy unavailable: %s", info.Body.String())
	}
}

type recordingEventPublisher struct {
	mu     sync.Mutex
	events []struct {
		topic   string
		payload any
	}
}

func (p *recordingEventPublisher) Publish(topic string, payload any) uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.events = append(p.events, struct {
		topic   string
		payload any
	}{topic: topic, payload: payload})
	return uint64(len(p.events))
}

func TestPublishDiagnosticsRedactsControlWSAndPublishStatusExportsEvent(t *testing.T) {
	h := newTestHarness(t)
	pub := &recordingEventPublisher{}
	h.svc.deps.Events = pub

	glmKey := "0123456789abcdef0123456789abcdef.AbCdEfGh12345678"
	h.svc.publishDiagnostics("error", "storage", "failed with key "+glmKey+" at https://user:secret@example.com/path")
	h.svc.PublishStatus()

	pub.mu.Lock()
	defer pub.mu.Unlock()
	if len(pub.events) != 2 {
		t.Fatalf("expected 2 published events, got %d", len(pub.events))
	}
	if pub.events[0].topic != string(controlws.EventDiagnostics) {
		t.Fatalf("event[0] topic = %q, want diagnostics", pub.events[0].topic)
	}
	diagPayload, ok := pub.events[0].payload.(controlws.DiagnosticsPayload)
	if !ok {
		t.Fatalf("unexpected diagnostics payload type %T", pub.events[0].payload)
	}
	if strings.Contains(diagPayload.Message, "0123456789abcdef") || strings.Contains(diagPayload.Message, "AbCdEfGh12345678") || strings.Contains(diagPayload.Message, "example.com") {
		t.Fatalf("Control WS diagnostics payload leaked unredacted secret: %q", diagPayload.Message)
	}
	if pub.events[1].topic != string(controlws.EventStatus) {
		t.Fatalf("event[1] topic = %q, want status", pub.events[1].topic)
	}
}

func TestGuestDiagnosticScriptAndRedactedRuntimeStatusSnapshot(t *testing.T) {
	// 1. Verify guest collection script queries all 5 ws-* services under --namespace=workbench with -n 120.
	for _, unit := range []string{"ws-ide", "ws-display", "ws-window-manager", "ws-browser", "ws-audio"} {
		want := `("` + unit + `", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "` + unit + `", "-n", "120"`
		if !strings.Contains(guestDiagnosticCollectScript, want) {
			t.Fatalf("guestDiagnosticCollectScript missing per-service workbench journalctl query for %s", unit)
		}
	}
	if strings.Contains(guestDiagnosticCollectScript, `data[-cap:]`) {
		t.Fatal("guestDiagnosticCollectScript must truncate per section rather than slicing combined tail")
	}

	// 2. Verify JSON guest output parsing separates unit states and logs cleanly.
	raw := []byte(`{"units":{"ws-ide":"active","ws-audio":"active","ws-browser":"inactive"},"logs":"=== ws-ide ===\nok\n=== ws-audio ===\nready\n"}`)
	logs, units := parseGuestDiagnosticOutput(raw)
	if units["ws-ide"] != "active" || units["ws-audio"] != "active" || units["ws-browser"] != "inactive" {
		t.Fatalf("unexpected parsed guest units: %+v", units)
	}
	if !strings.Contains(string(logs), "=== ws-audio ===") {
		t.Fatalf("unexpected parsed guest logs: %q", string(logs))
	}

	// 3. Verify online export writes redacted runtime/status.json without leaking secrets/emails/node names.
	h := newTestHarness(t)
	h.svc.deps.DiagnosticRuntimeExtras = func() map[string]any {
		return map[string]any{"provider_bridge_running": true}
	}
	customSecret := "custom-relay-non-sk-key-77889900"
	providersJSON := `{
  "version": 1,
  "active_mode": "provider",
  "active_provider_id": "relay1",
  "providers": [
    {"id": "relay1", "name": "SecretRelay", "base_url": "https://secret-relay.example.net/v1", "api_key": "` + customSecret + `", "auth_mode": "auth_token", "network_mode": "proxy", "target_kind": "cloud"}
  ]
}`
	if err := os.WriteFile(filepath.Join(h.svc.profile, "claude-providers.json"), []byte(providersJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	accountsJSON := `{
  "accounts": [
    {"id": "111111111111111111111111", "label": "WorkSecretLabel", "source": "managed", "enabled": true, "status": "ready", "email": "private-acct@example.org", "bound_exit_node": "secret-node-tokyo"}
  ],
  "scheduling": {"mode": "sequential"}
}`
	if err := os.WriteFile(filepath.Join(h.svc.profile, "claude-accounts.json"), []byte(accountsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := managedproxy.Load(h.svc.profile)
	if err != nil {
		t.Fatal(err)
	}
	p.Auth = "super-secret-proxy-auth-token-123456"
	if err := p.Import("residential", "", []byte("proxies:\n  - {name: secret-node-tokyo, type: socks5, server: 127.0.0.1, port: 1081}\n"), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	if err := p.Save(h.svc.profile); err != nil {
		t.Fatal(err)
	}

	w := h.req("GET", "/api/diagnostics/export", "", "", true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("export failed: %d %s", w.Code, w.Body.String())
	}
	contents := diagnosticContents(t, w.Body.Bytes())
	statusJSON, ok := contents["runtime/status.json"]
	if !ok {
		t.Fatalf("expected runtime/status.json in exported ZIP, got entries: %v", contents)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(statusJSON), &parsed); err != nil {
		t.Fatalf("runtime/status.json invalid JSON: %v\n%s", err, statusJSON)
	}
	for _, secret := range []string{customSecret, "secret-relay.example.net", "WorkSecretLabel", "private-acct@example.org", "secret-node-tokyo", "super-secret-proxy-auth-token-123456"} {
		if strings.Contains(statusJSON, secret) {
			t.Fatalf("runtime/status.json leaked sensitive value %q:\n%s", secret, statusJSON)
		}
	}
	provMap, _ := parsed["providers"].(map[string]any)
	if provMap["active_mode"] != "provider" || provMap["bridge_running"] != true || provMap["active_provider_target_kind"] != "cloud" {
		t.Fatalf("unexpected providers summary: %+v", provMap)
	}
	if got, ok := provMap["providers_with_key_count"].(float64); !ok || got != 1 {
		t.Fatalf("expected numeric providers_with_key_count=1 after RedactJSON, got %T (%#v)", provMap["providers_with_key_count"], provMap["providers_with_key_count"])
	}
	if !strings.Contains(guestDiagnosticCollectScript, "max_json_bytes") {
		t.Fatal("guestDiagnosticCollectScript missing hard JSON upper-bound guard")
	}
	acctMap, _ := parsed["accounts"].(map[string]any)
	if acctMap["scheduling_mode"] != "sequential" || acctMap["total_count"] != float64(1) || acctMap["bound_exit_count"] != float64(1) {
		t.Fatalf("unexpected accounts summary: %+v", acctMap)
	}
}

func TestOfflineDiagnosticExportScrubsCustomProviderKeysAndCleansSecretSource(t *testing.T) {
	profile := t.TempDir()
	customKey := "nonprefix-volc-custom-secret-key-987654321"
	providersJSON := `{"version":1,"active_mode":"provider","providers":[{"id":"p1","api_key":"` + customKey + `"}]}`
	if err := os.WriteFile(filepath.Join(profile, "claude-providers.json"), []byte(providersJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	// Seed both legacy control.log (ingested by ImportLegacy) and structured events.jsonl with the custom key.
	if err := os.WriteFile(filepath.Join(profile, "control.log"), []byte("legacy error with raw "+customKey+" in stream\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := diagnostics.New(profile).Record("error", "proxy", "relay failed with "+customKey); err != nil {
		t.Fatal(err)
	}

	output := filepath.Join(t.TempDir(), "offline-redacted.zip")
	if err := ExportDiagnostics(filepath.Join(profile, "config.json"), output); err != nil {
		t.Fatalf("offline ExportDiagnostics failed: %v", err)
	}
	raw, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	contents := diagnosticContents(t, raw)
	for name, body := range contents {
		if strings.Contains(body, customKey) {
			t.Fatalf("offline export leaked custom provider key in %s: %s", name, body)
		}
	}
	if _, hasStatus := contents["runtime/status.json"]; !hasStatus {
		t.Fatal("expected offline export to include runtime/status.json")
	}
	// Secret source must be unregistered after export finishes (no global leakage).
	if !strings.Contains(diagnostics.Redact("post-export "+customKey), customKey) {
		t.Fatal("temporary offline secret source remained registered after export")
	}
}

func TestExportDiagnosticsAcceptsApplicationZipWithContentTypeParams(t *testing.T) {
	profile := t.TempDir()
	var zipBuf bytes.Buffer
	if err := diagnostics.New(profile).Export(&zipBuf, "test", nil, "collected"); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("a", 64)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/launch":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"url":"http://` + r.Host + `/?launch=1#ticket123","controller":{"version":"test","build":"` + strings.Repeat("0", 64) + `","protocol":1}}`))
		case "/api/session":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/api/diagnostics/export":
			w.Header().Set("Content-Type", "application/zip; charset=binary")
			_, _ = w.Write(zipBuf.Bytes())
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	controlRecord := map[string]any{
		"origin": srv.URL,
		"token":  token,
		"pid":    os.Getpid(),
	}
	rawRec, _ := json.Marshal(controlRecord)
	if err := os.WriteFile(filepath.Join(profile, "control.json"), rawRec, 0o600); err != nil {
		t.Fatal(err)
	}

	output := filepath.Join(t.TempDir(), "online-params.zip")
	if err := ExportDiagnostics(filepath.Join(profile, "config.json"), output); err != nil {
		t.Fatalf("ExportDiagnostics should accept application/zip with charset param, got: %v", err)
	}
}

func TestDiagnosticGuestOutputLimitAllowsOver64KiBJSONAndBoundsExcess(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	// 1. A ~120 KiB diagnostic JSON payload (exceeding the 64 KiB standard GuestControl limit)
	// must be rejected by defaultGuestControlLimit and accepted by diagnosticGuestControlLimit.
	payloadGen := `import json, sys
units = {u: "active" for u in ("ws-ide", "ws-display", "ws-window-manager", "ws-browser", "ws-audio", "lima-guestagent")}
logs = "\n".join(f"=== {u} ===\n" + ("2026-11-30T05:00:00Z ok line\n" * 700) for u in ("ws-ide", "ws-display", "ws-window-manager", "ws-browser", "ws-audio", "lima-guestagent"))
sys.stdout.buffer.write(json.dumps({"units": units, "logs": logs}).encode("utf-8"))`

	if _, err := runBoundedCommandOutput(exec.Command("python3", "-c", payloadGen), defaultGuestControlLimit); err == nil {
		t.Fatal("expected >64 KiB payload to exceed defaultGuestControlLimit")
	}

	raw, err := runBoundedCommandOutput(exec.Command("python3", "-c", payloadGen), diagnosticGuestControlLimit)
	if err != nil {
		t.Fatalf("expected ~120 KiB diagnostic payload to succeed under diagnosticGuestControlLimit, got: %v", err)
	}
	if int64(len(raw)) <= defaultGuestControlLimit {
		t.Fatalf("test fixture must exceed 64 KiB, got %d bytes", len(raw))
	}
	logs, units := parseGuestDiagnosticOutput(raw)
	if len(units) != 6 || units["ws-audio"] != "active" || units["ws-ide"] != "active" {
		t.Fatalf("expected all 6 unit states parsed from >64 KiB payload, got %+v", units)
	}
	if !strings.Contains(string(logs), "=== ws-ide ===") || !strings.Contains(string(logs), "=== ws-audio ===") {
		t.Fatalf("expected all service log sections preserved in >64 KiB payload")
	}

	// 2. Output exceeding diagnosticGuestControlLimit (512 KiB) must still be killed and rejected.
	oversizedGen := `import sys; sys.stdout.buffer.write(b"x" * (512 * 1024 + 4096))`
	if _, err := runBoundedCommandOutput(exec.Command("python3", "-c", oversizedGen), diagnosticGuestControlLimit); err == nil {
		t.Fatal("expected >512 KiB output to be rejected by diagnosticGuestControlLimit")
	}
}

func TestGuestDiagnosticCollectScriptCapsExtremeANSIAndEmojiWithin480KiB(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	const head = "<<'CAGE_DIAGNOSTIC_JOURNAL'\n"
	s := strings.Index(guestDiagnosticCollectScript, head)
	if s < 0 {
		t.Fatal("missing CAGE_DIAGNOSTIC_JOURNAL heredoc")
	}
	rest := guestDiagnosticCollectScript[s+len(head):]
	e := strings.Index(rest, "\nCAGE_DIAGNOSTIC_JOURNAL")
	if e < 0 {
		t.Fatal("unterminated CAGE_DIAGNOSTIC_JOURNAL heredoc")
	}
	pyBody := rest[:e]

	modes := []struct {
		name        string
		payloadExpr string
		wantHeaders bool
	}{
		{
			name:        "pure_ansi_escape_and_quotes_6x_expansion",
			payloadExpr: `b'\x1b[31m"\\"\x1b[0m\n' * 3500`,
			wantHeaders: true,
		},
		{
			name:        "extreme_single_line_4byte_emoji_ansi_and_invalid_utf8",
			payloadExpr: `(b'\x1b' + "🔥🚀🎉🧪".encode("utf-8") + b'\xff\xfe') * 2500`,
			wantHeaders: true,
		},
		{
			name:        "adversarial_ascii_prefix_with_ansi_tail",
			payloadExpr: `(b'normal ok line\n' * 1200) + (b'\x1b' * 20000)`,
			wantHeaders: true,
		},
		{
			name:        "normal_logs_under_budget",
			payloadExpr: `b'2026-11-30T05:00:00Z service healthy\n' * 20`,
			wantHeaders: true,
		},
	}

	for _, tc := range modes {
		t.Run(tc.name, func(t *testing.T) {
			harness := `import os, subprocess, types
_orig_run = subprocess.run
def _fake_run(cmd, *args, **kwargs):
    if cmd and cmd[0] == "systemctl":
        return types.SimpleNamespace(stdout=b"active\n", returncode=0)
    return types.SimpleNamespace(stdout=` + tc.payloadExpr + `, returncode=0)
subprocess.run = _fake_run
` + pyBody
			raw, err := runBoundedCommandOutput(exec.Command("python3", "-c", harness), diagnosticGuestControlLimit)
			if err != nil {
				t.Fatalf("guestDiagnosticCollectScript exceeded 512 KiB limit or failed: %v", err)
			}
			if len(raw) > 491520 {
				t.Fatalf("encoded payload = %d bytes, exceeds 480 KiB (491520) hard ceiling", len(raw))
			}
			var decoded guestDiagnosticPayload
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("output is not valid JSON (%d bytes): %v", len(raw), err)
			}
			logs, units := parseGuestDiagnosticOutput(raw)
			for _, u := range []string{"ws-ide", "ws-display", "ws-window-manager", "ws-browser", "ws-audio", "lima-guestagent"} {
				if units[u] != "active" {
					t.Fatalf("missing or corrupted unit state for %s: %+v", u, units)
				}
				if tc.wantHeaders && !strings.Contains(string(logs), "=== "+u+" ===") {
					t.Fatalf("expected section header for %s preserved (total=%d bytes)", u, len(raw))
				}
			}
		})
	}
}

func TestExportDiagnosticsDesktopGatewayOfflineFallbackAndMainProfileSecretRedaction(t *testing.T) {
	mainProfile := t.TempDir()
	desktopProfile := filepath.Join(mainProfile, "desktop-entry")
	if err := os.MkdirAll(desktopProfile, 0o700); err != nil {
		t.Fatal(err)
	}
	customSecret := "nonprefix-desktop-main-provider-secret-99112233"
	providersJSON := `{"version":1,"active_mode":"provider","providers":[{"id":"p1","api_key":"` + customSecret + `"}]}`
	if err := os.WriteFile(filepath.Join(mainProfile, "claude-providers.json"), []byte(providersJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := diagnostics.New(mainProfile).Record("error", "controller", "workload-msg secret="+customSecret); err != nil {
		t.Fatal(err)
	}
	if err := diagnostics.New(desktopProfile).Record("error", "frontend", "desktop-msg "+customSecret); err != nil {
		t.Fatal(err)
	}
	// Seed a stale desktop-entry control.json pointing at a closed port so ConnectController fails.
	if err := os.WriteFile(filepath.Join(desktopProfile, "control.json"), []byte(`{"port":1,"token":"`+strings.Repeat("a", 64)+`","pid":999999}`), 0o600); err != nil {
		t.Fatal(err)
	}

	desktopCfg := filepath.Join(desktopProfile, "config.json")
	connID := strings.Repeat("b", 64)
	outPath := filepath.Join(t.TempDir(), "desktop-offline.zip")
	if err := ExportDiagnosticsForConnection(desktopCfg, connID, outPath); err != nil {
		t.Fatalf("desktop gateway offline export should fall back to host logs, got error: %v", err)
	}
	zipBytes, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	contents := diagnosticContents(t, zipBytes)
	if !strings.Contains(contents["logs/events.jsonl"], "workload-msg") {
		t.Fatalf("offline desktop fallback missing workload logs: %v", contents)
	}
	if !strings.Contains(contents["desktop/logs/events.jsonl"], "desktop-msg") {
		t.Fatalf("offline desktop fallback missing desktop-entry logs: %v", contents)
	}
	for name, body := range contents {
		if strings.Contains(body, customSecret) {
			t.Fatalf("desktop offline fallback leaked main-profile provider secret in %s: %s", name, body)
		}
	}
	if !strings.Contains(contents["runtime/status.json"], `"desktop_gateway_unavailable": true`) {
		t.Fatalf("expected desktop_gateway_unavailable in runtime/status.json: %s", contents["runtime/status.json"])
	}

	// Online desktop merge must also scrub main-profile provider secrets from desktop-entry logs.
	var workloadBuf bytes.Buffer
	if err := diagnostics.New(mainProfile).Export(&workloadBuf, "test", nil, "offline"); err != nil {
		t.Fatal(err)
	}
	merged, err := DiagnosticBundleWithDesktop(workloadBuf.Bytes(), desktopProfile)
	if err != nil {
		t.Fatalf("DiagnosticBundleWithDesktop failed: %v", err)
	}
	for name, body := range diagnosticContents(t, merged) {
		if strings.Contains(body, customSecret) {
			t.Fatalf("DiagnosticBundleWithDesktop leaked main-profile provider secret in %s: %s", name, body)
		}
	}

	// True remote cloud connection ID (non-desktop-entry) still reports remote unavailable when unreachable.
	remoteOut := filepath.Join(t.TempDir(), "remote-fail.zip")
	if err := ExportDiagnosticsForConnection(filepath.Join(mainProfile, "config.json"), "remote-cloud-host-1", remoteOut); err == nil || !strings.Contains(err.Error(), "远程连接不可用") {
		t.Fatalf("expected remote unavailable error for cloud connectionID, got: %v", err)
	}
}

func TestDiagnosticExportEnforcesSecFetchSite(t *testing.T) {
	h := newTestHarness(t)

	doReq := func(fetchSites ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, h.svc.origin+"/api/diagnostics/export", nil)
		for _, site := range fetchSites {
			r.Header.Add("Sec-Fetch-Site", site)
		}
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
		w := httptest.NewRecorder()
		h.router.ServeHTTP(w, r)
		return w
	}

	// Same-site (e.g. another localhost port) and cross-site requests must be refused with 403
	// before touching diagnosticMu or guest collection.
	h.svc.diagnosticMu.Lock()
	for _, blocked := range [][]string{{"same-site"}, {"cross-site"}, {"same-origin", "same-site"}} {
		w := doReq(blocked...)
		if w.Code != http.StatusForbidden {
			h.svc.diagnosticMu.Unlock()
			t.Fatalf("Sec-Fetch-Site=%v returned %d (want 403 before lock check): %s", blocked, w.Code, w.Body.String())
		}
	}
	h.svc.diagnosticMu.Unlock()

	for _, allowed := range [][]string{nil, {"same-origin"}, {"none"}, {"Same-Origin"}} {
		w := doReq(allowed...)
		if w.Code != http.StatusOK || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/zip") {
			t.Fatalf("Sec-Fetch-Site=%v failed: code=%d ct=%q body=%s", allowed, w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
	}
}
