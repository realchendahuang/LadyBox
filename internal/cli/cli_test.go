package cli

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
)

type cliResult struct {
	Stdout, Stderr string
	Code           int
}

func run(t *testing.T, args ...string) cliResult {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := Main(args, IO{Stdin: strings.NewReader(""), Stdout: &stdout, Stderr: &stderr})
	return cliResult{Stdout: stdout.String(), Stderr: stderr.String(), Code: code}
}

func TestMainValidation(t *testing.T) {
	proj, _ := filepath.EvalSymlinks(t.TempDir())
	t.Chdir(proj)
	t.Setenv("PWD", proj)
	for _, args := range [][]string{
		{"version"}, {"--version"}, {"-V"},
		{"name"}, {"name", proj},
	} {
		if r := run(t, args...); r.Code != 0 || r.Stdout == "" {
			t.Errorf("agent-vm %q: code=%d stdout=%q stderr=%q", args, r.Code, r.Stdout, r.Stderr)
		}
	}
	for _, args := range [][]string{
		{"version", "--min", "999.0.0"},
		{"version", "--min"}, {"version", "--min", "x"}, {"version", "--min", ""}, {"version", "--max", "1"},
		{"frobnicate"},
		{"--disk"}, {"--disk", "10G", "claude"}, {"--disk=0", "shell"}, {"--memory", "-1"}, {"--ram=x"},
		{"--cpus", "01"}, {"--ssh-port", "80"}, {"--ssh-port", "70000"}, {"--ssh-port=00"},
		{"--readonly", "stop"}, {"--disk", "10", "--rm", "list"}, {"--rm", "version"}, {"--scratch", "help"},
		{"--unsafe-writable-git=1", "name"}, {"--unsafe-disable-security-prompts", "doctor"},
	} {
		if r := run(t, args...); r.Code == 0 {
			t.Errorf("agent-vm %q succeeded unexpectedly: stdout=%q stderr=%q", args, r.Stdout, r.Stderr)
		}
	}
}

func TestHelp(t *testing.T) {
	for _, args := range [][]string{{}, {"help"}, {"--help"}, {"-h"}} {
		r := run(t, args...)
		if r.Code != 0 || r.Stdout != helpText || r.Stderr != "" {
			t.Errorf("%q: %+v", args, r)
		}
	}
	if strings.Contains(helpText, "Lima build") || strings.Contains(helpText, "agent-vm.sh") {
		t.Error("the help still offers a Lima build or the clone")
	}
}

// A copy a package manager installed is updated by it: the installer's
// would land ahead of it on the PATH.
func TestUpdateCommand(t *testing.T) {
	for exe, want := range map[string]string{
		"/nix/store/abc-agent-vm-0.3.1/bin/agent-vm":       "nix profile upgrade",
		"/opt/homebrew/Cellar/agent-vm/0.3.1/bin/agent-vm": "brew upgrade agent-vm",
		"/usr/bin/agent-vm":                                ".deb or .rpm",
		"/home/u/.local/share/agent-vm/0.3.1/agent-vm":     "install.sh | sh",
		"/usr/local/bin/agent-vm":                          "install.sh | sh",
		"":                                                 "install.sh | sh",
	} {
		if got := updateCommandFor(exe); !strings.Contains(got, want) {
			t.Errorf("%q: %q", exe, got)
		}
	}
}

func TestSplit(t *testing.T) {
	for _, c := range []struct {
		in   []string
		cmd  []string
		tty  bool
		opts VMOpts
	}{
		{[]string{"docker", "run", "--rm", "x"}, []string{"docker", "run", "--rm", "x"}, false, newVMOpts()},
		{[]string{"--rm", "--tty", "htop"}, []string{"htop"}, true, VMOpts{RM: true, SSHPort: -1}},
		{[]string{"--disk=5", "--", "--rm"}, []string{"--rm"}, false, VMOpts{Disk: 5, SSHPort: -1}},
		{[]string{"--ssh-port", "0", "--ram", "4", "x"}, []string{"x"}, false, VMOpts{Memory: 4, SSHPort: 0}},
		{[]string{"--readonly", "--scratch", "--reset", "--unsafe-writable-git", "--unsafe-disable-security-prompts"}, []string{}, false,
			VMOpts{ReadOnly: true, Scratch: true, Reset: true, UnsafeWritableGit: true, UnsafeNoPrompts: true, SSHPort: -1}},
	} {
		opts := newVMOpts()
		cmd, tty, err := opts.split(c.in)
		if err != nil || strings.Join(cmd, " ") != strings.Join(c.cmd, " ") || tty != c.tty || opts != c.opts {
			t.Errorf("split(%q) = %q, %v, %+v, %v", c.in, cmd, tty, opts, err)
		}
	}
}
