package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/cli"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestEntryDropsInheritedUnsafeSwitchesBeforeDispatch(t *testing.T) {
	// A benign early-return command exercises the entry boundary without a VM,
	// Git configuration changes, or access to the user's Cage profile.
	unsafe := []string{
		"AGENT_VM_UNSAFE_OPEN_NETWORK",
		"AGENT_VM_UNSAFE_WRITABLE_GIT",
		"AGENT_VM_UNSAFE_DISABLE_SECURITY_PROMPTS",
	}
	for _, name := range unsafe {
		t.Setenv(name, "1")
	}
	t.Setenv("LADYBOX_CONFIG", "/not-accessed-by-help/config.json")
	previous := os.Args
	os.Args = []string{"cage", "help"}
	t.Cleanup(func() { os.Args = previous })
	if code := run(); code != 0 {
		t.Fatalf("help returned %d", code)
	}
	for _, name := range unsafe {
		if _, exists := os.LookupEnv(name); exists {
			t.Errorf("%s survived the Cage entry point", name)
		}
	}
	if got := os.Getenv("LADYBOX_CONFIG"); got != "/not-accessed-by-help/config.json" {
		t.Errorf("profile selection changed: %q", got)
	}
}

func TestGuestServiceStartStreamsScriptAndPreservesInteractiveInput(t *testing.T) {
	script := cage.DefaultConfig().StartScript()
	t.Logf("service payload: %d bytes", len(script))
	if len(script) <= 32767 {
		t.Fatal("fixture no longer exercises large script streaming")
	}
	input := strings.NewReader("interactive input must remain available")
	var output, stderr bytes.Buffer
	stdio := cli.IO{Stdin: input, Stdout: &output, Stderr: &stderr}
	code := runGuestServiceStart(script, stdio, func(args []string, streams cli.IO) int {
		if !slices.Equal(args, []string{"run", "bash", "-s"}) {
			t.Fatalf("unexpected service command: %q", args)
		}
		// Use a real child process to verify stdin script transport without
		// executing guest provisioning against the host filesystem.
		cmd := exec.Command(os.Args[0], append([]string{"-test.run=^TestGuestServiceScriptCaptureProcess$", "--"}, args...)...)
		cmd.Env = append(os.Environ(), "CAGE_TEST_SCRIPT_CAPTURE=1")
		cmd.Stdin, cmd.Stdout, cmd.Stderr = streams.Stdin, streams.Stdout, streams.Stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode()
		}
		if err != nil {
			t.Fatal(err)
		}
		return 0
	})
	if code != 17 || output.String() != fmt.Sprintf("%x", sha256.Sum256([]byte(script))) {
		t.Fatalf("script transport or exit status changed: code=%d stdout=%q stderr=%q", code, output.String(), stderr.String())
	}
	remaining, err := io.ReadAll(stdio.Stdin)
	if err != nil || string(remaining) != "interactive input must remain available" {
		t.Fatalf("internal service startup consumed interactive stdin: %q, %v", remaining, err)
	}
}

func TestGuestServiceScriptCaptureProcess(t *testing.T) {
	if os.Getenv("CAGE_TEST_SCRIPT_CAPTURE") != "1" {
		t.Skip("helper process for script transport")
	}
	data, err := io.ReadAll(os.Stdin)
	if err != nil {
		os.Exit(18)
	}
	fmt.Printf("%x", sha256.Sum256(data))
	os.Exit(17)
}

// TestStatelessCommandsNeedNoProfile covers what an installer or a packaging
// script runs before a profile exists: these commands must answer without
// reading, creating or logging into the Cage profile.
func TestStatelessCommandsNeedNoProfile(t *testing.T) {
	if version.Version == "" {
		t.Fatal("this test build has no version")
	}
	cases := []struct {
		name       string
		args       []string
		wantCode   int
		wantStdout string
		wantStderr string
	}{
		{name: "help", args: []string{"help"}, wantStdout: "LadyBox"},
		{name: "short help", args: []string{"-h"}, wantStdout: "LadyBox"},
		{name: "version", args: []string{"version"}, wantStdout: version.Version},
		{name: "long version", args: []string{"--version"}, wantStdout: version.Version},
		{name: "short version", args: []string{"-V"}, wantStdout: version.Version},
		{name: "version gate met", args: []string{"version", "--min", "0.0.0"}},
		{name: "version gate missed", args: []string{"version", "--min", "99.0.0"}, wantCode: 1, wantStderr: "Update it:  请在 LadyBox 应用内检查更新"},
		{name: "licenses", args: []string{"licenses"}, wantStdout: "MIT License"},
		{name: "licenses usage", args: []string{"licenses", "x"}, wantCode: 2, wantStderr: "Usage: ladybox licenses"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			profileDir := filepath.Join(t.TempDir(), "profile")
			home := t.TempDir()
			t.Setenv("LADYBOX_CONFIG", filepath.Join(profileDir, "config.json"))
			t.Setenv("HOME", home)

			previous := os.Args
			os.Args = append([]string{"cage"}, tc.args...)
			t.Cleanup(func() { os.Args = previous })

			code, stdout, stderr := captureRun(t, run)
			if code != tc.wantCode {
				t.Fatalf("exit %d, want %d (stdout %q, stderr %q)", code, tc.wantCode, stdout, stderr)
			}
			if tc.wantStdout != "" && !strings.Contains(stdout, tc.wantStdout) {
				t.Errorf("stdout %q does not contain %q", stdout, tc.wantStdout)
			}
			if tc.wantStderr != "" && !strings.Contains(stderr, tc.wantStderr) {
				t.Errorf("stderr %q does not contain %q", stderr, tc.wantStderr)
			}
			// The license texts name agent-vm as an upstream; messages must not.
			if strings.Contains(stderr, "agent-vm") {
				t.Errorf("a Cage message names agent-vm: %q", stderr)
			}
			if _, err := os.Stat(profileDir); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("profile directory was created: %v", err)
			}
			if _, err := os.Stat(filepath.Join(home, ".ladybox")); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("home profile was created")
			}
		})
	}
}

func TestCheckCommandRequiresManagedProxyWhileOtherCommandsDoNotFailAtEntry(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(profileDir, "config.json")
	cfgJSON := `{"proxy_url":"socks5://127.0.0.1:17896","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US"}`
	if err := os.WriteFile(cfgPath, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)

	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	os.Args = []string{"cage", "check"}
	code, _, stderr := captureRun(t, run)
	if code == 0 || !strings.Contains(stderr, "尚未选择代理节点") {
		t.Fatalf("cage check without managed proxy: code=%d stderr=%q", code, stderr)
	}

	// Non-check commands (e.g. an unknown command or non-check subcommand) must not be
	// blocked by RequireManagedProxy at the entry guard.
	os.Args = []string{"cage", "not-a-real-subcommand"}
	code, _, stderr = captureRun(t, run)
	if code == 0 || strings.Contains(stderr, "尚未选择代理节点") || !strings.Contains(stderr, "未知的 ladybox 命令") {
		t.Fatalf("non-check command unexpectedly blocked by proxy entry guard: code=%d stderr=%q", code, stderr)
	}
}

func TestHelpListsRealCommandsAndPlatformBinaries(t *testing.T) {
	previous := os.Args
	t.Cleanup(func() { os.Args = previous })
	os.Args = []string{"cage", "help"}
	code, stdout, stderr := captureRun(t, run)
	if code != 0 || stderr != "" {
		t.Fatalf("help failed: code=%d stderr=%q", code, stderr)
	}
	for _, want := range []string{
		"用法: cage <command>",
		"ladybox list | status",
		"ladybox name",
		"ladybox info",
		"ladybox update-tools",
		"/Applications/LadyBox.app/Contents/Resources/cage",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("help output missing %q:\n%s", want, stdout)
		}
	}
	for _, unwanted := range []string{
		`D:\LadyBox\resources\cage.exe`,
		"/usr/bin/ladybox",
		"through the specified proxy",
	} {
		if strings.Contains(stdout, unwanted) {
			t.Errorf("help output still contains outdated text %q:\n%s", unwanted, stdout)
		}
	}
}

func TestInfoMatchesManagedWorkspaceAndStatusIsAllowed(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(profileDir, "config.json")
	cfgJSON := `{"proxy_url":"socks5://127.0.0.1:17896","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US"}`
	if err := os.WriteFile(cfgPath, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)
	t.Setenv("HOME", t.TempDir())

	originalWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(originalWD) })
	unrelatedDir := t.TempDir()

	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	if err := os.Chdir(unrelatedDir); err != nil {
		t.Fatal(err)
	}
	os.Args = []string{"cage", "name"}
	code, nameOut, stderr := captureRun(t, run)
	if code != 0 {
		t.Fatalf("cage name failed: code=%d stderr=%q", code, stderr)
	}
	wantName := strings.TrimSpace(nameOut)
	if wantName == "" {
		t.Fatal("cage name returned empty output")
	}

	// Switch back to an unrelated directory before invoking `cage info`:
	// `cage info` must chdir to the managed workspace just like `cage name`.
	if err := os.Chdir(unrelatedDir); err != nil {
		t.Fatal(err)
	}
	os.Args = []string{"cage", "info"}
	code, infoOut, stderr := captureRun(t, run)
	if code != 0 {
		t.Fatalf("cage info failed: code=%d stderr=%q", code, stderr)
	}
	if !strings.Contains(infoOut, "vm_name="+wantName+"\n") {
		t.Fatalf("cage info vm_name mismatch: want %q in:\n%s", "vm_name="+wantName, infoOut)
	}

	os.Args = []string{"cage", "status"}
	code, _, stderr = captureRun(t, run)
	if code != 0 {
		t.Fatalf("cage status failed: code=%d stderr=%q", code, stderr)
	}
}

// captureRun redirects the process streams for the entry point, which writes
// through os.Stdout, os.Stderr and cli.Stdio.
func captureRun(t *testing.T, fn func() int) (int, string, string) {
	t.Helper()
	directory := t.TempDir()
	stdout, err := os.Create(filepath.Join(directory, "stdout"))
	if err != nil {
		t.Fatal(err)
	}
	stderr, err := os.Create(filepath.Join(directory, "stderr"))
	if err != nil {
		t.Fatal(err)
	}
	previousStdout, previousStderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = stdout, stderr
	defer func() { os.Stdout, os.Stderr = previousStdout, previousStderr }()

	code := fn()
	for _, file := range []*os.File{stdout, stderr} {
		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
	}
	out, err := os.ReadFile(stdout.Name())
	if err != nil {
		t.Fatal(err)
	}
	errOut, err := os.ReadFile(stderr.Name())
	if err != nil {
		t.Fatal(err)
	}
	return code, string(out), string(errOut)
}

func TestInitConfigFileAtomicExclusive(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	cfgPath := filepath.Join(profileDir, "config.json")
	t.Setenv("LADYBOX_CONFIG", cfgPath)

	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	// Extra arguments to init return exit code 2 (usage error).
	os.Args = []string{"cage", "init", "unexpected"}
	if code, _, _ := captureRun(t, run); code != 2 {
		t.Fatalf("init with extra arg returned %d, want 2", code)
	}
	if _, err := os.Stat(cfgPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed init created config.json: %v", err)
	}

	// First init creates valid config.json with no leftover temp files.
	os.Args = []string{"cage", "init"}
	code, stdout, stderr := captureRun(t, run)
	if code != 0 || !strings.Contains(stdout, cfgPath) {
		t.Fatalf("first init failed: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	cfg, err := cage.Load(cfgPath)
	if err != nil {
		t.Fatalf("created config failed validation: %v", err)
	}
	if cfg.ProxyURL == "" {
		t.Fatal("created config has empty default ProxyURL")
	}
	entries, err := os.ReadDir(profileDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".config-") {
			t.Fatalf("leftover temp file in profile dir: %s", entry.Name())
		}
	}

	// Second init must refuse overwrite and keep original content intact.
	original, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	os.Args = []string{"cage", "init"}
	if code, _, _ := captureRun(t, run); code != 1 {
		t.Fatalf("second init returned %d, want 1", code)
	}
	after, err := os.ReadFile(cfgPath)
	if err != nil || !bytes.Equal(original, after) {
		t.Fatalf("second init altered config.json: err=%v", err)
	}
}

func TestProxyStopAllowedWhenConfigMissingOrCorrupt(t *testing.T) {
	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	for _, tc := range []struct {
		name    string
		content string
		write   bool
	}{
		{name: "missing config", write: false},
		{name: "corrupt config", write: true, content: "{truncated"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profileDir := filepath.Join(t.TempDir(), "profile")
			if err := os.MkdirAll(profileDir, 0o700); err != nil {
				t.Fatal(err)
			}
			cfgPath := filepath.Join(profileDir, "config.json")
			if tc.write {
				if err := os.WriteFile(cfgPath, []byte(tc.content), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("LADYBOX_CONFIG", cfgPath)
			os.Args = []string{"cage", "proxy-stop"}
			code, _, stderr := captureRun(t, run)
			if code != 0 {
				t.Fatalf("proxy-stop failed with %s: code=%d stderr=%q", tc.name, code, stderr)
			}
		})
	}
}

func TestMutatingCommandsBlockedWhenControllerRunning(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(profileDir, "config.json")
	if err := initConfigFile(cfgPath); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)

	lock, err := core.OpenControllerLock(profileDir, os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	if err := core.LockController(lock); err != nil {
		lock.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = core.UnlockController(lock)
		_ = lock.Close()
	})

	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	for _, cmdArgs := range [][]string{
		{"proxy-start"},
		{"stop"},
		{"up"},
		{"setup"},
		{"update-tools"},
	} {
		t.Run("blocked_"+cmdArgs[0], func(t *testing.T) {
			os.Args = append([]string{"cage"}, cmdArgs...)
			code, _, stderr := captureRun(t, run)
			if code != 1 {
				t.Fatalf("%v returned %d, want 1 (stderr=%q)", cmdArgs, code, stderr)
			}
			if !strings.Contains(stderr, "桌面端控制服务正在运行") {
				t.Fatalf("%v missing desktop coordination error: %q", cmdArgs, stderr)
			}
		})
	}

	// Internal child spawned by cage serve carries CLAUDE_CAGE_JOB_ID and is exempt.
	t.Setenv(cage.JobEnv, "0123456789ab")
	if err := ensureNoRunningController(profileDir, "stop"); err != nil {
		t.Fatalf("internal job child was unexpectedly blocked: %v", err)
	}
}

func TestCLIUsageErrorsReturnExitCode2(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(profileDir, "config.json")
	if err := initConfigFile(cfgPath); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)

	previous := os.Args
	t.Cleanup(func() { os.Args = previous })

	for _, args := range [][]string{
		{"diagnostics"},
		{"diagnostics", "--json"},
		{"diagnostics", "--json", "--connection"},
		{"clipboard-files", "--json"},
		{"clipboard-files", "--json", "--connection"},
		{"desktop-file", "--json"},
		{"upload-files", "--json", "browser", "id"},
		{"browser-file", "--json", "save"},
		{"desktop", "--unknown-flag"},
		{"prepare-update", "--unknown-flag"},
		{"init", "extra"},
		{"stop", "--unknown-flag"},
		{"proxy-start", "extra"},
		{"proxy-stop", "extra"},
		{"check", "extra"},
		{"up", "extra"},
		{"login", "extra"},
		{"update-tools", "extra"},
		{"access", "extra"},
	} {
		t.Run(strings.Join(args, "_"), func(t *testing.T) {
			os.Args = append([]string{"cage"}, args...)
			code, _, _ := captureRun(t, run)
			if code != 2 {
				t.Fatalf("%v returned %d, want 2", args, code)
			}
		})
	}

	// Flexible flag order for --connection and stop --keep-proxy.
	rest, conn, err := extractConnectionFlag([]string{"diagnostics", "--connection=abc123", "--json", "/tmp/a.zip"})
	if err != nil || conn != "abc123" || !slices.Equal(rest, []string{"diagnostics", "--json", "/tmp/a.zip"}) {
		t.Fatalf("extractConnectionFlag failed: rest=%v conn=%q err=%v", rest, conn, err)
	}
	stopRest, keep, err := parseStopArgs([]string{"stop", "my-vm", "--keep-proxy"})
	if err != nil || !keep || !slices.Equal(stopRest, []string{"stop", "my-vm"}) {
		t.Fatalf("parseStopArgs failed: rest=%v keep=%v err=%v", stopRest, keep, err)
	}
}

func TestOpenWorkbenchSanitizesAndDoesNotBlock(t *testing.T) {
	if err := openWorkbench("file:///etc/passwd"); err == nil {
		t.Fatal("expected invalid scheme to be rejected")
	}
	if err := openWorkbench("--bad-flag"); err == nil {
		t.Fatal("expected flag-like address to be rejected")
	}

	// Fast failure must not leak secret URL fragment in error message.
	secret := "super-secret-ticket-99999"
	err := runBrowserWithTimeout("sh", []string{"-c", "exit 7", "sh", "http://localhost:1234/#" + secret}, 2*time.Second)
	if err == nil {
		t.Fatal("expected non-zero launcher error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("browser launcher error leaked ticket: %q", err.Error())
	}

	// A blocking browser launcher must time out without hanging.
	start := time.Now()
	if err := runBrowserWithTimeout("sh", []string{"-c", "sleep 0.6"}, 100*time.Millisecond); err == nil {
		t.Fatal("expected timeout error for slow browser launcher")
	}
	if elapsed := time.Since(start); elapsed >= 500*time.Millisecond {
		t.Fatalf("browser launcher blocked too long: %v", elapsed)
	}
}

func TestOpenWorkbenchUsesPrivateHTMLRedirectWithoutExposingTicketInArgv(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	launchDir := filepath.Join(profileDir, "launch")
	if err := os.MkdirAll(launchDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleFile := filepath.Join(launchDir, "workbench-stale.html")
	if err := os.WriteFile(staleFile, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleTime := time.Now().Add(-10 * time.Minute)
	if err := os.Chtimes(staleFile, staleTime, staleTime); err != nil {
		t.Fatal(err)
	}

	origLaunch := launchBrowserCommand
	origCleanup := scheduleLaunchFileCleanup
	origDelay := launchFileCleanupDelay
	t.Cleanup(func() {
		launchBrowserCommand = origLaunch
		scheduleLaunchFileCleanup = origCleanup
		launchFileCleanupDelay = origDelay
	})

	var launchedTarget string
	var scheduledProfile, scheduledPath string
	launchBrowserCommand = func(target string) error {
		launchedTarget = target
		return nil
	}
	scheduleLaunchFileCleanup = func(dir, path string) {
		scheduledProfile = dir
		scheduledPath = path
	}

	ticket := "one-time-secret-ticket-abcdef0123456789"
	targetURL := "http://localhost:17777/#" + ticket
	if err := openWorkbenchInDir(profileDir, targetURL); err != nil {
		t.Fatalf("openWorkbenchInDir failed: %v", err)
	}

	if !strings.HasPrefix(launchedTarget, "file://") {
		t.Fatalf("expected file:// redirect URL in browser argv, got %q", launchedTarget)
	}
	if strings.Contains(launchedTarget, ticket) {
		t.Fatalf("browser launch argv leaked one-time ticket: %q", launchedTarget)
	}
	if scheduledProfile != profileDir || scheduledPath == "" {
		t.Fatalf("expected cleanup scheduled for launch file, got profile=%q path=%q", scheduledProfile, scheduledPath)
	}
	if filepath.Dir(scheduledPath) != launchDir {
		t.Fatalf("redirect file created outside private launch dir: %q", scheduledPath)
	}
	if err := host.CheckPrivateFile(scheduledPath); err != nil {
		t.Fatalf("redirect HTML file is not private 0600: %v", err)
	}
	if _, err := os.Stat(staleFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale launch HTML file to be swept, stat err=%v", err)
	}

	rawHTML, err := os.ReadFile(scheduledPath)
	if err != nil {
		t.Fatal(err)
	}
	htmlText := string(rawHTML)
	for _, want := range []string{
		`lang="zh-CN"`,
		`<title>正在打开 LadyBox</title>`,
		`http-equiv="refresh"`,
		`window.location.replace(`,
		targetURL,
	} {
		if !strings.Contains(htmlText, want) {
			t.Fatalf("redirect HTML missing %q:\n%s", want, htmlText)
		}
	}

	// Delayed cleanup helper removes the managed HTML file and refuses unrelated paths.
	launchFileCleanupDelay = 0
	if code := cleanupLaunchFileCommand(profileDir, scheduledPath); code != 0 {
		t.Fatalf("cleanupLaunchFileCommand returned %d, want 0", code)
	}
	if _, err := os.Stat(scheduledPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cleanupLaunchFileCommand did not delete redirect HTML: %v", err)
	}
	outsideFile := filepath.Join(profileDir, "keep.json")
	if err := os.WriteFile(outsideFile, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code := cleanupLaunchFileCommand(profileDir, outsideFile); code == 0 {
		t.Fatal("cleanupLaunchFileCommand allowed deleting file outside launch dir")
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outside file was unexpectedly modified: %v", err)
	}

	// Browser launch failure must immediately delete the temporary redirect file.
	launchBrowserCommand = func(target string) error {
		return errors.New("browser launch failed")
	}
	if err := openWorkbenchInDir(profileDir, targetURL); err == nil {
		t.Fatal("expected launch failure to be returned")
	}
	entries, err := os.ReadDir(launchDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("launch failure left redirect files behind: %v", entries)
	}

	// Script-breaking characters in fragment are safely JSON-escaped.
	craftedHTML, err := buildWorkbenchRedirectHTML("http://localhost:17777/#a</script><img src=x>")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(craftedHTML), `</script><img`) {
		t.Fatalf("buildWorkbenchRedirectHTML failed to escape script tag:\n%s", craftedHTML)
	}
}

func TestUpAndLoginSkipRedundantSSHRunTrueWhenVsockReadyAndSanitizeProbeEnv(t *testing.T) {
	// Keep base path short under /tmp so macOS Unix domain socket ha.sock stays < 104 bytes.
	rootDir, err := os.MkdirTemp("/tmp", "lb-u-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(rootDir) })

	profileDir := filepath.Join(rootDir, "p")
	cfgPath := filepath.Join(profileDir, "config.json")
	if err := initConfigFile(cfgPath); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)
	t.Setenv("HOME", filepath.Join(rootDir, "h"))

	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	origArgs := os.Args
	origCLI := cliMainContextFn
	origStartSvc := startGuestServicesFn
	origVZStart := vzEngineStartFn
	t.Cleanup(func() {
		os.Args = origArgs
		cliMainContextFn = origCLI
		startGuestServicesFn = origStartSvc
		vzEngineStartFn = origVZStart
	})

	var cliCalls [][]string
	var svcCalls int
	var vzStarts []string
	var envInsideStartSvc string

	cliMainContextFn = func(_ context.Context, args []string, _ cli.IO) int {
		cliCalls = append(cliCalls, append([]string(nil), args...))
		return 0
	}
	startGuestServicesFn = func(_ context.Context, _ string, _, _ io.Writer) error {
		svcCalls++
		envInsideStartSvc = os.Getenv(verifiedExitProbeEnv)
		return nil
	}
	vzEngineStartFn = func(_ context.Context, _ *vzengine.Engine, name string, _ io.Writer) error {
		vzStarts = append(vzStarts, name)
		return nil
	}

	// 1. Before any VM exists on disk, `cage up` falls back to cli.MainContext(["run", "true"]) to clone base.
	os.Args = []string{"cage", "up"}
	if code, _, stderr := captureRun(t, run); code != 0 {
		t.Fatalf("cage up (uncreated VM) failed: code=%d stderr=%q", code, stderr)
	}
	if len(cliCalls) != 1 || !slices.Equal(cliCalls[0], []string{"run", "true"}) || len(vzStarts) != 0 || svcCalls != 1 {
		t.Fatalf("expected fallback cli run true on uncreated VM, got cli=%v vzStarts=%v svc=%d", cliCalls, vzStarts, svcCalls)
	}

	// Create valid VZ instance directory with primary transfer mount and userdata disk.
	envDir := cage.EnvironmentDir(profileDir)
	if err := os.MkdirAll(envDir, 0o700); err != nil {
		t.Fatal(err)
	}
	instName := cage.InstanceName(profileDir, envDir)
	instDir := filepath.Join(profileDir, "state", "lima", instName)
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	vzCfg := &vzengine.InstanceConfig{
		Name:      instName,
		MountType: "virtiofs",
		Mounts: []spec.Mount{{
			Location:   envDir,
			MountPoint: "/home/devuser/Workspace",
			Writable:   true,
		}},
		AdditionalDisks: []string{"userdata"},
	}
	if err := vzengine.SaveInstanceConfig(instDir, vzCfg); err != nil {
		t.Fatal(err)
	}

	// 2. Stopped existing VM with suspend snapshot: `cage up` starts directly via vzengine without `cli run true`!
	if err := os.WriteFile(filepath.Join(instDir, vzengine.SuspendStateFile), []byte("vzmstate"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(instDir, vzengine.SuspendMetaFile), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	cliCalls, vzStarts, svcCalls = nil, nil, 0
	t.Setenv(verifiedExitProbeEnv, "forged-from-standalone-shell")

	os.Args = []string{"cage", "up"}
	if code, _, stderr := captureRun(t, run); code != 0 {
		t.Fatalf("cage up (stopped suspended VM) failed: code=%d stderr=%q", code, stderr)
	}
	if len(cliCalls) != 0 || !slices.Equal(vzStarts, []string{instName}) || svcCalls != 1 {
		t.Fatalf("expected direct vzengine.Start with 0 cli run true calls, got cli=%v vzStarts=%v svc=%d", cliCalls, vzStarts, svcCalls)
	}
	if envInsideStartSvc != "" {
		t.Fatalf("standalone CLI cage up failed to strip forged %s: got %q", verifiedExitProbeEnv, envInsideStartSvc)
	}

	// 3. Running VM with VsockReady=true: `cage up` and `cage login` skip `run true` completely!
	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	if err := os.WriteFile(filepath.Join(instDir, vzengine.HostAgentPID), []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vz/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(vzengine.DaemonStatus{
			Instance:   instName,
			PID:        os.Getpid(),
			Running:    true,
			Resumed:    true,
			VsockReady: true,
		})
	})
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	// Controller-managed child (valid CLAUDE_CAGE_JOB_ID) preserves verified exit probe env.
	t.Setenv(cage.JobEnv, "0123456789abcdef")
	t.Setenv(verifiedExitProbeEnv, "controller-issued-token")
	cliCalls, vzStarts, svcCalls = nil, nil, 0
	os.Args = []string{"cage", "up"}
	if code, _, stderr := captureRun(t, run); code != 0 {
		t.Fatalf("cage up (running vsock-ready VM) failed: code=%d stderr=%q", code, stderr)
	}
	if len(cliCalls) != 0 || len(vzStarts) != 0 || svcCalls != 1 {
		t.Fatalf("expected 0 cli calls and 0 vz starts when already Running+VsockReady, got cli=%v vz=%v svc=%d", cliCalls, vzStarts, svcCalls)
	}
	if envInsideStartSvc != "controller-issued-token" {
		t.Fatalf("controller-managed child lost %s: got %q", verifiedExitProbeEnv, envInsideStartSvc)
	}

	// `cage login` on Running+VsockReady VM skips `run true` and only invokes interactive login shell once.
	cliCalls, vzStarts, svcCalls = nil, nil, 0
	os.Args = []string{"cage", "login"}
	if code, _, stderr := captureRun(t, run); code != 0 {
		t.Fatalf("cage login (running vsock-ready VM) failed: code=%d stderr=%q", code, stderr)
	}
	if len(cliCalls) != 1 || cliCalls[0][0] != "run" || cliCalls[0][1] != "--tty" || len(vzStarts) != 0 || svcCalls != 1 {
		t.Fatalf("expected cage login to skip `run true` and only invoke `--tty` login, got cli=%v vz=%v svc=%d", cliCalls, vzStarts, svcCalls)
	}
}

func TestServeAndServeDesktopScrubHostProxyAndCredentialEnv(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	cfgPath := filepath.Join(profileDir, "config.json")
	if err := initConfigFile(cfgPath); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LADYBOX_CONFIG", cfgPath)

	origArgs := os.Args
	origServe := serveWorkbenchFn
	origServeDesktop := serveDesktopWorkbenchFn
	t.Cleanup(func() {
		os.Args = origArgs
		serveWorkbenchFn = origServe
		serveDesktopWorkbenchFn = origServeDesktop
	})

	for _, subcmd := range []string{"serve", "serve-desktop"} {
		t.Run(subcmd, func(t *testing.T) {
			for _, name := range scrubbedHostEnvVars {
				t.Setenv(name, "should-be-scrubbed-"+name)
			}
			var observed map[string]string
			capture := func(_ string) error {
				observed = make(map[string]string, len(scrubbedHostEnvVars))
				for _, name := range scrubbedHostEnvVars {
					if v, ok := os.LookupEnv(name); ok {
						observed[name] = v
					}
				}
				return nil
			}
			serveWorkbenchFn = capture
			serveDesktopWorkbenchFn = capture

			os.Args = []string{"cage", subcmd}
			if code, _, stderr := captureRun(t, run); code != 0 {
				t.Fatalf("cage %s failed: code=%d stderr=%q", subcmd, code, stderr)
			}
			if observed == nil {
				t.Fatalf("serve handler was not invoked for %s", subcmd)
			}
			if len(observed) != 0 {
				t.Fatalf("cage %s leaked host proxy/credential env vars: %v", subcmd, observed)
			}
		})
	}
}
