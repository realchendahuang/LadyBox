package terminal

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"al.essio.dev/pkg/shellescape"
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

func TestProviderTerminalScriptsLoadEnvFromFileWithoutLeakingBridgeTokenInArgv(t *testing.T) {
	cfgDir := ".local/share/workbench/claude-providers/magpie-abc123/config"
	claudeScript := providerClaudeTerminalScript("/home/dev/Workspace", "claude", cfgDir)
	shellScript := providerShellTerminalScript("/home/dev/Workspace", cfgDir)

	for name, script := range map[string]string{"claude": claudeScript, "shell": shellScript} {
		if !strings.Contains(script, "/etc/workbench/ide-account.env") {
			t.Fatalf("%s script must source /etc/workbench/ide-account.env: %s", name, script)
		}
		if !strings.Contains(script, "CLAUDE_CONFIG_DIR") || !strings.Contains(script, cfgDir) {
			t.Fatalf("%s script missing CLAUDE_CONFIG_DIR: %s", name, script)
		}
		for _, forbidden := range []string{"ANTHROPIC_AUTH_TOKEN=", "ANTHROPIC_API_KEY=", "export ANTHROPIC_"} {
			if strings.Contains(script, forbidden) {
				t.Fatalf("%s script must not inline bridge token env %q in argv: %s", name, forbidden, script)
			}
		}
	}
}

func TestProviderClaudeWrapperReloadsRotatedTokenFromEnvFile(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "ide-account.env")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestExecutable(t, filepath.Join(binDir, "claude"), "#!/bin/sh\nprintf '%s\\n' \"$ANTHROPIC_AUTH_TOKEN\"\n")
	if err := os.WriteFile(envFile, []byte("ANTHROPIC_AUTH_TOKEN=tok-v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	exports := strings.ReplaceAll(providerEnvExports("cfg-dir"), "/etc/workbench/ide-account.env", envFile)
	// Run claude once (sees tok-v1), rotate the env file to tok-v2, then run claude again in the same shell.
	script := exports + `out1="$(claude)"; printf 'ANTHROPIC_AUTH_TOKEN=tok-v2\n' > ` + envFile + `; out2="$(claude)"; printf '%s|%s' "$out1" "$out2"`
	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wrapper test failed: %v\n%s", err, out)
	}
	if string(out) != "tok-v1|tok-v2" {
		t.Fatalf("wrapper output = %q, want tok-v1|tok-v2", string(out))
	}
}

func TestProviderEnvExportsStrictKeyValueBlocksShellInjectionAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "ide-account.env")
	marker := filepath.Join(dir, "pwned")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestExecutable(t, filepath.Join(binDir, "claude"), "#!/bin/sh\nprintf '%s|%s|%s|%s' \"$ANTHROPIC_BASE_URL\" \"$ANTHROPIC_AUTH_TOKEN\" \"${IDE_ACCOUNT_ID:-}\" \"${EVIL_VAR:-}\"\n")

	// Malicious env file attempting command substitution, semicolon execution, disallowed keys, and quoted values.
	content := strings.Join([]string{
		"# comment line",
		"IDE_ACCOUNT_ID=victim-account",
		"IDE_PROVIDER_ID=prov-1",
		"EVIL_VAR=should-not-export",
		"PATH=/nonexistent-evil",
		"touch " + marker,
		"ANTHROPIC_BASE_URL='http://127.0.0.1:18970'",
		"ANTHROPIC_AUTH_TOKEN=$(touch " + marker + ")",
		"ANTHROPIC_MODEL=`touch " + marker + "`",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}, "\n") + "\n"
	if err := os.WriteFile(envFile, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	exports := strings.ReplaceAll(providerEnvExports("cfg-dir"), "/etc/workbench/ide-account.env", envFile)
	if strings.Contains(exports, ". /etc/workbench/ide-account.env") || strings.Contains(exports, "source ") {
		t.Fatalf("providerEnvExports must not use shell source: %s", exports)
	}
	cmd := exec.Command("/bin/bash", "-c", exports+`claude`)
	cmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("strict parser wrapper failed: %v\n%s", err, out)
	}
	if _, statErr := os.Stat(marker); statErr == nil {
		t.Fatal("command injection inside ide-account.env executed!")
	}
	want := "http://127.0.0.1:18970|$(touch " + marker + ")||"
	if string(out) != want {
		t.Fatalf("wrapper output = %q, want %q", string(out), want)
	}

	// Symlink env file must be ignored completely.
	realEnv := filepath.Join(dir, "real.env")
	_ = os.WriteFile(realEnv, []byte("ANTHROPIC_AUTH_TOKEN=from-symlink\n"), 0o600)
	symEnv := filepath.Join(dir, "sym.env")
	if err := os.Symlink(realEnv, symEnv); err == nil {
		symExports := strings.ReplaceAll(providerEnvExports("cfg-dir"), "/etc/workbench/ide-account.env", symEnv)
		symCmd := exec.Command("/bin/bash", "-c", symExports+`claude`)
		symCmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
		symOut, symErr := symCmd.CombinedOutput()
		if symErr != nil {
			t.Fatalf("symlink env wrapper failed: %v\n%s", symErr, symOut)
		}
		if strings.Contains(string(symOut), "from-symlink") {
			t.Fatalf("symlink ide-account.env was loaded: %q", string(symOut))
		}
	}
}

func TestProviderClaudeWrapperClearsAllExtraEnvAndConfigDirAcrossShells(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "ide-account.env")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	probe := `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s|%s|%s|%s' \
  "${CLAUDE_CONFIG_DIR:-}" \
  "${ANTHROPIC_BASE_URL:-}" \
  "${ANTHROPIC_AUTH_TOKEN:-}" \
  "${API_TIMEOUT_MS:-}" \
  "${MAX_THINKING_TOKENS:-}" \
  "${CLAUDE_CODE_MAX_OUTPUT_TOKENS:-}" \
  "${CLAUDE_CODE_EFFORT_LEVEL:-}" \
  "${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-}" \
  "${DISABLE_TELEMETRY:-}"
`
	writeTestExecutable(t, filepath.Join(binDir, "claude"), probe)

	// 1. Start in custom provider mode with extra env tuning variables.
	initialEnv := strings.Join([]string{
		"ANTHROPIC_BASE_URL=http://127.0.0.1:18970",
		"ANTHROPIC_AUTH_TOKEN=tok-a",
		"API_TIMEOUT_MS=60000",
		"MAX_THINKING_TOKENS=16000",
		"CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192",
		"CLAUDE_CODE_EFFORT_LEVEL=high",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		"DISABLE_TELEMETRY=1",
	}, "\n") + "\n"
	if err := os.WriteFile(envFile, []byte(initialEnv), 0o600); err != nil {
		t.Fatal(err)
	}

	exports := strings.ReplaceAll(providerEnvExports("cfg-provider"), "/etc/workbench/ide-account.env", envFile)

	// Run inside bash, switch to another provider without ExtraEnv, verify stale ExtraEnv cleared in BOTH bash and /bin/sh subshell;
	// then delete ide-account.env (return to official subscription), verify CLAUDE_CONFIG_DIR is also cleared (no WS_PROVIDER_CONFIG_DIR fallback) in bash and /bin/sh!
	script := exports + `
out_init="$(claude)"
printf 'ANTHROPIC_BASE_URL=http://127.0.0.1:18970\nANTHROPIC_AUTH_TOKEN=tok-b\n' > ` + shellescape.Quote(envFile) + `
out_bash_p2="$(claude)"
out_sh_p2="$(/bin/sh -c 'claude')"
rm -f ` + shellescape.Quote(envFile) + `
out_bash_sub="$(claude)"
out_sh_sub="$(/bin/sh -c 'claude')"
printf '%s\n%s\n%s\n%s\n%s\n' "$out_init" "$out_bash_p2" "$out_sh_p2" "$out_bash_sub" "$out_sh_sub"
`
	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wrapper multi-shell test failed: %v\n%s", err, out)
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(lines) != 5 {
		t.Fatalf("expected 5 output lines, got %d:\n%s", len(lines), string(out))
	}
	wantCfg := filepath.Join(dir, "cfg-provider")
	if lines[0] != wantCfg+"|http://127.0.0.1:18970|tok-a|60000|16000|8192|high|1|1" {
		t.Fatalf("initial provider env mismatch:\ngot:  %q", lines[0])
	}
	wantP2 := wantCfg + "|http://127.0.0.1:18970|tok-b||||||"
	if lines[1] != wantP2 {
		t.Fatalf("bash after provider switch leaked stale ExtraEnv:\ngot:  %q\nwant: %q", lines[1], wantP2)
	}
	if lines[2] != wantP2 {
		t.Fatalf("/bin/sh subshell after provider switch failed to reload/clear:\ngot:  %q\nwant: %q", lines[2], wantP2)
	}
	wantSub := "||||||||"
	if lines[3] != wantSub {
		t.Fatalf("bash after returning to subscription leaked CLAUDE_CONFIG_DIR or provider env:\ngot:  %q\nwant: %q", lines[3], wantSub)
	}
	if lines[4] != wantSub {
		t.Fatalf("/bin/sh subshell after returning to subscription leaked CLAUDE_CONFIG_DIR or provider env:\ngot:  %q\nwant: %q", lines[4], wantSub)
	}

	// Also verify zsh subshell when available on host.
	if zshPath, lookErr := exec.LookPath("zsh"); lookErr == nil {
		zshCmd := exec.Command("/bin/bash", "-c", exports+shellescape.Quote(zshPath)+` -f -c 'claude'`)
		zshCmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
		zshOut, zshErr := zshCmd.CombinedOutput()
		if zshErr != nil {
			t.Fatalf("zsh subshell wrapper test failed: %v\n%s", zshErr, zshOut)
		}
		if string(zshOut) != wantSub {
			t.Fatalf("zsh subshell leaked provider env after ide-account.env removal:\ngot:  %q\nwant: %q", string(zshOut), wantSub)
		}
	}
}

func TestClaudeLoginConfirmTimeoutExceedsGuestRefreshProbe(t *testing.T) {
	if claudeLoginConfirmTimeout < 25*time.Second {
		t.Fatalf("claudeLoginConfirmTimeout = %v, want >= 25s (exceeds 20s runClaudeRefresh probe)", claudeLoginConfirmTimeout)
	}
}

func TestProviderClaudeShimPreventsInfiniteRecursionOnSlashesSymlinksAndDot(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	pbin := filepath.Join(home, ".local", "share", "workbench", "provider-bin")
	realBin := filepath.Join(dir, "real-bin")
	symPbin := filepath.Join(dir, "sym-pbin")
	if err := os.MkdirAll(pbin, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(realBin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pbin, symPbin); err != nil {
		t.Fatal(err)
	}
	shimPath := filepath.Join(pbin, "claude")
	writeTestExecutable(t, shimPath, providerClaudeShimScript)
	writeTestExecutable(t, filepath.Join(realBin, "claude"), "#!/bin/sh\nprintf 'REAL_CLAUDE_OK:%s' \"$*\"\n")

	sysPath := "/usr/bin:/bin"
	cases := []struct {
		name string
		path string
		cwd  string
	}{
		{name: "trailing_slash", path: pbin + "/:" + realBin + ":" + sysPath, cwd: dir},
		{name: "double_slash", path: pbin + "//:" + realBin + ":" + sysPath, cwd: dir},
		{name: "symlink_alias", path: symPbin + ":" + realBin + ":" + sysPath, cwd: dir},
		{name: "dot_in_pbin_cwd", path: ".:" + realBin + ":" + sysPath, cwd: pbin},
		{name: "empty_seg_in_pbin_cwd", path: ":" + realBin + ":" + sysPath, cwd: pbin},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, shimPath, "arg1")
			cmd.Dir = tc.cwd
			cmd.Env = []string{"HOME=" + home, "PATH=" + tc.path}
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("shim failed (%s): err=%v out=%q", tc.name, err, string(out))
			}
			if string(out) != "REAL_CLAUDE_OK:arg1" {
				t.Fatalf("shim output (%s) = %q, want REAL_CLAUDE_OK:arg1", tc.name, string(out))
			}
		})
	}

	// Missing real claude (only provider-bin in PATH) must exit 127 immediately instead of recursing.
	t.Run("missing_real_claude_exits_127", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, shimPath)
		cmd.Dir = pbin
		cmd.Env = []string{"HOME=" + home, "PATH=" + pbin + "/"}
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected non-zero exit when real claude is absent, got out=%q", string(out))
		}
		if ctx.Err() != nil {
			t.Fatal("shim hung in infinite recursion when real claude was absent")
		}
	})

	// Explicit _WS_CLAUDE_SHIM_ACTIVE=1 guard must abort immediately.
	t.Run("recursion_guard_env_aborts", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, shimPath)
		cmd.Env = []string{"HOME=" + home, "PATH=" + realBin + ":" + sysPath, "_WS_CLAUDE_SHIM_ACTIVE=1"}
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected recursion guard error, got out=%q", string(out))
		}
		if !strings.Contains(string(out), "recursion") {
			t.Fatalf("expected recursion message, got %q", string(out))
		}
	})
}

func TestProviderTerminalRcfilePinsProviderBinAheadOfBashrcAndMiseAcrossShells(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	work := filepath.Join(dir, "work")
	localBin := filepath.Join(home, ".local", "bin")
	miseShims := filepath.Join(home, ".local", "share", "mise", "shims")
	envFile := filepath.Join(dir, "ide-account.env")
	for _, d := range []string{home, work, localBin, miseShims} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Real claude lives in ~/.local/bin/claude (which ~/.bashrc prepends to PATH, just like Debian 13 guest).
	writeTestExecutable(t, filepath.Join(localBin, "claude"), `#!/bin/sh
printf 'BASE=[%s] CFG=[%s] HDR=[%s] BED=[%s]\n' \
  "${ANTHROPIC_BASE_URL:-}" \
  "${CLAUDE_CONFIG_DIR:-}" \
  "${ANTHROPIC_CUSTOM_HEADERS:-}" \
  "${CLAUDE_CODE_USE_BEDROCK:-}"
`)
	// Simulate guest ~/.bashrc prepending ~/.local/bin and installing a mise-style PROMPT_COMMAND hook.
	bashrc := `export PATH="$HOME/.local/bin:$PATH"
_fake_mise_hook() {
  export PATH="$HOME/.local/share/mise/shims:$PATH"
}
PROMPT_COMMAND="_fake_mise_hook"
`
	if err := os.WriteFile(filepath.Join(home, ".bashrc"), []byte(bashrc), 0o644); err != nil {
		t.Fatal(err)
	}
	initialEnv := strings.Join([]string{
		"ANTHROPIC_BASE_URL=http://127.0.0.1:18970",
		"ANTHROPIC_AUTH_TOKEN=tok-1",
		"ANTHROPIC_CUSTOM_HEADERS=X-Test:1",
		"CLAUDE_CODE_USE_BEDROCK=1",
	}, "\n") + "\n"
	if err := os.WriteFile(envFile, []byte(initialEnv), 0o600); err != nil {
		t.Fatal(err)
	}

	script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/magpie-1/config"), "/etc/workbench/ide-account.env", envFile)

	// Feed commands to the interactive bash launched via --rcfile:
	// 1. Run PROMPT_COMMAND (simulating mise hook before prompt) and verify provider-bin stays first.
	// 2. Check type -P claude, /bin/sh PATH resolution (unsetting any bash-inherited function on macOS /bin/sh),
	//    and zsh PATH resolution (when installed).
	// 3. Delete ide-account.env and verify /bin/sh subshell hits provider-bin/claude and clears all stale/dynamic vars.
	cmds := []string{
		`eval "$PROMPT_COMMAND"`,
		`printf 'PATHHEAD=%s\n' "${PATH%%:*}"`,
		`printf 'TYPEP=%s\n' "$(type -P claude)"`,
		`printf 'SHCMD=%s\n' "$(/bin/sh -c 'unset -f claude 2>/dev/null || true; command -v claude')"`,
	}
	zshPath, zshErr := exec.LookPath("zsh")
	if zshErr == nil {
		cmds = append(cmds, `printf 'ZSHCMD=%s\n' "$(`+shellescape.Quote(zshPath)+` -f -c 'command -v claude')"`)
	}
	cmds = append(cmds,
		`rm -f `+shellescape.Quote(envFile),
		`printf 'SHRUN=%s\n' "$(/bin/sh -c 'unset -f claude 2>/dev/null || true; claude')"`,
		`exit`,
	)
	stdinCmds := strings.Join(cmds, "\n") + "\n"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
	cmd.Stdin = strings.NewReader(stdinCmds)
	cmd.Env = []string{
		"HOME=" + home,
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"TERM=xterm-256color",
		"COLUMNS=240",
		"BASH_SILENCE_DEPRECATION_WARNING=1",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("interactive provider shell test failed: err=%v\nout:\n%s", err, string(out))
	}
	wantPbin := filepath.Join(home, ".local", "share", "workbench", "provider-bin")
	wantShim := filepath.Join(wantPbin, "claude")
	outStr := string(out)
	if !strings.Contains(outStr, "PATHHEAD="+wantPbin) {
		t.Fatalf("expected PATH to start with %s after .bashrc + mise PROMPT_COMMAND, got:\n%s", wantPbin, outStr)
	}
	if !strings.Contains(outStr, "TYPEP="+wantShim) {
		t.Fatalf("expected type -P claude = %s after .bashrc + mise PROMPT_COMMAND, got:\n%s", wantShim, outStr)
	}
	if !strings.Contains(outStr, "SHCMD="+wantShim) {
		t.Fatalf("expected sh -c 'command -v claude' = %s, got:\n%s", wantShim, outStr)
	}
	if zshErr == nil && !strings.Contains(outStr, "ZSHCMD="+wantShim) {
		t.Fatalf("expected zsh -f -c 'command -v claude' = %s, got:\n%s", wantShim, outStr)
	}
	if !strings.Contains(outStr, "SHRUN=BASE=[] CFG=[] HDR=[] BED=[]") {
		t.Fatalf("expected sh -c 'claude' to clear all stale/dynamic provider vars after delete, got:\n%s", outStr)
	}
}

func TestProviderWrapperDynamicallyUnsetsArbitraryAnthropicAndClaudeCodeVars(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "ide-account.env")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestExecutable(t, filepath.Join(binDir, "claude"), `#!/bin/sh
printf '%s|%s|%s|%s|%s' \
  "${ANTHROPIC_CUSTOM_HEADERS:-}" \
  "${ANTHROPIC_EXTRA_CUSTOM:-}" \
  "${CLAUDE_CODE_USE_BEDROCK:-}" \
  "${CLAUDE_CODE_FUTURE_FLAG:-}" \
  "${KEEP_UNRELATED:-}"
`)
	initialEnv := strings.Join([]string{
		"ANTHROPIC_CUSTOM_HEADERS=X-Foo:bar",
		"ANTHROPIC_EXTRA_CUSTOM=secret-v1",
		"CLAUDE_CODE_USE_BEDROCK=1",
		"CLAUDE_CODE_FUTURE_FLAG=enabled",
	}, "\n") + "\n"
	if err := os.WriteFile(envFile, []byte(initialEnv), 0o600); err != nil {
		t.Fatal(err)
	}

	exports := strings.ReplaceAll(providerEnvExports("cfg-provider"), "/etc/workbench/ide-account.env", envFile)
	// Test BOTH shim path AND bash fallback function (after deleting shim).
	script := exports + `
export KEEP_UNRELATED=stay
out_init="$(claude)"
rm -f ` + shellescape.Quote(envFile) + `
out_shim_cleared="$(claude)"
rm -f "$HOME/.local/share/workbench/provider-bin/claude"
out_func_cleared="$(claude)"
printf '%s\n%s\n%s\n' "$out_init" "$out_shim_cleared" "$out_func_cleared"
`
	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("dynamic unset test failed: %v\n%s", err, string(out))
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 output lines, got %d:\n%s", len(lines), string(out))
	}
	if lines[0] != "X-Foo:bar|secret-v1|1|enabled|stay" {
		t.Fatalf("initial dynamic vars not loaded: %q", lines[0])
	}
	if lines[1] != "||||stay" {
		t.Fatalf("shim failed to dynamically unset ANTHROPIC_*/CLAUDE_CODE_*: %q", lines[1])
	}
	if lines[2] != "||||stay" {
		t.Fatalf("bash claude() fallback failed to dynamically unset ANTHROPIC_*/CLAUDE_CODE_*: %q", lines[2])
	}
}

func TestProviderTerminalZdotdirPinsProviderBinInNonInteractiveAndInteractiveZsh(t *testing.T) {
	zshPath, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed on host")
	}

	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	work := filepath.Join(dir, "work")
	localBin := filepath.Join(home, ".local", "bin")
	claudeLocalBin := filepath.Join(home, ".claude", "local", "bin")
	miseShims := filepath.Join(home, ".local", "share", "mise", "shims")
	customZdot := filepath.Join(dir, "orig-zdotdir")
	envFile := filepath.Join(dir, "ide-account.env")
	for _, d := range []string{home, work, localBin, claudeLocalBin, miseShims, customZdot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Real claude lives in ~/.local/bin/claude; also place a decoy in ~/.claude/local/bin/claude
	// mirroring Debian 13 guest ~/.zshenv from agent-vm.setup.sh.
	realClaudeScript := `#!/bin/sh
if [ "${1:-}" = "--nested-zsh-check" ]; then
  exec ` + shellescape.Quote(zshPath) + ` -c 'claude --version'
fi
if [ "${1:-}" = "--version" ]; then
  printf 'REAL_VER=2.1.332\n'
  exit 0
fi
printf 'BASE=[%s] CFG=[%s] HDR=[%s] BED=[%s] USER_ZSHENV=[%s]\n' \
  "${ANTHROPIC_BASE_URL:-}" \
  "${CLAUDE_CONFIG_DIR:-}" \
  "${ANTHROPIC_CUSTOM_HEADERS:-}" \
  "${CLAUDE_CODE_USE_BEDROCK:-}" \
  "${USER_ZSHENV_LOADED:-}"
`
	writeTestExecutable(t, filepath.Join(localBin, "claude"), realClaudeScript)
	writeTestExecutable(t, filepath.Join(claudeLocalBin, "claude"), realClaudeScript)

	// Replicate exact guest ~/.zshenv + ~/.zshrc behavior:
	// - ~/.zshenv prepends ~/.local/bin, mise/shims, and ~/.claude/local/bin on EVERY zsh -c invocation
	// - ~/.zshrc registers a mise-style precmd hook that prepends mise/shims before every prompt
	zshenvContent := `export USER_ZSHENV_LOADED=yes
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export PATH="$HOME/.local/share/mise/shims:$PATH"
export PATH="$HOME/.claude/local/bin:$PATH"
`
	zshrcContent := `export USER_ZSHRC_LOADED=yes
_fake_mise_zsh_hook() {
  export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"
}
precmd_functions+=(_fake_mise_zsh_hook)
`
	// Also provide ~/.bashrc prepending ~/.local/bin so /bin/sh subshells can resolve the real claude binary.
	if err := os.WriteFile(filepath.Join(home, ".bashrc"), []byte("export PATH=\"$HOME/.local/bin:$PATH\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Write BOTH in $HOME (default ZDOTDIR) AND in customZdot (to test _WS_ORIG_ZDOTDIR delegation).
	for _, zdir := range []string{home, customZdot} {
		if err := os.WriteFile(filepath.Join(zdir, ".zshenv"), []byte(zshenvContent), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(zdir, ".zshrc"), []byte(zshrcContent), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	initialEnv := strings.Join([]string{
		"ANTHROPIC_BASE_URL=http://127.0.0.1:18970",
		"ANTHROPIC_AUTH_TOKEN=tok-1",
		"ANTHROPIC_CUSTOM_HEADERS=X-Zsh:1",
		"CLAUDE_CODE_USE_BEDROCK=1",
	}, "\n") + "\n"
	if err := os.WriteFile(envFile, []byte(initialEnv), 0o600); err != nil {
		t.Fatal(err)
	}

	script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/magpie-z/config"), "/etc/workbench/ide-account.env", envFile)

	for _, tc := range []struct {
		name        string
		origZdotdir string
	}{
		{name: "default_home_zdotdir", origZdotdir: ""},
		{name: "custom_orig_zdotdir", origZdotdir: customZdot},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(envFile, []byte(initialEnv), 0o600); err != nil {
				t.Fatal(err)
			}
			cmds := []string{
				// 1. Non-interactive zsh -c (WITHOUT -f!) runs ~/.zshenv which prepends ~/.local/bin,
				//    mise/shims, and ~/.claude/local/bin; ZDOTDIR wrapper MUST re-pin provider-bin first.
				`printf 'ZSH_NONINT_CMD=%s\n' "$(` + shellescape.Quote(zshPath) + ` -c 'command -v claude')"`,
				`printf 'ZSH_NONINT_INIT=%s\n' "$(` + shellescape.Quote(zshPath) + ` -c 'claude')"`,
				// 2. Real claude spawning nested `zsh -c 'claude --version'` MUST NOT trip recursion guard.
				`printf 'ZSH_NESTED=%s\n' "$(` + shellescape.Quote(zshPath) + ` -c 'claude --nested-zsh-check')"`,
				// 3. Interactive zsh runs ~/.zshrc + precmd_functions (including _fake_mise_zsh_hook);
				//    our precmd hook runs after it and keeps provider-bin pinned first.
				`printf 'ZSH_INT_CMD=%s\n' "$(` + shellescape.Quote(zshPath) + ` -i -c 'for f in $precmd_functions; do "$f"; done; printf "%s|%s" "$USER_ZSHRC_LOADED" "$(command -v claude)"' 2>/dev/null)"`,
				// 4. Delete ide-account.env (provider removed/deactivated in surviving terminal):
				//    BOTH non-interactive zsh -c and /bin/sh -c MUST hit provider-bin/claude and clear all stale vars!
				`rm -f ` + shellescape.Quote(envFile),
				`printf 'ZSH_AFTER_DEL=%s\n' "$(` + shellescape.Quote(zshPath) + ` -c 'claude')"`,
				`printf 'SH_AFTER_DEL=%s\n' "$(/bin/sh -c 'unset -f claude 2>/dev/null || true; claude')"`,
				`exit`,
			}

			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
			cmd.Stdin = strings.NewReader(strings.Join(cmds, "\n") + "\n")
			env := []string{
				"HOME=" + home,
				"PATH=/usr/local/bin:/usr/bin:/bin",
				"TERM=xterm-256color",
				"COLUMNS=240",
				"BASH_SILENCE_DEPRECATION_WARNING=1",
			}
			if tc.origZdotdir != "" {
				env = append(env, "ZDOTDIR="+tc.origZdotdir)
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("zsh zdotdir provider test failed: err=%v\nout:\n%s", err, string(out))
			}
			wantShim := filepath.Join(home, ".local", "share", "workbench", "provider-bin", "claude")
			outStr := string(out)

			if !strings.Contains(outStr, "ZSH_NONINT_CMD="+wantShim) {
				t.Fatalf("non-interactive zsh -c bypassed provider-bin (want %s):\n%s", wantShim, outStr)
			}
			if !strings.Contains(outStr, "ZSH_NONINT_INIT=BASE=[http://127.0.0.1:18970]") || !strings.Contains(outStr, "USER_ZSHENV=[yes]") {
				t.Fatalf("non-interactive zsh -c did not delegate user .zshenv or load provider env:\n%s", outStr)
			}
			if !strings.Contains(outStr, "ZSH_NESTED=REAL_VER=2.1.332") {
				t.Fatalf("nested zsh -c inside real claude failed or hit recursion guard:\n%s", outStr)
			}
			if !strings.Contains(outStr, "ZSH_INT_CMD=yes|"+wantShim) {
				t.Fatalf("interactive zsh did not preserve user .zshrc and pin provider-bin after precmd hook:\n%s", outStr)
			}
			if !strings.Contains(outStr, "ZSH_AFTER_DEL=BASE=[] CFG=[] HDR=[] BED=[] USER_ZSHENV=[yes]") {
				t.Fatalf("zsh -c after deleting provider leaked stale provider env:\n%s", outStr)
			}
			if !strings.Contains(outStr, "SH_AFTER_DEL=BASE=[] CFG=[] HDR=[] BED=[] USER_ZSHENV=[]") {
				t.Fatalf("sh -c after deleting provider leaked stale provider env:\n%s", outStr)
			}
		})
	}
}

func TestProviderClaudeBashSubcommandDoesNotTriggerRecursionExit127(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	work := filepath.Join(dir, "work")
	realBin := filepath.Join(home, ".local", "bin")
	envFile := filepath.Join(dir, "ide-account.env")
	for _, d := range []string{home, work, realBin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Simulate real Claude Code binary invoking nested bash tool/hook commands (`claude --version`, `claude mcp list`),
	// inheriting both `_WS_CLAUDE_SHIM_ACTIVE=1` and Bash's `export -f claude`.
	realClaude := `#!/bin/sh
if [ "${1:-}" = "--nested-bash-tool" ]; then
  exec /bin/bash -c 'claude --version && claude mcp list'
fi
if [ "${1:-}" = "--version" ]; then
  printf 'SUB_VER=2.1.500\n'
  exit 0
fi
if [ "${1:-}" = "mcp" ] && [ "${2:-}" = "list" ]; then
  printf 'SUB_MCP=ok:%s\n' "${ANTHROPIC_AUTH_TOKEN:-}"
  exit 0
fi
printf 'TOP_TOK=%s\n' "${ANTHROPIC_AUTH_TOKEN:-}"
`
	writeTestExecutable(t, filepath.Join(realBin, "claude"), realClaude)
	if err := os.WriteFile(filepath.Join(home, ".bashrc"), []byte("export PATH=\"$HOME/.local/bin:$PATH\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envFile, []byte("ANTHROPIC_BASE_URL=http://127.0.0.1:18970\nANTHROPIC_AUTH_TOKEN=tok-init\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/p1/config"), "/etc/workbench/ide-account.env", envFile)
	cmds := []string{
		`claude --nested-bash-tool`,
		`printf 'NESTED_EXIT=%d\n' $?`,
		`printf 'ANTHROPIC_BASE_URL=http://127.0.0.1:18970\nANTHROPIC_AUTH_TOKEN=tok-rotated\n' > ` + shellescape.Quote(envFile),
		`claude`,
		`exit`,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
	cmd.Stdin = strings.NewReader(strings.Join(cmds, "\n") + "\n")
	cmd.Env = []string{
		"HOME=" + home,
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"TERM=xterm-256color",
		"BASH_SILENCE_DEPRECATION_WARNING=1",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("nested bash claude subcommand test failed: err=%v\nout:\n%s", err, string(out))
	}
	outStr := string(out)
	if strings.Contains(outStr, "recursion detected") {
		t.Fatalf("nested bash claude subcommand hit recursion guard:\n%s", outStr)
	}
	for _, want := range []string{"SUB_VER=2.1.500", "SUB_MCP=ok:tok-init", "NESTED_EXIT=0", "TOP_TOK=tok-rotated"} {
		if !strings.Contains(outStr, want) {
			t.Fatalf("missing expected output %q:\n%s", want, outStr)
		}
	}
}

func TestProviderBashRCCompatibleWithSetU(t *testing.T) {
	for _, tc := range []struct {
		name   string
		bashrc string
	}{
		{name: "set_u_unset_prompt_command", bashrc: "set -u\nunset PROMPT_COMMAND\nexport PATH=\"$HOME/.local/bin:$PATH\"\n"},
		{name: "set_u_empty_array_prompt_command", bashrc: "set -u\nPROMPT_COMMAND=()\nexport PATH=\"$HOME/.local/bin:$PATH\"\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			home := filepath.Join(dir, "home")
			work := filepath.Join(dir, "work")
			localBin := filepath.Join(home, ".local", "bin")
			envFile := filepath.Join(dir, "ide-account.env")
			for _, d := range []string{home, work, localBin} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			writeTestExecutable(t, filepath.Join(localBin, "claude"), "#!/bin/sh\necho OK_SETU\n")
			if err := os.WriteFile(filepath.Join(home, ".bashrc"), []byte(tc.bashrc), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(envFile, []byte("ANTHROPIC_BASE_URL=http://127.0.0.1:18970\nANTHROPIC_AUTH_TOKEN=tok-u\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/p1/config"), "/etc/workbench/ide-account.env", envFile)
			cmds := []string{
				`printf 'PATHHEAD=%s\n' "${PATH%%:*}"`,
				`claude`,
				`exit`,
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
			cmd.Stdin = strings.NewReader(strings.Join(cmds, "\n") + "\n")
			cmd.Env = []string{
				"HOME=" + home,
				"PATH=/usr/local/bin:/usr/bin:/bin",
				"TERM=xterm-256color",
				"BASH_SILENCE_DEPRECATION_WARNING=1",
			}
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("set -u bashrc test failed: err=%v\nout:\n%s", err, string(out))
			}
			outStr := string(out)
			if strings.Contains(outStr, "unbound variable") {
				t.Fatalf("providerBashRCScript triggered unbound variable under set -u:\n%s", outStr)
			}
			wantPbin := filepath.Join(home, ".local", "share", "workbench", "provider-bin")
			if !strings.Contains(outStr, "PATHHEAD="+wantPbin) || !strings.Contains(outStr, "OK_SETU") {
				t.Fatalf("expected provider-bin pinned and claude runnable under set -u:\n%s", outStr)
			}
		})
	}
}

func TestProviderZdotdirRestoresOriginalDuringDelegationAndRunsZlogout(t *testing.T) {
	zshPath, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed on host")
	}

	writeZshSuite := func(t *testing.T, zdir, tag, setNewZdot string) {
		t.Helper()
		zshenv := `printf 'ZSHENV_%s:SET=%d:VAL=%s\n' ` + shellescape.Quote(tag) + ` "${+ZDOTDIR}" "${ZDOTDIR:-UNSET}"` + "\n" +
			`export PATH="$HOME/.local/bin:$PATH"` + "\n"
		if setNewZdot != "" {
			zshenv += `export ZDOTDIR=` + shellescape.Quote(setNewZdot) + "\n"
		}
		zprofile := `printf 'ZPROFILE_%s:SET=%d:VAL=%s\n' ` + shellescape.Quote(tag) + ` "${+ZDOTDIR}" "${ZDOTDIR:-UNSET}"` + "\n"
		zshrc := `printf 'ZSHRC_%s:SET=%d:VAL=%s:HIST=%s:DUMP=%s\n' ` + shellescape.Quote(tag) + ` "${+ZDOTDIR}" "${ZDOTDIR:-UNSET}" "${ZDOTDIR:-$HOME}/.zsh_history" "${ZDOTDIR:-$HOME}/.zcompdump"` + "\n" +
			`source "${ZDOTDIR:-$HOME}/helper.zsh"` + "\n"
		zlogin := `printf 'ZLOGIN_%s:SET=%d:VAL=%s\n' ` + shellescape.Quote(tag) + ` "${+ZDOTDIR}" "${ZDOTDIR:-UNSET}"` + "\n"
		zlogout := `printf 'ZLOGOUT_%s:SET=%d:VAL=%s\n' ` + shellescape.Quote(tag) + ` "${+ZDOTDIR}" "${ZDOTDIR:-UNSET}"` + "\n"
		helper := `printf 'HELPER_%s=loaded\n' ` + shellescape.Quote(tag) + "\n"

		for name, body := range map[string]string{
			".zshenv":    zshenv,
			".zprofile":  zprofile,
			".zshrc":     zshrc,
			".zlogin":    zlogin,
			".zlogout":   zlogout,
			"helper.zsh": helper,
		} {
			if err := os.WriteFile(filepath.Join(zdir, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}

	t.Run("unset_orig_zdotdir_restores_unset_and_delegates_zlogout", func(t *testing.T) {
		dir := t.TempDir()
		home := filepath.Join(dir, "home")
		work := filepath.Join(dir, "work")
		localBin := filepath.Join(home, ".local", "bin")
		envFile := filepath.Join(dir, "ide-account.env")
		for _, d := range []string{home, work, localBin} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		writeTestExecutable(t, filepath.Join(localBin, "claude"), "#!/bin/sh\necho REAL\n")
		if err := os.WriteFile(envFile, []byte("ANTHROPIC_BASE_URL=http://127.0.0.1:18970\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		writeZshSuite(t, home, "HOME", "")

		script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/p1/config"), "/etc/workbench/ide-account.env", envFile)
		zshCmd := `printf 'CHILD_CLAUDE=%s\n' "$(command -v claude)"; ` + shellescape.Quote(zshPath) + ` -c 'printf "SUBZSH_CLAUDE=%s\n" "$(command -v claude)"'; exit`
		bashCmds := []string{
			shellescape.Quote(zshPath) + ` -il +Z -c ` + shellescape.Quote(zshCmd) + ` 2>/dev/null`,
			`exit`,
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
		cmd.Stdin = strings.NewReader(strings.Join(bashCmds, "\n") + "\n")
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=/usr/local/bin:/usr/bin:/bin",
			"TERM=xterm-256color",
			"BASH_SILENCE_DEPRECATION_WARNING=1",
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("zsh login lifecycle test failed: err=%v\nout:\n%s", err, string(out))
		}
		outStr := string(out)
		wantShim := filepath.Join(home, ".local", "share", "workbench", "provider-bin", "claude")
		for _, want := range []string{
			"ZSHENV_HOME:SET=0:VAL=UNSET",
			"ZPROFILE_HOME:SET=0:VAL=UNSET",
			"ZSHRC_HOME:SET=0:VAL=UNSET:HIST=" + filepath.Join(home, ".zsh_history") + ":DUMP=" + filepath.Join(home, ".zcompdump"),
			"HELPER_HOME=loaded",
			"ZLOGIN_HOME:SET=0:VAL=UNSET",
			"ZLOGOUT_HOME:SET=0:VAL=UNSET",
			"CHILD_CLAUDE=" + wantShim,
			"SUBZSH_CLAUDE=" + wantShim,
		} {
			if !strings.Contains(outStr, want) {
				t.Fatalf("missing %q in zsh output:\n%s", want, outStr)
			}
		}
	})

	t.Run("user_zshenv_repoints_zdotdir_and_stays_pinned", func(t *testing.T) {
		dir := t.TempDir()
		home := filepath.Join(dir, "home")
		work := filepath.Join(dir, "work")
		localBin := filepath.Join(home, ".local", "bin")
		repointed := filepath.Join(dir, "user-zsh-config")
		envFile := filepath.Join(dir, "ide-account.env")
		for _, d := range []string{home, work, localBin, repointed} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		writeTestExecutable(t, filepath.Join(localBin, "claude"), "#!/bin/sh\necho REAL\n")
		if err := os.WriteFile(envFile, []byte("ANTHROPIC_BASE_URL=http://127.0.0.1:18970\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// ~/.zshenv dynamically sets ZDOTDIR to repointed; subsequent .zprofile/.zshrc/.zlogin/.zlogout must run from repointed.
		writeZshSuite(t, home, "HOME", repointed)
		writeZshSuite(t, repointed, "CUSTOM", "")

		script := strings.ReplaceAll(providerShellTerminalScript(work, ".local/share/workbench/claude-providers/p1/config"), "/etc/workbench/ide-account.env", envFile)
		zshCmd := `printf 'PINNED=%s\n' "$(command -v claude)"; exit`
		bashCmds := []string{
			shellescape.Quote(zshPath) + ` -il +Z -c ` + shellescape.Quote(zshCmd) + ` 2>/dev/null`,
			`exit`,
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/bash", "-c", script)
		cmd.Stdin = strings.NewReader(strings.Join(bashCmds, "\n") + "\n")
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=/usr/local/bin:/usr/bin:/bin",
			"TERM=xterm-256color",
			"BASH_SILENCE_DEPRECATION_WARNING=1",
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("zsh repointed ZDOTDIR test failed: err=%v\nout:\n%s", err, string(out))
		}
		outStr := string(out)
		wantShim := filepath.Join(home, ".local", "share", "workbench", "provider-bin", "claude")
		for _, want := range []string{
			"ZSHENV_HOME:SET=0:VAL=UNSET",
			"ZPROFILE_CUSTOM:SET=1:VAL=" + repointed,
			"ZSHRC_CUSTOM:SET=1:VAL=" + repointed + ":HIST=" + filepath.Join(repointed, ".zsh_history") + ":DUMP=" + filepath.Join(repointed, ".zcompdump"),
			"HELPER_CUSTOM=loaded",
			"ZLOGIN_CUSTOM:SET=1:VAL=" + repointed,
			"ZLOGOUT_CUSTOM:SET=1:VAL=" + repointed,
			"PINNED=" + wantShim,
		} {
			if !strings.Contains(outStr, want) {
				t.Fatalf("missing %q in repointed zsh output:\n%s", want, outStr)
			}
		}
	})
}

func TestProviderClaudeShimBlocksManagedOfficialAccountAfterSwitch(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "ide-account.env")
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestExecutable(t, filepath.Join(binDir, "claude"), "#!/bin/sh\nprintf 'LEAKED_EXEC|%s\\n' \"${CLAUDE_CONFIG_DIR:-}\"\n")

	// 1. Start in custom provider mode.
	if err := os.WriteFile(envFile, []byte("IDE_PROVIDER_ID=prov-1\nANTHROPIC_BASE_URL=http://127.0.0.1:18970\nANTHROPIC_AUTH_TOKEN=tok-1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	exports := strings.ReplaceAll(providerEnvExports("cfg-provider"), "/etc/workbench/ide-account.env", envFile)

	// 2. Simulate switching back to an official managed account (IDE_ACCOUNT_ID without IDE_PROVIDER_ID).
	officialEnv := "IDE_ACCOUNT_ID=acct-official-1\nCLAUDE_CONFIG_DIR=" + filepath.Join(dir, "official-cfg") + "\nGIT_CONFIG_GLOBAL=" + filepath.Join(dir, "official-git") + "\n"
	script := exports + `
printf %s ` + shellescape.Quote(officialEnv) + ` > ` + shellescape.Quote(envFile) + `
out_shim="$(claude 2>&1)"; rc_shim=$?
rm -f "$HOME/.local/share/workbench/provider-bin/claude"
out_fn="$(claude 2>&1)"; rc_fn=$?
printf 'RC_SHIM=%d\nOUT_SHIM=%s\nRC_FN=%d\nOUT_FN=%s\n' "$rc_shim" "$out_shim" "$rc_fn" "$out_fn"
`
	cmd := exec.Command("/bin/bash", "-c", script)
	cmd.Env = append(os.Environ(), "HOME="+dir, "PATH="+binDir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("test runner failed: %v\n%s", err, out)
	}
	text := string(out)
	if strings.Contains(text, "LEAKED_EXEC") {
		t.Fatalf("provider shim MUST NOT execute raw claude for a managed official account in root namespace:\n%s", text)
	}
	if !strings.Contains(text, "RC_SHIM=1") || !strings.Contains(text, "RC_FN=1") {
		t.Fatalf("expected non-zero exit (1) from both shim and bash fallback:\n%s", text)
	}
	if !strings.Contains(text, "账号独立隔离环境") {
		t.Fatalf("expected clear Chinese anti-ban warning message:\n%s", text)
	}
}

func TestCloseMismatchedProviderTerminals(t *testing.T) {
	mkSess := func(id, kind, provID, acctID string) *TerminalSession {
		s := &TerminalSession{
			id:              id,
			kind:            kind,
			providerID:      provID,
			claudeAccountID: acctID,
			done:            make(chan struct{}),
			stopping:        make(chan struct{}),
			inputs:          make(chan string, 1),
		}
		go func() {
			<-s.stopping
			close(s.done)
		}()
		return s
	}
	svc := New(Deps{})
	svc.sessions = map[string]*TerminalSession{
		"p1": mkSess("p1", "claude", "prov-a", ""),
		"p2": mkSess("p2", "shell", "prov-b", ""),
		"ac": mkSess("ac", "claude", "", "acct-1"),
	}
	// Switching to prov-b should close prov-a only (not prov-b, not managed official acct-1).
	closed := svc.CloseMismatchedProviderTerminals("provider", "prov-b")
	if closed != 1 || !svc.sessions["p1"].IsClosed() || svc.sessions["p2"].IsClosed() || svc.sessions["ac"].IsClosed() {
		t.Fatalf("unexpected switch-provider close result: closed=%d p1=%v p2=%v ac=%v",
			closed, svc.sessions["p1"].IsClosed(), svc.sessions["p2"].IsClosed(), svc.sessions["ac"].IsClosed())
	}
	// Switching back to official subscription should close remaining prov-b terminal.
	closed2 := svc.CloseMismatchedProviderTerminals("subscription", "")
	if closed2 != 1 || !svc.sessions["p2"].IsClosed() || svc.sessions["ac"].IsClosed() {
		t.Fatalf("unexpected return-to-subscription close result: closed=%d p2=%v ac=%v",
			closed2, svc.sessions["p2"].IsClosed(), svc.sessions["ac"].IsClosed())
	}
	svc.sessions["ac"].close()
}
