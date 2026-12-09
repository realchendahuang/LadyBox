package ide

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func TestDeriveSessionActivityStates(t *testing.T) {
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)

	tests := []struct {
		name         string
		entry        rawGuestSessionEntry
		wantActivity string
		wantSummary  string
	}{
		{
			name: "hook PermissionRequest takes precedence",
			entry: rawGuestSessionEntry{
				ID:          "sess-perm",
				UpdatedAt:   float64(now.Add(-20 * time.Second).Unix()),
				HookEvent:   "PermissionRequest",
				HookTS:      float64(now.Add(-5 * time.Second).Unix()),
				HookSummary: "Bash: rm -rf dist",
			},
			wantActivity: ActivityWaitingPermission,
			wantSummary:  "Bash: rm -rf dist",
		},
		{
			name: "hook Notification waiting approval",
			entry: rawGuestSessionEntry{
				ID:              "sess-notif",
				UpdatedAt:       float64(now.Add(-10 * time.Second).Unix()),
				HookEvent:       "Notification",
				HookTS:          float64(now.Add(-3 * time.Second).Unix()),
				WaitingApproval: true,
				HookSummary:     "Claude needs permission to run Edit",
			},
			wantActivity: ActivityWaitingPermission,
			wantSummary:  "Claude needs permission to run Edit",
		},
		{
			name: "hook Stop within 5m is completed",
			entry: rawGuestSessionEntry{
				ID:              "sess-stop-recent",
				UpdatedAt:       float64(now.Add(-2 * time.Minute).Unix()),
				HookEvent:       "Stop",
				HookTS:          float64(now.Add(-90 * time.Second).Unix()),
				LastTextSnippet: "已完成修改并运行测试",
			},
			wantActivity: ActivityCompleted,
			wantSummary:  "已完成修改并运行测试",
		},
		{
			name: "hook Stop older than 5m is idle",
			entry: rawGuestSessionEntry{
				ID:        "sess-stop-old",
				UpdatedAt: float64(now.Add(-10 * time.Minute).Unix()),
				HookEvent: "Stop",
				HookTS:    float64(now.Add(-6 * time.Minute).Unix()),
			},
			wantActivity: ActivityIdle,
		},
		{
			name: "pending tool_use < 15s is running",
			entry: rawGuestSessionEntry{
				ID:                "sess-tool-run",
				UpdatedAt:         float64(now.Add(-5 * time.Second).Unix()),
				HasPendingToolUse: true,
				StopReason:        "tool_use",
				PendingToolName:   "Bash",
			},
			wantActivity: ActivityRunning,
			wantSummary:  "Bash",
		},
		{
			name: "pending tool_use >= 15s awaits approval",
			entry: rawGuestSessionEntry{
				ID:                "sess-tool-wait",
				UpdatedAt:         float64(now.Add(-25 * time.Second).Unix()),
				HasPendingToolUse: true,
				StopReason:        "tool_use",
				PendingToolName:   "Write",
			},
			wantActivity: ActivityWaitingPermission,
			wantSummary:  "Write",
		},
		{
			name: "interactive tool AskUserQuestion waits immediately",
			entry: rawGuestSessionEntry{
				ID:              "sess-ask",
				UpdatedAt:       float64(now.Add(-2 * time.Second).Unix()),
				WaitingApproval: true,
				PendingToolName: "AskUserQuestion",
			},
			wantActivity: ActivityWaitingPermission,
			wantSummary:  "AskUserQuestion",
		},
		{
			name: "latest JSONL user turn recent is running",
			entry: rawGuestSessionEntry{
				ID:             "sess-user",
				UpdatedAt:      float64(now.Add(-20 * time.Second).Unix()),
				LastRecordType: "user",
			},
			wantActivity: ActivityRunning,
		},
		{
			name: "assistant end_turn within 5m is completed",
			entry: rawGuestSessionEntry{
				ID:              "sess-done",
				UpdatedAt:       float64(now.Add(-2 * time.Minute).Unix()),
				LastRecordType:  "assistant",
				StopReason:      "end_turn",
				LastTextSnippet: "All tests pass",
			},
			wantActivity: ActivityCompleted,
			wantSummary:  "All tests pass",
		},
		{
			name: "assistant end_turn older than 5m is idle",
			entry: rawGuestSessionEntry{
				ID:             "sess-old-done",
				UpdatedAt:      float64(now.Add(-8 * time.Minute).Unix()),
				LastRecordType: "assistant",
				StopReason:     "end_turn",
			},
			wantActivity: ActivityIdle,
		},
		{
			name: "active mtime < 15s fallback is running",
			entry: rawGuestSessionEntry{
				ID:        "sess-mtime",
				UpdatedAt: float64(now.Add(-6 * time.Second).Unix()),
			},
			wantActivity: ActivityRunning,
		},
		{
			name: "old session with no signals is idle",
			entry: rawGuestSessionEntry{
				ID:        "sess-idle",
				UpdatedAt: float64(now.Add(-2 * time.Hour).Unix()),
			},
			wantActivity: ActivityIdle,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotAct, gotSummary := deriveSessionActivity(tc.entry, now)
			if gotAct != tc.wantActivity {
				t.Fatalf("activity = %q, want %q", gotAct, tc.wantActivity)
			}
			if tc.wantSummary != "" && gotSummary != tc.wantSummary {
				t.Fatalf("summary = %q, want %q", gotSummary, tc.wantSummary)
			}
		})
	}
}

func TestGuestInspectActivityAndInstallHooksPython(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}

	homeDir := t.TempDir()
	claudeDir := filepath.Join(homeDir, ".claude")
	projDir := filepath.Join(claudeDir, "projects", "-workspace-demo")
	hookDir := filepath.Join(t.TempDir(), "hooks")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(hookDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Session 1: pending Bash tool_use + PermissionRequest hook.
	s1Lines := strings.Join([]string{
		`{"type":"user","cwd":"/workspace/demo","message":{"role":"user","content":"run tests"}}`,
		`{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-4-5","stop_reason":"tool_use","content":[{"type":"tool_use","id":"tu-1","name":"Bash","input":{"command":"go test"}}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(projDir, "sess-one.jsonl"), []byte(s1Lines), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hookDir, "sess-one.json"), []byte(`{"session_id":"sess-one","event":"PermissionRequest","tool_name":"Bash","summary":"Allow Bash","ts":1700000200}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Session 2: resolved tool_use + end_turn.
	s2Lines := strings.Join([]string{
		`{"type":"user","cwd":"/workspace/demo","message":{"role":"user","content":"fix bug"}}`,
		`{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-1","stop_reason":"tool_use","content":[{"type":"tool_use","id":"tu-2","name":"Edit"}]}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-2","content":"ok"}]}}`,
		`{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-1","stop_reason":"end_turn","content":[{"type":"text","text":"修复完成"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(projDir, "sess-two.jsonl"), []byte(s2Lines), 0o600); err != nil {
		t.Fatal(err)
	}

	// Session 3: symlink hook file must be ignored safely.
	secretFile := filepath.Join(t.TempDir(), "outside.json")
	_ = os.WriteFile(secretFile, []byte(`{"event":"PermissionRequest","summary":"symlink-should-be-ignored"}`), 0o600)
	_ = os.Symlink(secretFile, filepath.Join(hookDir, "sess-sym.json"))

	payload, _ := json.Marshal(map[string]any{
		"config_dir":  claudeDir,
		"hook_dir":    hookDir,
		"session_ids": []string{"sess-one", "sess-two", "sess-sym"},
		"tail_ids":    []string{"sess-one", "sess-two"},
	})
	cmd := exec.Command(pyPath, "-I", "-c", guestInspectActivityPython)
	cmd.Env = append(os.Environ(), "HOME="+homeDir)
	cmd.Stdin = bytes.NewReader(payload)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guestInspectActivityPython failed: %v\n%s", err, string(out))
	}
	var parsed rawActivityInspectReply
	if err := json.Unmarshal(bytes.TrimSpace(out), &parsed); err != nil {
		t.Fatalf("invalid json output: %v\n%s", err, string(out))
	}
	sig1 := parsed.Activities["sess-one"]
	if sig1.HookEvent != "PermissionRequest" || !sig1.WaitingApproval || !sig1.HasPendingToolUse || sig1.Model != "claude-sonnet-4-5" {
		t.Fatalf("unexpected sess-one signals: %+v", sig1)
	}
	sig2 := parsed.Activities["sess-two"]
	if sig2.HasPendingToolUse || sig2.StopReason != "end_turn" || sig2.LastTextSnippet != "修复完成" || sig2.Model != "claude-opus-4-1" {
		t.Fatalf("unexpected sess-two signals: %+v", sig2)
	}
	if _, leaked := parsed.Activities["sess-sym"]; leaked {
		t.Fatalf("expected symlink hook file to be ignored, got %+v", parsed.Activities["sess-sym"])
	}

	// Non-intrusive hook installation preserves existing user hooks and is idempotent.
	settingsPath := filepath.Join(claudeDir, "settings.json")
	initialSettings := `{"theme":"dark","hooks":{"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"/usr/local/bin/my-user-hook"}]}],"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]}}`
	if err := os.WriteFile(settingsPath, []byte(initialSettings), 0o600); err != nil {
		t.Fatal(err)
	}
	installPayload, _ := json.Marshal(map[string]any{
		"hook_script": ladyboxClaudeHookScript,
		"targets":     []string{".claude/settings.json"},
	})
	for run := 0; run < 2; run++ {
		icmd := exec.Command(pyPath, "-I", "-c", guestInstallHooksPython)
		icmd.Env = append(os.Environ(), "HOME="+homeDir)
		icmd.Stdin = bytes.NewReader(installPayload)
		if iout, ierr := icmd.CombinedOutput(); ierr != nil {
			t.Fatalf("guestInstallHooksPython run %d failed: %v\n%s", run, ierr, string(iout))
		}
	}
	rawSettings, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	var settingsMap map[string]any
	if err := json.Unmarshal(rawSettings, &settingsMap); err != nil {
		t.Fatal(err)
	}
	if settingsMap["theme"] != "dark" {
		t.Fatalf("expected existing settings keys preserved: %s", string(rawSettings))
	}
	hooksMap := settingsMap["hooks"].(map[string]any)
	stopHooks := hooksMap["Stop"].([]any)
	if len(stopHooks) != 2 {
		t.Fatalf("expected user Stop hook + 1 LadyBox hook (no duplicates), got %d: %s", len(stopHooks), string(rawSettings))
	}
	if !strings.Contains(string(rawSettings), "/usr/local/bin/my-user-hook") || !strings.Contains(string(rawSettings), "PreToolUse") {
		t.Fatalf("existing user hooks were lost: %s", string(rawSettings))
	}
	helperInfo, err := os.Stat(filepath.Join(homeDir, ".local/share/workbench/ladybox-claude-hook.py"))
	if err != nil || helperInfo.Mode().Perm()&0o100 == 0 {
		t.Fatalf("expected executable hook helper script, err=%v mode=%v", err, helperInfo)
	}
}

func TestSessionManagePinRenameDeleteAndPersistence(t *testing.T) {
	profile := t.TempDir()
	proj := filepath.Join(t.TempDir(), "repo-alpha")
	otherProj := filepath.Join(t.TempDir(), "repo-unauth")
	_ = os.MkdirAll(proj, 0o755)
	_ = os.MkdirAll(otherProj, 0o755)

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	scannerReply, _ := json.Marshal(rawGuestSessionsReply{
		ConfigDir: "/home/dev/.claude",
		Sessions: []rawGuestSessionEntry{
			{ID: "sess-newer", Title: "Newer task", Workspace: "/workspace/repo-alpha", UpdatedAt: float64(now.Add(-30 * time.Second).Unix())},
			{ID: "sess-older", Title: "Older task", Workspace: "/workspace/repo-alpha", UpdatedAt: float64(now.Add(-2 * time.Hour).Unix())},
			{ID: "sess-del01", Title: "Delete me", Workspace: "/workspace/repo-alpha", UpdatedAt: float64(now.Add(-1 * time.Hour).Unix())},
		},
	})

	var deleteCalled bool
	var deleteScript string
	guest := &mockGuest{
		workspace: proj,
		quickFn: func(_ context.Context, script string) ([]byte, error) {
			if strings.Contains(script, "candidate.unlink()") {
				deleteCalled = true
				deleteScript = script
				return nil, nil
			}
			return scannerReply, nil
		},
	}

	svc := New(Deps{
		Runtime:  &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{proj}},
		Guest:    guest,
		Now:      func() time.Time { return now },
	})
	defer svc.Close()
	router := newTestAPIRouter(svc)

	postManage := func(body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/sessions/manage", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// 1. Unauthorized project rejected.
	if w := postManage(map[string]any{"project": otherProj, "session_id": "sess-older", "action": "pin"}); w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized project, got %d %s", w.Code, w.Body.String())
	}

	// 2. Invalid session IDs (traversal / short / special chars) rejected.
	for _, badID := range []string{"../etc", "abc", "sess/1234", "sess 1234", "sess.jsonl"} {
		if w := postManage(map[string]any{"project": proj, "session_id": badID, "action": "delete"}); w.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for bad session_id %q, got %d %s", badID, w.Code, w.Body.String())
		}
	}

	// 3. Empty rename title rejected.
	if w := postManage(map[string]any{"project": proj, "session_id": "sess-older", "action": "rename", "title": "   \n\t "}); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for blank title, got %d %s", w.Code, w.Body.String())
	}

	// 4. Pin & rename older session -> pinned sorts above newer session and title overridden.
	wPin := postManage(map[string]any{"project": proj, "session_id": "sess-older", "action": "pin"})
	if wPin.Code != http.StatusOK {
		t.Fatalf("pin failed: %d %s", wPin.Code, wPin.Body.String())
	}
	wRename := postManage(map[string]any{"project": proj, "session_id": "sess-older", "action": "rename", "title": "核心重构任务"})
	if wRename.Code != http.StatusOK {
		t.Fatalf("rename failed: %d %s", wRename.Code, wRename.Body.String())
	}

	// Verify 0600 permissions on ide-session-meta.json.
	metaInfo, err := os.Stat(filepath.Join(profile, sessionMetaFileName))
	if err != nil {
		t.Fatalf("expected ide-session-meta.json to exist: %v", err)
	}
	if metaInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 mode on ide-session-meta.json, got %o", metaInfo.Mode().Perm())
	}

	// 5. Delete sess-del01 -> archived + guest delete script invoked + poll woken.
	// Drain pollWake first.
	select {
	case <-svc.pollWake:
	default:
	}
	wDel := postManage(map[string]any{"project": proj, "session_id": "sess-del01", "action": "delete"})
	if wDel.Code != http.StatusOK {
		t.Fatalf("delete failed: %d %s", wDel.Code, wDel.Body.String())
	}
	if !deleteCalled || !strings.Contains(deleteScript, "python3") {
		t.Fatalf("expected guest delete script invocation")
	}
	select {
	case <-svc.pollWake:
	default:
		t.Fatal("expected triggerSessionPoll wakeup after session delete")
	}

	// 6. Verify scanGuestSessions merges metadata, filters archived, and sorts pinned first.
	listResp, err := svc.scanGuestSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	sessions := listResp.Projects[0].Sessions
	if len(sessions) != 2 {
		t.Fatalf("expected 2 visible sessions after deleting 1, got %+v", sessions)
	}
	if sessions[0].ID != "sess-older" || !sessions[0].Pinned || sessions[0].Title != "核心重构任务" || sessions[0].CustomTitle != "核心重构任务" {
		t.Fatalf("expected pinned renamed session first, got %+v", sessions[0])
	}
	if sessions[1].ID != "sess-newer" || sessions[1].Pinned {
		t.Fatalf("expected newer unpinned session second, got %+v", sessions[1])
	}

	// 7. Unpin restores chronological order and serializes pinned=false.
	wUnpin := postManage(map[string]any{"project": proj, "session_id": "sess-older", "action": "unpin"})
	if wUnpin.Code != http.StatusOK || !strings.Contains(wUnpin.Body.String(), `"pinned":false`) {
		t.Fatalf("unpin unexpected response: %d %s", wUnpin.Code, wUnpin.Body.String())
	}

	// 8. Reload fresh Service from persisted ide-session-meta.json.
	svc2 := New(Deps{
		Runtime:  &mockRuntime{profile: profile, origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{proj}},
		Guest:    guest,
		Now:      func() time.Time { return now },
	})
	defer svc2.Close()
	listResp2, err := svc2.scanGuestSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	s2 := listResp2.Projects[0].Sessions
	if len(s2) != 2 || s2[0].ID != "sess-newer" || s2[1].ID != "sess-older" || s2[1].Title != "核心重构任务" {
		t.Fatalf("unexpected reloaded sessions: %+v", s2)
	}
}

func TestGuestDeleteSessionPythonSafeRemoval(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}
	homeDir := t.TempDir()
	projDir := filepath.Join(homeDir, ".claude", "projects", "-workspace-demo")
	_ = os.MkdirAll(projDir, 0o755)
	target := filepath.Join(projDir, "sess-delete-1.jsonl")
	other := filepath.Join(projDir, "sess-other-2.jsonl")
	_ = os.WriteFile(target, []byte(`{"type":"user","cwd":"/workspace/demo","message":{"content":"hi"}}`+"\n"), 0o600)
	_ = os.WriteFile(other, []byte(`{"type":"user","cwd":"/workspace/other","message":{"content":"hi"}}`+"\n"), 0o600)

	payload, _ := json.Marshal(map[string]any{
		"session_id": "sess-delete-1",
		"workspace":  "/workspace/demo",
		"config_dir": filepath.Join(homeDir, ".claude"),
	})
	cmd := exec.Command(pyPath, "-I", "-c", guestDeleteSessionPython)
	cmd.Env = append(os.Environ(), "HOME="+homeDir)
	cmd.Stdin = bytes.NewReader(payload)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("guestDeleteSessionPython failed: %v\n%s", err, string(out))
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("expected target session JSONL removed, stat err=%v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("expected unrelated session untouched: %v", err)
	}
}

func TestProjectAttachmentsSaveSanitizeSizeAndGitExclude(t *testing.T) {
	proj := filepath.Join(t.TempDir(), "demo-repo")
	nonGitProj := filepath.Join(t.TempDir(), "plain-dir")
	unauthProj := filepath.Join(t.TempDir(), "unauth-dir")
	_ = os.MkdirAll(filepath.Join(proj, ".git"), 0o755)
	_ = os.MkdirAll(nonGitProj, 0o755)
	_ = os.MkdirAll(unauthProj, 0o755)

	trackedGitignore := "node_modules/\n"
	_ = os.WriteFile(filepath.Join(proj, ".gitignore"), []byte(trackedGitignore), 0o644)

	now := time.Date(2026, 12, 6, 12, 30, 45, 0, time.UTC)
	svc := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{proj, nonGitProj}},
		Now:      func() time.Time { return now },
	})
	defer svc.Close()
	router := newTestAPIRouter(svc)

	postAttach := func(body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/attachments", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// 1. Unauthorized project rejected.
	if w := postAttach(map[string]any{
		"project":     unauthProj,
		"name":        "a.png",
		"mime_type":   "image/png",
		"data_base64": base64.StdEncoding.EncodeToString([]byte("png")),
	}); w.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d %s", w.Code, w.Body.String())
	}

	// 2. Traversal + control characters in filename are sanitized strictly inside .ladybox-tmp.
	pngBytes := []byte("\x89PNG\r\n\x1a\nhello-image")
	w := postAttach(map[string]any{
		"project":     proj,
		"name":        "../../etc/\x00screen\nshot:1.png",
		"mime_type":   "image/png",
		"data_base64": "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes),
	})
	if w.Code != http.StatusOK {
		t.Fatalf("attachment upload failed: %d %s", w.Code, w.Body.String())
	}
	var resp IDEAttachmentResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK || resp.SizeBytes != int64(len(pngBytes)) {
		t.Fatalf("unexpected attachment response: %+v", resp)
	}
	if !strings.HasPrefix(resp.RelativePath, ".ladybox-tmp/20261206-123045-") || strings.Contains(resp.RelativePath, "..") {
		t.Fatalf("unexpected relative path: %q", resp.RelativePath)
	}
	if !strings.HasPrefix(resp.GuestPath, "/workspace/demo-repo/.ladybox-tmp/") {
		t.Fatalf("unexpected guest path: %q", resp.GuestPath)
	}
	savedData, err := os.ReadFile(resp.HostPath)
	if err != nil || !bytes.Equal(savedData, pngBytes) {
		t.Fatalf("saved content mismatch: err=%v len=%d", err, len(savedData))
	}

	// 3. .git/info/exclude created with .ladybox-tmp/ and .gitignore untouched.
	excludeRaw, err := os.ReadFile(filepath.Join(proj, ".git", "info", "exclude"))
	if err != nil || !strings.Contains(string(excludeRaw), ".ladybox-tmp/") {
		t.Fatalf("expected .ladybox-tmp/ in .git/info/exclude, err=%v content=%q", err, string(excludeRaw))
	}
	// Second upload must not duplicate exclude line and must pick unique filename.
	w2 := postAttach(map[string]any{
		"project":     proj,
		"name":        "screen_shot_1.png",
		"mime_type":   "image/png",
		"data_base64": base64.StdEncoding.EncodeToString(pngBytes),
	})
	if w2.Code != http.StatusOK {
		t.Fatalf("second upload failed: %d %s", w2.Code, w2.Body.String())
	}
	excludeRaw2, _ := os.ReadFile(filepath.Join(proj, ".git", "info", "exclude"))
	if strings.Count(string(excludeRaw2), ".ladybox-tmp/") != 1 {
		t.Fatalf("expected single .ladybox-tmp/ exclude entry, got:\n%s", string(excludeRaw2))
	}
	giRaw, _ := os.ReadFile(filepath.Join(proj, ".gitignore"))
	if string(giRaw) != trackedGitignore {
		t.Fatalf(".gitignore must NEVER be modified, got %q", string(giRaw))
	}

	// 4. Non-git project succeeds without creating .git.
	wNonGit := postAttach(map[string]any{
		"project":     nonGitProj,
		"name":        "paste",
		"mime_type":   "image/webp",
		"data_base64": base64.StdEncoding.EncodeToString([]byte("webp-data")),
	})
	if wNonGit.Code != http.StatusOK {
		t.Fatalf("non-git upload failed: %d %s", wNonGit.Code, wNonGit.Body.String())
	}
	var ngResp IDEAttachmentResponse
	_ = json.Unmarshal(wNonGit.Body.Bytes(), &ngResp)
	if !strings.HasSuffix(ngResp.RelativePath, ".webp") {
		t.Fatalf("expected .webp inferred from mime_type, got %q", ngResp.RelativePath)
	}
	if _, err := os.Stat(filepath.Join(nonGitProj, ".git")); !os.IsNotExist(err) {
		t.Fatalf("must not create .git in non-git project")
	}

	// 5. Symlinked .ladybox-tmp directory is refused.
	symProj := filepath.Join(t.TempDir(), "sym-proj")
	escapeDir := t.TempDir()
	_ = os.MkdirAll(symProj, 0o755)
	_ = os.Symlink(escapeDir, filepath.Join(symProj, attachmentDirName))
	svcSym := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: &mockProjects{authorized: []string{symProj}},
	})
	defer svcSym.Close()
	if _, symErr := svcSym.saveProjectAttachment(IDEAttachmentRequest{
		Project:    symProj,
		Name:       "x.png",
		MimeType:   "image/png",
		DataBase64: base64.StdEncoding.EncodeToString([]byte("abc")),
	}); symErr == nil {
		t.Fatal("expected symlinked .ladybox-tmp dir to be rejected")
	}

	// 6. Oversized attachment (> 20 MiB) rejected with 413.
	tooBig := make([]byte, maxAttachmentBytes+1024)
	wBig := postAttach(map[string]any{
		"project":     proj,
		"name":        "huge.bin",
		"mime_type":   "application/octet-stream",
		"data_base64": base64.StdEncoding.EncodeToString(tooBig),
	})
	if wBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >20MB attachment, got %d %s", wBig.Code, wBig.Body.String())
	}
}

func runTestGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.com",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.com",
		"GIT_TERMINAL_PROMPT=0",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func newInProcessGuestdRPCGuest(t *testing.T, guestToHost map[string]string, quickFn func(context.Context, string) ([]byte, error)) *mockRPCGuest {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	cConn, sConn := net.Pipe()
	go func() {
		_ = guestd.ServeStream(ctx, sConn, sConn)
		_ = sConn.Close()
	}()
	client := guestd.NewClient(cConn, cConn, cConn)
	t.Cleanup(func() {
		cancel()
		_ = client.Close()
		_ = sConn.Close()
	})

	remap := func(ws string) string {
		if mapped, ok := guestToHost[ws]; ok {
			return mapped
		}
		return ws
	}
	return &mockRPCGuest{
		mockGuest: mockGuest{quickFn: quickFn},
		rpcFn: func(callCtx context.Context, method string, params any, out any) error {
			switch p := params.(type) {
			case guestd.IDEGitDiffRequest:
				p.Workspace = remap(p.Workspace)
				return client.Call(callCtx, method, p, out)
			case guestd.IDEGitRevertRequest:
				p.Workspace = remap(p.Workspace)
				return client.Call(callCtx, method, p, out)
			default:
				return client.Call(callCtx, method, params, out)
			}
		},
	}
}

func TestGitDiffAndSingleFileRevert(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}

	repoDir := filepath.Join(t.TempDir(), "git-proj")
	nonGitDir := filepath.Join(t.TempDir(), "no-git")
	outsideDir := t.TempDir()
	_ = os.MkdirAll(repoDir, 0o755)
	_ = os.MkdirAll(nonGitDir, 0o755)
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("keep-me"), 0o644)

	runTestGit(t, repoDir, "init", "-b", "main")
	_ = os.WriteFile(filepath.Join(repoDir, "app.go"), []byte("package main\n\nfunc main() {}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "staged.txt"), []byte("line1\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "large.txt"), []byte("init\n"), 0o644)
	runTestGit(t, repoDir, "add", ".")
	runTestGit(t, repoDir, "commit", "-m", "initial")

	// Modify tracked app.go (unstaged), stage change to staged.txt, create large diff, untracked text & binary.
	_ = os.WriteFile(filepath.Join(repoDir, "app.go"), []byte("package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"hi\") }\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "staged.txt"), []byte("line1\nline2\n"), 0o644)
	runTestGit(t, repoDir, "add", "staged.txt")
	_ = os.WriteFile(filepath.Join(repoDir, "notes.txt"), []byte("hello\nworld\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "blob.bin"), []byte{0x00, 0x01, 0x02, 0xff}, 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "large.txt"), []byte(strings.Repeat("0123456789abcdef\n", 5000)), 0o644)
	_ = os.MkdirAll(filepath.Join(repoDir, "sub"), 0o755)
	_ = os.Symlink(outsideDir, filepath.Join(repoDir, "sub", "escape"))

	projects := &mockProjects{authorized: []string{repoDir, nonGitDir}}
	guest := newInProcessGuestdRPCGuest(t, map[string]string{
		projects.CLIWorkspace(repoDir):   repoDir,
		projects.CLIWorkspace(nonGitDir): nonGitDir,
	}, nil)

	svc := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: projects,
		Guest:    guest,
	})
	defer svc.Close()
	router := newTestAPIRouter(svc)

	// 1. Non-git project returns is_git_repo=false cleanly.
	reqNonGit := httptest.NewRequest(http.MethodGet, "http://localhost:17777/api/ide/diff?project="+url.QueryEscape(nonGitDir), nil)
	wNonGit := httptest.NewRecorder()
	router.ServeHTTP(wNonGit, reqNonGit)
	if wNonGit.Code != http.StatusOK {
		t.Fatalf("non-git diff failed: %d %s", wNonGit.Code, wNonGit.Body.String())
	}
	var ngResp IDEDiffResponse
	_ = json.Unmarshal(wNonGit.Body.Bytes(), &ngResp)
	if ngResp.IsGitRepo || ngResp.DirtyCount != 0 || ngResp.Files == nil {
		t.Fatalf("unexpected non-git diff response: %+v", ngResp)
	}

	// 2. Git project returns branch, dirty count, stats, binary flag, and truncated large diff.
	reqDiff := httptest.NewRequest(http.MethodGet, "http://localhost:17777/api/ide/diff?project="+url.QueryEscape(repoDir), nil)
	wDiff := httptest.NewRecorder()
	router.ServeHTTP(wDiff, reqDiff)
	if wDiff.Code != http.StatusOK {
		t.Fatalf("git diff failed: %d %s", wDiff.Code, wDiff.Body.String())
	}
	var diffResp IDEDiffResponse
	if err := json.Unmarshal(wDiff.Body.Bytes(), &diffResp); err != nil {
		t.Fatal(err)
	}
	if !diffResp.IsGitRepo || diffResp.Branch != "main" || diffResp.DirtyCount < 5 {
		t.Fatalf("unexpected git diff summary: %+v", diffResp)
	}
	byPath := map[string]IDEDiffFile{}
	for _, f := range diffResp.Files {
		byPath[f.Path] = f
	}
	if f, ok := byPath["app.go"]; !ok || f.Status != "modified" || f.Staged || !strings.Contains(f.Diff, `fmt.Println`) {
		t.Fatalf("unexpected app.go diff: %+v", f)
	}
	if f, ok := byPath["staged.txt"]; !ok || !f.Staged || f.Insertions != 1 {
		t.Fatalf("unexpected staged.txt diff: %+v", f)
	}
	if f, ok := byPath["notes.txt"]; !ok || f.Status != "untracked" || f.Insertions != 2 || !strings.Contains(f.Diff, "+hello") {
		t.Fatalf("unexpected notes.txt diff: %+v", f)
	}
	if f, ok := byPath["blob.bin"]; !ok || !f.Binary || f.Diff != "" {
		t.Fatalf("expected binary flag on blob.bin: %+v", f)
	}
	if f, ok := byPath["large.txt"]; !ok || !strings.Contains(f.Diff, "diff truncated") || len(f.Diff) > maxDiffFileBytes+128 {
		t.Fatalf("expected large.txt diff capped at 64KB, len=%d", len(f.Diff))
	}

	postRevert := func(project, path string) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(map[string]string{"project": project, "path": path})
		req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/diff/revert", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// 3. Path traversal, .git access, and symlink escape MUST be rejected.
	for _, badPath := range []string{
		"../secret.txt",
		"/etc/passwd",
		"sub/../../secret.txt",
		".git/config",
		".GIT/HEAD",
		"sub\\notes.txt",
		"sub/escape/secret.txt",
		".",
	} {
		w := postRevert(repoDir, badPath)
		if w.Code != http.StatusBadRequest && w.Code != http.StatusForbidden {
			t.Fatalf("expected 400/403 for bad revert path %q, got %d %s", badPath, w.Code, w.Body.String())
		}
	}
	// Verify outside file untouched.
	if b, err := os.ReadFile(filepath.Join(outsideDir, "secret.txt")); err != nil || string(b) != "keep-me" {
		t.Fatalf("outside file must be untouched: err=%v content=%q", err, string(b))
	}

	// 4. Revert tracked modified file app.go.
	if w := postRevert(repoDir, "app.go"); w.Code != http.StatusOK {
		t.Fatalf("revert app.go failed: %d %s", w.Code, w.Body.String())
	}
	if b, _ := os.ReadFile(filepath.Join(repoDir, "app.go")); string(b) != "package main\n\nfunc main() {}\n" {
		t.Fatalf("app.go was not reverted to HEAD: %q", string(b))
	}

	// 5. Revert staged file staged.txt (unstages and restores HEAD).
	if w := postRevert(repoDir, "staged.txt"); w.Code != http.StatusOK {
		t.Fatalf("revert staged.txt failed: %d %s", w.Code, w.Body.String())
	}
	if b, _ := os.ReadFile(filepath.Join(repoDir, "staged.txt")); string(b) != "line1\n" {
		t.Fatalf("staged.txt was not reverted to HEAD: %q", string(b))
	}

	// 6. Revert untracked file notes.txt deletes only notes.txt.
	if w := postRevert(repoDir, "notes.txt"); w.Code != http.StatusOK {
		t.Fatalf("revert notes.txt failed: %d %s", w.Code, w.Body.String())
	}
	if _, err := os.Stat(filepath.Join(repoDir, "notes.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected untracked notes.txt deleted, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "blob.bin")); err != nil {
		t.Fatalf("other untracked files must remain untouched: %v", err)
	}
}

func TestGitDiffAndRevertRefuseHostExecutionAndMaliciousConfig(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "host-untrusted-repo")
	sentinel := filepath.Join(t.TempDir(), "host-rce-sentinel")
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".git", "config"), []byte("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tfsmonitor = /bin/sh -c 'touch "+sentinel+"'\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "a.txt"), []byte("dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Without a running guest RPC channel, host MUST return 503 and NEVER execute host git.
	for _, tc := range []struct {
		name    string
		running bool
		guest   *mockGuest
	}{
		{name: "nil_guest", running: true, guest: nil},
		{name: "vm_stopped", running: false, guest: &mockGuest{}},
		{name: "guest_without_rpc", running: true, guest: &mockGuest{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps := Deps{
				Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: tc.running, running: tc.running},
				Projects: &mockProjects{authorized: []string{repoDir}},
			}
			if tc.guest != nil {
				deps.Guest = tc.guest
			}
			svc := New(deps)
			defer svc.Close()
			router := newTestAPIRouter(svc)

			wDiff := httptest.NewRecorder()
			router.ServeHTTP(wDiff, httptest.NewRequest(http.MethodGet, "http://localhost:17777/api/ide/diff?project="+url.QueryEscape(repoDir), nil))
			if wDiff.Code != http.StatusServiceUnavailable {
				t.Fatalf("expected 503 for host diff without guest RPC, got %d %s", wDiff.Code, wDiff.Body.String())
			}

			rawRev, _ := json.Marshal(map[string]string{"project": repoDir, "path": "a.txt"})
			reqRev := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/diff/revert", bytes.NewReader(rawRev))
			reqRev.Header.Set("Content-Type", "application/json")
			wRev := httptest.NewRecorder()
			router.ServeHTTP(wRev, reqRev)
			if wRev.Code != http.StatusServiceUnavailable {
				t.Fatalf("expected 503 for host revert without guest RPC, got %d %s", wRev.Code, wRev.Body.String())
			}
		})
	}
	if _, err := os.Stat(sentinel); err == nil {
		t.Fatalf("SECURITY FAILURE: host git executed malicious fsmonitor and created %s", sentinel)
	}

	// 2. Defense-in-depth helper MUST strictly reject restore/checkout/mutating subcommands
	// and force gitx.Untrusted + hardened config flags on read-only commands.
	for _, forbidden := range [][]string{
		{"restore", "--staged", "--worktree", "--", "a.txt"},
		{"checkout", "HEAD", "--", "a.txt"},
		{"reset", "-q", "HEAD", "--", "a.txt"},
		{"rm", "--cached", "-f", "--", "a.txt"},
		{"clean", "-fd"},
		{"config", "core.fsmonitor", "true"},
		{"diff", "--ext-diff", "HEAD"},
		{"diff", "--textconv", "HEAD"},
	} {
		if _, err := newUntrustedReadOnlyGitCmd(context.Background(), repoDir, forbidden...); !errors.Is(err, errHostGitMutationForbidden) {
			t.Fatalf("expected errHostGitMutationForbidden for %v, got %v", forbidden, err)
		}
	}
	cmd, err := newUntrustedReadOnlyGitCmd(context.Background(), repoDir, "diff", "--no-color", "HEAD", "--", "a.txt")
	if err != nil {
		t.Fatalf("expected read-only diff command allowed, got %v", err)
	}
	for _, must := range []string{
		"--no-pager",
		"safe.bareRepository=explicit",
		"core.hooksPath=/dev/null",
		"core.fsmonitor=false",
		"core.pager=cat",
		"diff.external=false",
		"protocol.ext.allow=never",
		"--no-ext-diff",
		"--no-textconv",
	} {
		if !slices.Contains(cmd.Args, must) {
			t.Fatalf("hardened read-only git cmd missing %q: %v", must, cmd.Args)
		}
	}
}

func TestProjectHandoffAndSecretRedaction(t *testing.T) {
	// 1. Direct redaction checks for all sensitive token classes.
	secretSample := strings.Join([]string{
		"ANTHROPIC_API_KEY=sk-ant-api03-AAAABBBBCCCCDDDD11112222",
		"OPENAI=sk-proj-99998888777766665555",
		"Authorization: Bearer super_secret_token_value_12345",
		"Cookie: sessionKey=sk-ant-sid01-xyz987654321; theme=dark",
		"ghp_1234567890abcdefABCDEF123456",
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
	}, "\n")
	redacted := redactSensitiveText(secretSample)
	for _, leaked := range []string{
		"AAAABBBBCCCCDDDD",
		"9999888877776666",
		"super_secret_token_value_12345",
		"xyz987654321",
		"ghp_1234567890",
		"MIIEowIBAAKCAQEA",
	} {
		if strings.Contains(redacted, leaked) {
			t.Fatalf("secret %q leaked after redaction:\n%s", leaked, redacted)
		}
	}

	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}

	// 2. Real git repo + real Python turn extraction over 8 turns (bounded to last 6 + redacted).
	repoDir := filepath.Join(t.TempDir(), "handoff-repo")
	_ = os.MkdirAll(repoDir, 0o755)
	runTestGit(t, repoDir, "init", "-b", "feat/handoff")
	_ = os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# demo\n"), 0o644)
	runTestGit(t, repoDir, "add", ".")
	runTestGit(t, repoDir, "commit", "-m", "init")
	_ = os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# demo updated\n"), 0o644)

	homeDir := t.TempDir()
	projStore := filepath.Join(homeDir, ".claude", "projects", "-workspace-handoff-repo")
	_ = os.MkdirAll(projStore, 0o755)
	jsonlLines := []string{
		`{"type":"custom-title","customTitle":"调试 Token sk-ant-api03-LEAKEDTITLE1234"}`,
		`{"type":"user","cwd":"/workspace/handoff-repo","message":{"content":"Turn 1 old"}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"Reply 1 old"}]}}`,
		`{"type":"user","cwd":"/workspace/handoff-repo","message":{"content":"Turn 2 <system-reminder>ignore</system-reminder> 检查登录"}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"Reply 2 使用 Bearer secret_bearer_99999999"}]}}`,
		`{"type":"user","cwd":"/workspace/handoff-repo","message":{"content":"Turn 3 Cookie sessionKey=sk-ant-sid01-SECRETCOOKIE"}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"Reply 3 已定位问题"}]}}`,
		`{"type":"user","cwd":"/workspace/handoff-repo","message":{"content":"Turn 4 请继续修测试"}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"Reply 4 下一步更新 handoff.go"}]}}`,
	}
	_ = os.WriteFile(filepath.Join(projStore, "sess-handoff-1.jsonl"), []byte(strings.Join(jsonlLines, "\n")+"\n"), 0o600)

	projects := &mockProjects{authorized: []string{repoDir}}
	guest := newInProcessGuestdRPCGuest(t, map[string]string{
		projects.CLIWorkspace(repoDir): repoDir,
	}, func(ctx context.Context, script string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "bash", "-c", strings.ReplaceAll(script, "/usr/bin/python3", pyPath))
		cmd.Env = append(os.Environ(), "HOME="+homeDir)
		return cmd.CombinedOutput()
	})
	guest.workspace = repoDir

	svc := New(Deps{
		Runtime:  &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777", ready: true, running: true},
		Projects: projects,
		Guest:    guest,
	})
	defer svc.Close()
	router := newTestAPIRouter(svc)

	rawReq, _ := json.Marshal(IDEHandoffRequest{
		Project:   repoDir,
		SessionID: "sess-handoff-1",
	})
	req := httptest.NewRequest(http.MethodPost, "http://localhost:17777/api/ide/handoff", bytes.NewReader(rawReq))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("handoff failed: %d %s", w.Code, w.Body.String())
	}
	var resp IDEHandoffResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK || resp.ProjectName != "handoff-repo" || resp.Branch != "feat/handoff" {
		t.Fatalf("unexpected handoff header: %+v", resp)
	}
	if len(resp.ChangedFiles) != 1 || resp.ChangedFiles[0] != "README.md" {
		t.Fatalf("unexpected changed_files: %+v", resp.ChangedFiles)
	}
	// Verify bounded to last 6 turns (Turn 1 dropped, Turn 2..Reply 4 retained).
	if strings.Contains(resp.Summary, "Turn 1 old") {
		t.Fatalf("expected oldest turns beyond last 6 omitted:\n%s", resp.Summary)
	}
	if !strings.Contains(resp.Summary, "下一步更新 handoff.go") || !strings.Contains(resp.Summary, "README.md") {
		t.Fatalf("expected recent turn and git file in summary:\n%s", resp.Summary)
	}
	// Verify zero secret leakage in title or summary.
	for _, secret := range []string{"LEAKEDTITLE1234", "secret_bearer_99999999", "SECRETCOOKIE"} {
		if strings.Contains(resp.Summary, secret) || strings.Contains(resp.SessionTitle, secret) {
			t.Fatalf("secret %q leaked in handoff response: title=%q summary=%q", secret, resp.SessionTitle, resp.Summary)
		}
	}
}

func TestBuildChromeJSInsertPromptHandler(t *testing.T) {
	js := buildChromeJS(ModePure, "http://localhost:17777")
	for _, want := range []string{
		`ladybox:insertPrompt`,
		`ladybox:insertPromptResult`,
		`insertText`,
	} {
		if !strings.Contains(js, want) {
			t.Fatalf("chrome.js missing %q", want)
		}
	}

	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	harness := `
const vm = require("node:vm");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const js = fs.readFileSync(0, "utf8");

function makeHarness(docSetup) {
  const listeners = {};
  const posted = [];
  const sandbox = {
    navigator: { platform: "MacIntel" },
    document: Object.assign({
      readyState: "complete",
      documentElement: { dataset: {}, appendChild() {} },
      head: { appendChild() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({}),
      addEventListener() {},
    }, docSetup),
    Event: function(name, opts) { this.type = name; this.bubbles = !!(opts && opts.bubbles); },
    InputEvent: function(name, opts) { this.type = name; Object.assign(this, opts || {}); },
    MutationObserver: function() { this.observe = () => {}; },
    setTimeout: () => 0,
    fetch: () => Promise.resolve({ ok: false }),
    window: null,
  };
  sandbox.window = {
    name: "ide-frame",
    Event: sandbox.Event,
    InputEvent: sandbox.InputEvent,
    parent: {
      postMessage(msg, origin) { posted.push(JSON.parse(JSON.stringify({ msg, origin }))); },
    },
    addEventListener(type, fn, capture) {
      listeners[type] = listeners[type] || [];
      listeners[type].push({ fn, capture: !!capture });
    },
    dispatchEvent() {},
  };
  vm.runInNewContext(js, sandbox);
  return {
    posted,
    send(origin, data) {
      for (const l of listeners.message || []) l.fn({ origin, data });
    },
  };
}

// 1. Untrusted origin is completely ignored.
{
  let focused = false;
  const ta = {
    tagName: "TEXTAREA",
    value: "hello ",
    selectionStart: 6,
    selectionEnd: 6,
    focus() { focused = true; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    dispatchEvent() {},
  };
  const h = makeHarness({ activeElement: ta });
  h.send("http://evil.example", { type: "ladybox:insertPrompt", text: "@.ladybox-tmp/a.png ", requestId: "r0" });
  assert.equal(focused, false);
  assert.equal(ta.value, "hello ");
  assert.equal(h.posted.length, 0);

  // Valid parent origin inserts text and fires InputEvent + acks ok:true.
  const events = [];
  ta.dispatchEvent = (ev) => events.push(ev);
  h.send("http://localhost:17777", { type: "ladybox:insertPrompt", text: "@.ladybox-tmp/a.png ", requestId: "r1" });
  assert.equal(focused, true);
  assert.equal(ta.value, "hello @.ladybox-tmp/a.png ");
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "input");
  assert.deepEqual(h.posted, [
    { msg: { type: "ladybox:insertPromptResult", ok: true, requestId: "r1" }, origin: "http://localhost:17777" },
  ]);
}

// 2. Skips Monaco hidden .inputarea and inserts into nested same-origin iframe contenteditable.
{
  const monacoArea = {
    tagName: "TEXTAREA",
    classList: { contains: (c) => c === "inputarea" },
    value: "",
  };
  let ceFocused = false;
  let ceEvents = 0;
  const ce = {
    tagName: "DIV",
    isContentEditable: true,
    textContent: "prev ",
    focus() { ceFocused = true; },
    dispatchEvent() { ceEvents += 1; },
  };
  const subDoc = {
    activeElement: null,
    querySelectorAll(sel) {
      if (sel.includes("contenteditable")) return [ce];
      return [];
    },
  };
  const h = makeHarness({
    activeElement: monacoArea,
    querySelectorAll(sel) {
      if (sel === "iframe") return [{ contentDocument: subDoc }];
      return [];
    },
  });
  h.send("http://localhost:17777", { type: "ladybox:insertPrompt", text: "@.ladybox-tmp/b.png ", requestId: "r2" });
  assert.equal(monacoArea.value, "");
  assert.equal(ceFocused, true);
  assert.equal(ce.textContent, "prev @.ladybox-tmp/b.png ");
  assert.equal(ceEvents, 1);
  assert.deepEqual(h.posted, [
    { msg: { type: "ladybox:insertPromptResult", ok: true, requestId: "r2" }, origin: "http://localhost:17777" },
  ]);
}

// 3. Cross-origin iframe throwing SecurityError posts ok:false for clipboard fallback.
{
  const crossOriginFrame = {
    get contentDocument() { throw new Error("SecurityError"); },
  };
  const h = makeHarness({
    activeElement: null,
    querySelectorAll(sel) {
      if (sel === "iframe") return [crossOriginFrame];
      return [];
    },
  });
  h.send("http://localhost:17777", { type: "ladybox:insertPrompt", text: "@.ladybox-tmp/c.png ", requestId: "r3" });
  assert.deepEqual(h.posted, [
    { msg: { type: "ladybox:insertPromptResult", ok: false, requestId: "r3" }, origin: "http://localhost:17777" },
  ]);
}
`
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodePath, "-e", harness)
	cmd.Stdin = strings.NewReader(js)
	if out, runErr := cmd.CombinedOutput(); runErr != nil {
		t.Fatalf("chrome.js insertPrompt behavioral test failed: %v\n%s", runErr, string(out))
	}
}

func TestIDERoutesOpenAPISpecRegistration(t *testing.T) {
	svc := New(Deps{
		Runtime: &mockRuntime{profile: t.TempDir(), origin: "http://localhost:17777"},
	})
	defer svc.Close()

	reg := openapi.NewRegistry("test", "0.0.1")
	svc.RegisterRoutes(reg)
	raw, err := reg.SpecJSON()
	if err != nil {
		t.Fatalf("SpecJSON failed: %v", err)
	}
	spec := string(raw)
	for _, want := range []string{
		`"/api/ide/sessions/manage"`,
		`"/api/ide/attachments"`,
		`"/api/ide/diff"`,
		`"/api/ide/diff/revert"`,
		`"/api/ide/handoff"`,
		`"activity_summary"`,
		`"waiting_permission"`,
		`"custom_title"`,
		`"pinned"`,
	} {
		if !strings.Contains(spec, want) {
			t.Fatalf("generated OpenAPI spec missing %s", want)
		}
	}
}
