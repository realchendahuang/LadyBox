package claudedesktop

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func TestClaudeDesktopSnapshotFailureReason(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("snapshot executes in the Linux guest; fixture requires POSIX executables")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	dir := t.TempDir()
	for name, script := range map[string]string{
		"dpkg-query": "#!/bin/sh\nprintf 'install ok installed\\n4.4212.0\\n'\n",
		"systemctl":  "#!/bin/sh\nif [ \"$1\" = is-active ]; then printf '%s\\n' \"$TEST_ACTIVE\"; else printf '%s\\n' \"$TEST_RESULT\"; fi\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct{ active, result, want string }{
		{"failed", "oom-kill", "oom-kill"}, {"failed", "exit-code", ""}, {"active", "oom-kill", ""},
	} {
		cmd := exec.Command("sh", "-c", claudeDesktopSnapshot)
		cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "TEST_ACTIVE="+tc.active, "TEST_RESULT="+tc.result)
		out, err := cmd.CombinedOutput()
		var state core.DesktopStatusSummary
		if err != nil || json.Unmarshal(out, &state) != nil {
			t.Fatalf("snapshot: %v %s", err, out)
		}
		if state.FailureReason != tc.want || state.Failed != (tc.active == "failed") || state.Running != (tc.active == "active") {
			t.Fatalf("%+v: %+v", tc, state)
		}
	}
}

func TestClaudeDesktopControlBoundary(t *testing.T) {
	h := newTestHarness(t)
	for _, path := range []string{"/api/claude-desktop/install", "/api/claude-desktop/update", "/api/claude-desktop/start", "/api/claude-desktop/stop"} {
		if w := h.request("POST", path, h.runtime.Origin(), "{}", false); w.Code != 401 {
			t.Fatalf("%s without session: %d", path, w.Code)
		}
		if w := h.request("POST", path, "https://claude.ai", "{}", true); w.Code != 403 {
			t.Fatalf("%s cross-origin: %d", path, w.Code)
		}
		if w := h.request("POST", path, h.runtime.Origin(), `{"command":"touch /tmp/untrusted"}`, true); w.Code != 400 {
			t.Fatalf("%s accepted arbitrary command: %d", path, w.Code)
		}
		if w := h.request("POST", path, h.runtime.Origin(), "{}", true); w.Code != 409 {
			t.Fatalf("%s must require running VM: %d", path, w.Code)
		}
	}
	for _, body := range []string{`{"width":1,"height":1000}`, `{"width":8193,"height":1000}`, `{"width":1000,"height":8193}`, `{"width":"1024;command","height":768}`,
		`{"width":1000,"height":800,"scale":0.5}`, `{"width":1000,"height":800,"scale":4.5}`, `{"width":1000,"height":800,"scale":"2;command"}`} {
		if w := h.request("POST", "/api/claude-desktop/resize", h.runtime.Origin(), body, true); w.Code != 400 {
			t.Fatalf("invalid geometry: %d", w.Code)
		}
	}
}

func TestClaudeDesktopStatusPublishesControlWSEventAndValidOpenAPI(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetVMRunning(true)
	h.guest.guestQuickFn = func(context.Context, string) ([]byte, error) {
		return []byte(`{"installed":true,"version":"4.4212.0","running":true,"managed":true}`), nil
	}
	w := h.request("GET", "/api/claude-desktop", h.runtime.Origin(), "", true)
	if w.Code != 200 {
		t.Fatalf("status HTTP %d: %s", w.Code, w.Body.String())
	}
	h.events.mu.Lock()
	defer h.events.mu.Unlock()
	if len(h.events.events) != 1 || h.events.events[0].typ != string(controlws.EventDesktopStatus) {
		t.Fatalf("expected desktop.status event, got %+v", h.events.events)
	}
	payload, ok := h.events.events[0].payload.(controlws.DesktopStatusPayload)
	if !ok || !payload.Installed || !payload.Running || payload.Version != "4.4212.0" {
		t.Fatalf("unexpected desktop.status payload: %+v", h.events.events[0].payload)
	}
	reg := openapi.NewRegistry("test", "1.0.0")
	h.svc.RegisterRoutes(reg)
	spec := reg.Spec()
	if spec.Paths["/api/claude-desktop"] == nil || spec.Paths["/api/macos/claude/frames"] == nil {
		t.Fatal("missing OpenAPI operations for claudedesktop")
	}
}
