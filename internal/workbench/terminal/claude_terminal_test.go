package terminal

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func writeTestExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("write executable %s: %v", path, err)
	}
}

func setupFakeBashProfile(t *testing.T, home, binDir, interactiveShellScript string) {
	t.Helper()
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("mkdir home: %v", err)
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	writeTestExecutable(t, filepath.Join(binDir, "bash"), interactiveShellScript)
	if err := os.WriteFile(filepath.Join(home, ".bash_profile"), []byte("export PATH=\""+binDir+":$PATH\"\n"), 0o644); err != nil {
		t.Fatalf("write .bash_profile: %v", err)
	}
}

func TestClaudeTerminalRunsSavedCommandOnceAndReturnsToShell(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script test")
	}
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	binDir := filepath.Join(dir, "bin")
	workDir := filepath.Join(dir, "work")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatalf("mkdir work: %v", err)
	}
	cmdOut := filepath.Join(dir, "command-result")
	shellOut := filepath.Join(dir, "shell-result")

	setupFakeBashProfile(t, home, binDir, "#!/bin/sh\ncase \"$1\" in\n  -i|-il)\n    printf 'shell-returned' >"+shellOut+"\n    exit 0\n    ;;\nesac\nexec /bin/bash \"$@\"\n")

	fakeClaude := filepath.Join(binDir, "claude")
	writeTestExecutable(t, fakeClaude, "#!/bin/sh\nprintf '%s\\n' \"$2\" >"+cmdOut+"\n")

	command := fakeClaude + " --prompt 'argument with spaces; $(not-executed)'"
	script := terminalScript(workDir, "claude", command)

	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(),
		"HOME="+home,
		"PATH="+binDir+":"+os.Getenv("PATH"),
		"TERM=xterm-256color",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("run terminalScript failed: %v\noutput:\n%s", err, string(out))
	}

	gotCmd, err := os.ReadFile(cmdOut)
	if err != nil {
		t.Fatalf("read command-result: %v", err)
	}
	if string(gotCmd) != "argument with spaces; $(not-executed)\n" {
		t.Fatalf("unexpected command-result: %q", string(gotCmd))
	}

	gotShell, err := os.ReadFile(shellOut)
	if err != nil {
		t.Fatalf("read shell-result: %v", err)
	}
	if string(gotShell) != "shell-returned" {
		t.Fatalf("unexpected shell-result: %q", string(gotShell))
	}
}

func TestClaudeTerminalPreferenceValidationAndPersistence(t *testing.T) {
	cfg := cage.DefaultConfig()
	h := newTerminalHarness(t)
	profile := t.TempDir()

	good := "claude --continue --model sonnet"
	h.prefs.mu.Lock()
	h.prefs.command = good
	h.prefs.mu.Unlock()

	view := core.SettingsView(cfg, h.prefs.GetPreferences())
	if view.ClaudeTerminalCommand != good {
		t.Fatalf("expected SettingsView.ClaudeTerminalCommand=%q, got %q", good, view.ClaudeTerminalCommand)
	}
	if got := h.service.claudeTerminalCommand(); got != good {
		t.Fatalf("expected service claudeTerminalCommand=%q, got %q", good, got)
	}

	input := view
	input.Keyboard = "mac"
	input.ClaudeTerminalCommand = good
	_, proposedPrefs, err := core.ProposedSettings(input, cfg, profile)
	if err != nil {
		t.Fatalf("expected valid ClaudeTerminalCommand to succeed, got %v", err)
	}
	if proposedPrefs.ClaudeTerminalCommand != good {
		t.Fatalf("expected proposed ClaudeTerminalCommand=%q, got %q", good, proposedPrefs.ClaudeTerminalCommand)
	}

	for _, bad := range []string{
		"claude\nexit",
		"claude\rexit",
		"claude\x00",
		strings.Repeat("x", 4097),
	} {
		invalid := input
		invalid.ClaudeTerminalCommand = bad
		if _, _, err := core.ProposedSettings(invalid, cfg, profile); err == nil {
			t.Fatalf("expected error for invalid ClaudeTerminalCommand %q", bad)
		}
	}
}

func TestClaudeLoginOutputNeverEntersReconnectHistory(t *testing.T) {
	manager := newManager(t)
	id := strings.Repeat("a", 24)
	selection := core.ClaudeSelection{ID: id, GuestID: id}

	session, err := manager.startSession(terminalChildCommand("echo"), t.TempDir(), "claude-login", selection, nil)
	if err != nil {
		t.Fatalf("startSession: %v", err)
	}
	obs := session.subscribe()
	defer obs.Close()

	if err := session.EnqueueInput(context.Background(), terminalInputLine("private-login-code")); err != nil {
		t.Fatalf("EnqueueInput: %v", err)
	}
	readTerminalUntil(t, obs, "child:private-login-code")

	reconnect := session.subscribe()
	defer reconnect.Close()
	if strings.Contains(string(reconnect.History), "private-login-code") {
		t.Fatalf("expected private login output out of subscribe snapshot, got %q", string(reconnect.History))
	}
	if len(session.History()) != 0 {
		t.Fatalf("expected empty reconnect history for claude-login session, got %d bytes", len(session.History()))
	}

	summary := session.Summary()
	if summary["claude_account_id"] != id {
		t.Fatalf("expected claude_account_id=%q, got %v", id, summary["claude_account_id"])
	}
	if summary["claude_account_source"] != "managed" {
		t.Fatalf("expected claude_account_source=managed, got %v", summary["claude_account_source"])
	}

	existing, err := manager.ExistingClaudeLogin(id, true)
	if err != nil || existing != session {
		t.Fatalf("ExistingClaudeLogin(replace=true) = (%v, %v), want same session", existing, err)
	}
	if _, err := manager.ExistingClaudeLogin(id, false); err == nil {
		t.Fatal("expected ExistingClaudeLogin(replace=false) to error while session is active")
	}

	_ = session.EnqueueInput(context.Background(), terminalInputLine("exit"))
	awaitTerminalSignal(t, session.Done())
}

func TestManagedTerminalPreservesTheSelectedProfileInTheGuestShell(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script test")
	}
	managed := strings.Repeat("a", 24)
	cases := []struct {
		name    string
		guestID string
		want    func(home string) string
	}{
		{
			name:    "default profile preserves custom CLAUDE_CONFIG_DIR",
			guestID: "default",
			want:    func(home string) string { return filepath.Join(home, "custom-config") },
		},
		{
			name:    "managed profile selects managed account config dir",
			guestID: managed,
			want: func(home string) string {
				return filepath.Join(home, ".local", "share", "workbench", "claude-accounts", managed, "config")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			baseDir := t.TempDir()
			home := filepath.Join(baseDir, "home")
			binDir := filepath.Join(baseDir, "bin")
			work := filepath.Join(baseDir, "work")
			if err := os.MkdirAll(work, 0o755); err != nil {
				t.Fatalf("mkdir work: %v", err)
			}
			observedFile := filepath.Join(baseDir, "observed")
			setupFakeBashProfile(t, home, binDir, "#!/bin/sh\ncase \"$1\" in\n  -i|-il)\n    exit 0\n    ;;\nesac\nexec /bin/bash \"$@\"\n")

			recordCmd := "printf '%s' \"$CLAUDE_CONFIG_DIR\" >" + observedFile
			script := managedClaudeTerminalScript(work, recordCmd, tc.guestID, "expected", false)

			cmd := exec.Command("/bin/bash", "-c", script)
			cmd.Env = append(os.Environ(),
				"HOME="+home,
				"PATH="+binDir+":"+os.Getenv("PATH"),
				"CLAUDE_CONFIG_DIR="+filepath.Join(home, "custom-config"),
			)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("run managedClaudeTerminalScript failed: %v\noutput:\n%s", err, string(out))
			}
			got, err := os.ReadFile(observedFile)
			if err != nil {
				t.Fatalf("read observed: %v", err)
			}
			wantDir := tc.want(home)
			if string(got) != wantDir {
				t.Fatalf("CLAUDE_CONFIG_DIR = %q, want %q", string(got), wantDir)
			}
		})
	}
}

func TestClaudeTerminalSourceSurvivesAdoptingAnIndependentProfile(t *testing.T) {
	manager := newManager(t)

	defaultSess, err := manager.startSession(terminalChildCommand("echo"), t.TempDir(), "claude", core.ClaudeSelection{
		ID:      "default",
		GuestID: "default",
	}, nil)
	if err != nil {
		t.Fatalf("start default session: %v", err)
	}
	if got := defaultSess.Summary()["claude_account_source"]; got != "default" {
		t.Fatalf("expected source=default, got %v", got)
	}

	managedID := strings.Repeat("b", 24)
	managedSess, err := manager.startSession(terminalChildCommand("echo"), t.TempDir(), "claude", core.ClaudeSelection{
		ID:      managedID,
		GuestID: managedID,
	}, nil)
	if err != nil {
		t.Fatalf("start managed session: %v", err)
	}
	if got := managedSess.Summary()["claude_account_source"]; got != "managed" {
		t.Fatalf("expected source=managed, got %v", got)
	}
}

func TestDefaultClaudeProbeUsesRegularLoginEnvironment(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script test")
	}
	home := t.TempDir()
	showEnv := filepath.Join(home, "show-environment")
	writeTestExecutable(t, showEnv, "#!/bin/sh\nprintf 'shell-route|%s|%s|%s\\n' \"$HOME\" \"$1\" \"$2\"\n")

	probe := strings.ReplaceAll(claudeSnapshotCommand("default"), "/usr/local/bin/ws-cli-account", "\"$HOME/show-environment\"")
	cmd := exec.Command("/bin/bash", "-c", probe)
	cmd.Env = append(os.Environ(), "HOME="+home)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("run default probe failed: %v\nstdout:\n%s", err, string(out))
	}
	want := "shell-route|" + home + "|snapshot|default"
	if strings.TrimSpace(string(out)) != want {
		t.Fatalf("probe output = %q, want %q", string(out), want)
	}
}

func TestManagedShellTerminalScriptPreservesActiveAccountConfigDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script test")
	}
	baseDir := t.TempDir()
	home := filepath.Join(baseDir, "home")
	binDir := filepath.Join(baseDir, "bin")
	work := filepath.Join(baseDir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir work: %v", err)
	}
	managed := strings.Repeat("c", 24)
	subject := "user@example.com"
	observedFile := filepath.Join(baseDir, "env.txt")
	setupFakeBashProfile(t, home, binDir, "#!/bin/sh\ncase \"$1\" in\n  -i|-il)\n    printf '%s|%s|%s' \"$CLAUDE_CONFIG_DIR\" \"$WS_CLI_ACCOUNT_ID\" \"$WS_CLI_SUBJECT\" >"+observedFile+"\n    exit 0\n    ;;\nesac\nexec /bin/bash \"$@\"\n")

	script := managedShellTerminalScript(work, managed, subject)
	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(), "HOME="+home, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("run managedShellTerminalScript failed: %v\noutput:\n%s", err, string(out))
	}
	got, err := os.ReadFile(observedFile)
	if err != nil {
		t.Fatalf("read env.txt: %v", err)
	}
	want := filepath.Join(home, ".local", "share", "workbench", "claude-accounts", managed, "config") + "|" + managed + "|" + subject
	if string(got) != want {
		t.Fatalf("managed shell env = %q, want %q", string(got), want)
	}
}
