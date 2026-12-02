package cli

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	agentvm "github.com/sylvinus/agent-vm"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vm/vmtest"
	"github.com/sylvinus/agent-vm/internal/vmname"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

// setupRun runs setup against a fake, with the host's prerequisites taken
// as met, and returns what the guest was given to run.
func setupRun(t *testing.T, args ...string) (*testEnv, int, []string) {
	t.Helper()
	te := newTestEnv(t, vmtest.New())
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	var stdin []string
	te.fake.ShellFunc = func(name string, o vm.ShellOpts) int {
		b, _ := io.ReadAll(o.Stdin)
		stdin = append(stdin, string(b))
		return 0
	}
	code := te.setupBase(append([]string{"setup"}, args...))
	return te, code, stdin
}

// setupBase runs setup with cleared buffers.
func (te *testEnv) setupBase(args []string) int {
	te.stdout.Reset()
	te.stderr.Reset()
	te.fake.Calls = nil
	return te.main(context.Background(), args)
}

func exportsOf(t *testing.T, stdin []string) map[string]string {
	t.Helper()
	wantTail := agentvm.SetupScript + baseCleanupScript
	if len(stdin) == 0 || !strings.HasSuffix(stdin[0], wantTail) {
		t.Fatalf("the setup script was not run: %q", stdin)
	}
	m := map[string]string{}
	for _, l := range strings.Split(strings.TrimSuffix(stdin[0], wantTail), "\n") {
		if k, v, ok := strings.Cut(strings.TrimPrefix(l, "export AGENT_VM_INSTALL_"), "="); ok {
			m[k] = v
		}
	}
	return m
}

func on(m map[string]string) string {
	var out []string
	for _, n := range software {
		if m[strings.ToUpper(strings.ReplaceAll(n, "-", "_"))] == "1" {
			out = append(out, n)
		}
	}
	return strings.Join(out, ",")
}

func TestSetupPreinstall(t *testing.T) {
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--preinstall=default"}, "python,node,docker,chromium,gh,claude,opencode,codex,vibe,mcp-chrome"},
		{[]string{"--preinstall", "--disk", "20"}, "python,node,docker,chromium,gh,claude,opencode,codex,vibe,mcp-chrome"},
		{[]string{"--preinstall=none"}, ""},
		{[]string{"--preinstall=all"}, strings.Join(software, ",")},
		{[]string{"--preinstall=python, docker,claude"}, "python,docker,claude"},
		{[]string{"--preinstall=code-opencode"}, "opencode,code-server,code-opencode"},
		{[]string{"--preinstall=code-vibe"}, "code-server,code-vibe"},
		// Codex needs npm: node goes in, and it is said.
		{[]string{"--preinstall=codex"}, "node,codex"},
	} {
		te, code, stdin := setupRun(t, c.args...)
		if code != 0 {
			t.Fatalf("%q: %d %s", c.args, code, te.out())
		}
		if got := on(exportsOf(t, stdin)); got != c.want {
			t.Errorf("%q: %s, want %s", c.args, got, c.want)
		}
		if c.want == "node,codex" && !strings.Contains(te.out(), "Enabling Node.js because Codex CLI requires npm.") {
			t.Errorf("node not said: %s", te.out())
		}
	}
	te, code, _ := setupRun(t, "--preinstall=Claude")
	if code != exitUsage || !strings.Contains(te.out(), "Unknown preinstall name: Claude (names are lowercase)") {
		t.Errorf("unknown name: %s", te.out())
	}
	te, code, _ = setupRun(t, "--reset")
	if code != exitUsage || !strings.Contains(te.out(), "Unknown option: --reset") {
		t.Errorf("--reset: %s", te.out())
	}
	for _, args := range [][]string{{"--rm"}, {"--scratch"}, {"--ssh-port=2222"}, {"--disk", "10G"}, {"--disk"}, {"--unsafe-writable-git"}, {"--unsafe-disable-security-prompts"}} {
		if te, code, _ = setupRun(t, args...); code != exitUsage || te.fake.CallLog() != "" {
			t.Errorf("%q: %d %s", args, code, te.out())
		}
	}
	te, code, _ = setupRun(t, "--help")
	if code != 0 || te.stdout.String() != setupHelp {
		t.Error("--help")
	}
}

// wizardRun is setupRun on a terminal, answering the wizard.
func wizardRun(t *testing.T, answers ...string) (*testEnv, []string) {
	t.Helper()
	te := newTestEnv(t, vmtest.New(), answers...)
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	var stdin []string
	te.fake.ShellFunc = func(name string, o vm.ShellOpts) int {
		b, _ := io.ReadAll(o.Stdin)
		stdin = append(stdin, string(b))
		return 0
	}
	if code := te.setupBase([]string{"setup"}); code != 0 {
		t.Fatalf("%d %s", code, te.out())
	}
	return te, stdin
}

func TestSetupWizard(t *testing.T) {
	// Enter everywhere: the default set and resources.
	te, stdin := wizardRun(t)
	if got := on(exportsOf(t, stdin)); got != strings.Join(defaultSoftware, ",") {
		t.Errorf("default: %s", got)
	}
	if b := te.fake.VMs[vmname.Template]; b.CPUs != 1 || b.Memory != 3<<30 || b.Disk != 10<<30 {
		t.Errorf("default resources: %+v", b)
	}
	if !strings.Contains(te.out(), "  Resources: CPUs: 1, Memory: 3 GiB, Disk: 10 GiB\n") {
		t.Errorf("resources not shown: %s", te.out())
	}

	// Each component: Claude and Codex as extensions only, whose Chrome
	// DevTools MCP needs Node.js; code-server makes the default memory 4.
	te, stdin = wizardRun(t,
		"n",                   // the default set
		"", "n", "y", "n", "", // Claude, OpenCode, Codex, Vibe, Pi
		"y", "2", // code-server, extension only
		"n", "y", "n", "y", "", // Docker, Chromium, gh, Chrome MCP, Playwright MCP
		"n", "y", "", "", // Python, Ruby, Rust, Go
		"n", "15", "", "3") // resources
	if got := on(exportsOf(t, stdin)); got != "node,ruby,chromium,code-server,code-claude,code-codex,mcp-chrome" {
		t.Errorf("picked: %s", got)
	}
	if b := te.fake.VMs[vmname.Template]; b.CPUs != 3 || b.Memory != 4<<30 || b.Disk != 15<<30 {
		t.Errorf("resources: %+v", b)
	}
	if !strings.Contains(te.out(), "Node.js 24: yes (Chrome DevTools MCP uses npx)") || !strings.Contains(te.out(), "  agent-vm code\n") ||
		strings.Contains(te.out(), "  agent-vm claude\n") {
		t.Errorf("output: %s", te.out())
	}

	// OpenCode as extension only (keeps the required OpenCode CLI)
	te, stdin = wizardRun(t,
		"n",                    // the default set
		"n", "y", "n", "n", "", // Claude, OpenCode, Codex, Vibe, Pi
		"y", "2", // code-server, extension only
		"n", "n", "n", // Docker, Chromium, gh
		"n", "n", "", "", "", // Python, Node, Ruby, Rust, Go
		"", // resources
	)
	if got := on(exportsOf(t, stdin)); got != "opencode,code-server,code-opencode" {
		t.Errorf("opencode extension: %s", got)
	}
	if !strings.Contains(te.out(), "OpenCode's extension needs its command line: it stays installed.") {
		t.Errorf("note not shown: %s", te.out())
	}
}

// code-server makes the default memory 4, but --memory wins. No terminal:
// no wizard, the default set.
func TestSetupWizardMemory(t *testing.T) {
	te := newTestEnv(t, vmtest.New(), "n", "", "", "", "", "", "y")
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	if te.setupBase([]string{"setup", "--memory", "2"}) != 0 {
		t.Fatal(te.out())
	}
	if b := te.fake.VMs[vmname.Template]; b.Memory != 2<<30 || !strings.Contains(te.out(), "code-server (VS Code") {
		t.Errorf("--memory with code-server: %+v %s", b, te.out())
	}

	te, code, stdin := setupRun(t)
	if code != 0 || strings.Contains(te.out(), "setup wizard") || on(exportsOf(t, stdin)) != strings.Join(defaultSoftware, ",") {
		t.Errorf("no terminal: %d %s", code, te.out())
	}
}

func TestSetupFailures(t *testing.T) {
	for _, c := range []struct{ op, want string }{
		{"create", "Error: Failed to create base VM. Full log: "},
		{"start", "Error: Failed to start base VM. Full log: "},
		{"shell", "Error: Setup script failed. Full log: "},
	} {
		te := newTestEnv(t, vmtest.New())
		te.fake.FailOn = map[string]error{c.op: errors.New("boom")}
		if te.setupBase([]string{"setup", "--preinstall=none"}) != 1 || !strings.Contains(te.out(), c.want+te.state.Path("setup.log")) {
			t.Errorf("%s: %s", c.op, te.out())
		}
		if log, _ := os.ReadFile(te.state.Path("setup.log")); !strings.Contains(string(log), "boom") {
			t.Errorf("%s: log %q", c.op, log)
		}
		if _, err := os.Stat(te.state.Path(state.BaseVersion)); err == nil {
			t.Errorf("%s: ready marker", c.op)
		}
	}
	// A base that does not stop is not marked ready: Lima clones only a
	// stopped one.
	te := newTestEnv(t, vmtest.New())
	te.fake.Sticky[building] = true
	if te.setupBase([]string{"setup", "--preinstall=none"}) != 1 || !strings.Contains(te.out(), "the new base VM is set up but did not stop") {
		t.Errorf("running base: %s", te.out())
	}
	if _, err := os.Stat(te.state.Path(state.BaseVersion)); err == nil {
		t.Error("a running base was marked ready")
	}
}

// Said only to someone with VMs cloned from the previous base.
func TestSetupExistingNote(t *testing.T) {
	const note = "Existing VMs were not updated"
	te, _, _ := setupRun(t, "--preinstall=none")
	if strings.Contains(te.out(), note) {
		t.Errorf("no VM, but: %s", te.out())
	}
	te.fake.VMs["proj-deadbeef"] = &vm.Instance{Name: "proj-deadbeef", Status: vm.Stopped}
	if te.setupBase([]string{"setup", "--preinstall=none"}) != 0 || !strings.Contains(te.out(), note) {
		t.Errorf("with a VM: %s", te.out())
	}
}

func TestSetupBase(t *testing.T) {
	te, code, stdin := setupRun(t, "--preinstall=none", "--disk", "12", "--memory=5", "--cpus", "2")
	if code != 0 {
		t.Fatalf("%d %s", code, te.out())
	}
	base := te.fake.VMs[vmname.Template]
	if base == nil || base.Status != vm.Stopped || base.CPUs != 2 || base.Memory != 5<<30 || base.Disk != 12<<30 || len(base.Mounts) != 0 {
		t.Fatalf("base: %+v", base)
	}
	if !strings.HasPrefix(te.fake.CallLog(), "delete base-building\ncreate base-building template:debian-13\nstart base-building\nshell base-building bash -l\nstop base-building\ndelete base\nclone base-building base\ndelete base-building") {
		t.Errorf("calls:\n%s", te.fake.CallLog())
	}
	if len(stdin) != 1 {
		t.Errorf("guest stdin: %q", stdin)
	}
	if te.state.Read(state.BaseBuiltBy) == "" || te.state.Read(state.BaseVersion) == "" {
		t.Error("markers not written")
	}
	if !strings.Contains(te.out(), "Base VM ready.") || strings.Contains(te.out(), "agent-vm claude") {
		t.Errorf("output: %s", te.out())
	}
	// The user's setup.sh, CRs dropped, under zsh; a failure fails setup and
	// leaves no marker.
	os.WriteFile(te.state.Path("setup.sh"), []byte("echo x\r\n"), 0o644)
	var got []string
	te.fake.ShellFunc = func(name string, o vm.ShellOpts) int {
		b, _ := io.ReadAll(o.Stdin)
		got = append(got, strings.Join(o.Args, " ")+": "+string(b))
		if o.Args[0] == "zsh" {
			return 1
		}
		return 0
	}
	if te.setupBase([]string{"setup", "--preinstall=none"}) != 1 || !strings.Contains(te.out(), "Custom setup script failed") {
		t.Errorf("failing setup.sh: %s", te.out())
	}
	if len(got) != 2 || got[1] != "zsh -l: echo x\n" {
		t.Errorf("setup.sh: %q", got)
	}
	// The base from before is untouched.
	if _, err := os.Stat(te.state.Path(state.BaseVersion)); err != nil || te.fake.VMs[vmname.Template] == nil {
		t.Error("a failed setup took the base from before")
	}
}

func TestCageCustomSetupUsesBashRegardlessOfGuestLoginShell(t *testing.T) {
	te, code, _ := setupRun(t, "--preinstall=none")
	if code != 0 {
		t.Fatal(te.out())
	}
	t.Setenv("LADYBOX_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	if err := os.WriteFile(te.state.Path("setup.sh"), []byte("set -euo pipefail\nlocal_marker=ready\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var commands []string
	te.fake.ShellFunc = func(_ string, options vm.ShellOpts) int {
		_, _ = io.Copy(io.Discard, options.Stdin)
		commands = append(commands, strings.Join(options.Args, " "))
		return 0
	}
	if result := te.setupBase([]string{"setup", "--preinstall=none"}); result != 0 {
		t.Fatalf("%d: %s", result, te.out())
	}
	if len(commands) != 2 || commands[1] != "bash -l" {
		t.Fatalf("Cage script ran in the guest login shell: %v", commands)
	}
}

func TestCageSetupResumesExistingBuild(t *testing.T) {
	t.Setenv("LADYBOX_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }

	// 1. A build that completed Create+Start and failed during provisioning
	// writes the ready marker and can be resumed with matching specs.
	te := newTestEnv(t, vmtest.New())
	te.fake.FailOn = map[string]error{"shell": errors.New("network interrupted")}
	if code := te.setupBase([]string{"setup", "--cpus", "2", "--memory", "4", "--disk", "24", "--preinstall=none"}); code != 1 {
		t.Fatalf("expected initial provisioning failure, got %d: %s", code, te.out())
	}
	if _, err := os.Stat(te.state.Path(buildingReadyMarker)); err != nil {
		t.Fatalf("ready marker missing after Create+Start: %v", err)
	}
	te.fake.FailOn = nil
	if code := te.setupBase([]string{"setup", "--cpus", "2", "--memory", "4", "--disk", "24", "--preinstall=none"}); code != 0 {
		t.Fatalf("resume failed: %s", te.out())
	}
	log := te.fake.CallLog()
	if strings.Contains(log, "create base-building") || !strings.Contains(log, "clone base-building base") {
		t.Fatalf("healthy matching build was recreated instead of resumed:\n%s", log)
	}
	if strings.Contains(te.out(), "code\n") || !strings.Contains(te.out(), "desktop\n") {
		t.Fatalf("LadyBox setup summary contains legacy command or misses desktop:\n%s", te.out())
	}
	if _, err := os.Stat(te.state.Path(buildingReadyMarker)); !os.IsNotExist(err) {
		t.Fatalf("ready marker should be cleared after swapBase, got err=%v", err)
	}
}

func TestCageSetupDoesNotResumeWithoutMarkerOrOnSpecMismatch(t *testing.T) {
	t.Setenv("LADYBOX_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }

	t.Run("missing ready marker rebuilds", func(t *testing.T) {
		te := newTestEnv(t, vmtest.New())
		te.fake.VMs[building] = &vm.Instance{Name: building, Status: vm.Stopped, CPUs: 2, Memory: 4 << 30, Disk: 24 << 30}
		if code := te.setupBase([]string{"setup", "--cpus", "2", "--memory", "4", "--disk", "24", "--preinstall=none"}); code != 0 {
			t.Fatalf("rebuild failed: %s", te.out())
		}
		log := te.fake.CallLog()
		if !strings.Contains(log, "delete base-building\ncreate base-building") {
			t.Fatalf("build without Create+Start marker should be recreated:\n%s", log)
		}
	})

	t.Run("resource mismatch rebuilds", func(t *testing.T) {
		te := newTestEnv(t, vmtest.New())
		te.fake.FailOn = map[string]error{"shell": errors.New("interrupted")}
		if code := te.setupBase([]string{"setup", "--cpus", "2", "--memory", "4", "--disk", "24", "--preinstall=none"}); code != 1 {
			t.Fatalf("expected failure, got %d", code)
		}
		te.fake.FailOn = nil
		if code := te.setupBase([]string{"setup", "--cpus", "2", "--memory", "6", "--disk", "24", "--preinstall=none"}); code != 0 {
			t.Fatalf("rebuild on memory change failed: %s", te.out())
		}
		log := te.fake.CallLog()
		if !strings.Contains(log, "delete base-building\ncreate base-building") {
			t.Fatalf("build with different memory spec should be recreated:\n%s", log)
		}
		if got := te.fake.VMs[vmname.Template].Memory; got != 6<<30 {
			t.Fatalf("base memory = %d, want %d", got, int64(6)<<30)
		}
	})
}

func TestSwapBasePrechecksDiskSpaceBeforeDeletingOldTemplate(t *testing.T) {
	savedFree, savedUsage := swapFreeGiB, dirDiskUsageBytes
	t.Cleanup(func() {
		swapFreeGiB = savedFree
		dirDiskUsageBytes = savedUsage
	})

	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }

	te := newTestEnv(t, vmtest.New())
	te.fake.VMs[vmname.Template] = &vm.Instance{Name: vmname.Template, Status: vm.Stopped, CPUs: 2, Memory: 4 << 30, Disk: 24 << 30}
	if err := te.state.Write(state.BaseVersion, []byte("123456\n")); err != nil {
		t.Fatal(err)
	}

	dirDiskUsageBytes = func(string) (int64, error) { return 4 << 30, nil }
	swapFreeGiB = func(string) (int, bool) { return 2, true }

	if code := te.setupBase([]string{"setup", "--preinstall=none"}); code != 1 {
		t.Fatalf("expected swapBase failure on low disk space, got %d:\n%s", code, te.out())
	}
	if !strings.Contains(te.out(), "insufficient free disk space") {
		t.Fatalf("missing disk space error:\n%s", te.out())
	}
	if strings.Contains(te.fake.CallLog(), "delete base\n") || strings.Contains(te.fake.CallLog(), "clone base-building base") {
		t.Fatalf("old base was deleted despite insufficient space:\n%s", te.fake.CallLog())
	}
	if te.fake.VMs[vmname.Template] == nil || te.state.Read(state.BaseVersion) != "123456" {
		t.Fatalf("existing base template or marker was lost on low disk space")
	}

	// Once enough space is available, swapBase proceeds normally.
	swapFreeGiB = func(string) (int, bool) { return 10, true }
	if code := te.setupBase([]string{"setup", "--preinstall=none"}); code != 0 {
		t.Fatalf("setup with sufficient space failed: %s", te.out())
	}
	if !strings.Contains(te.fake.CallLog(), "clone base-building base") {
		t.Fatalf("expected clone when free space is sufficient:\n%s", te.fake.CallLog())
	}
}

func TestSetupCanceledContextStillStopsBuildingVM(t *testing.T) {
	te := newTestEnv(t, vmtest.New())
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	ctx, cancel := context.WithCancel(context.Background())
	te.fake.ShellFunc = func(string, vm.ShellOpts) int {
		cancel()
		return 130
	}
	if code := te.main(ctx, []string{"setup", "--preinstall=none"}); code != 1 {
		t.Fatalf("canceled setup returned %d", code)
	}
	if !strings.Contains(te.fake.CallLog(), "stop base-building") {
		t.Fatalf("canceled setup did not stop base-building:\n%s", te.fake.CallLog())
	}
	if te.fake.VMs[building] == nil || te.fake.VMs[building].Status != vm.Stopped {
		t.Fatalf("base-building remained running after cancellation: %+v", te.fake.VMs[building])
	}
}

type diskPopulatingCloneBackend struct {
	*vmtest.Fake
	limaHome string
}

func (b *diskPopulatingCloneBackend) Clone(ctx context.Context, from, to string) error {
	if err := b.Fake.Clone(ctx, from, to); err != nil {
		return err
	}
	dst := filepath.Join(b.limaHome, to)
	if err := os.MkdirAll(filepath.Join(dst, "kernel"), 0o700); err != nil {
		return err
	}
	for rel, content := range map[string]string{
		"vz.json":           `{"name":"base"}`,
		"disk":              "root-disk-placeholder",
		"vz-efi":            "efi-vars",
		"kernel/vmlinuz":    "kernel-image",
		"kernel/initrd.img": "initrd-image",
		"kernel/boot.json":  `{"cmdline":"ro"}`,
		"cidata.iso":        "cloud-init-seed-iso",
		"ha.stdout.log":     "stdout-log",
		"ha.stderr.log":     "stderr-log",
		"serialv.log":       "serial-log",
		"cage-running.json": `{"pid":12345}`,
	} {
		if err := os.WriteFile(filepath.Join(dst, rel), []byte(content), 0o600); err != nil {
			return err
		}
	}
	return nil
}

func TestSetupBaseSlimsGuestAndPrunesBaseTemplateArtifacts(t *testing.T) {
	// 1. Validate baseCleanupScript syntax, brand-neutrality, APT index preservation, and fstrim.
	if strings.Contains(strings.ToLower(baseCleanupScript), "ladybox") {
		t.Fatalf("baseCleanupScript must not contain brand string 'ladybox':\n%s", baseCleanupScript)
	}
	for _, want := range []string{
		"sudo apt-get clean",
		"/tmp",
		"/var/tmp",
		"sudo fstrim -av 2>/dev/null || true",
	} {
		if !strings.Contains(baseCleanupScript, want) {
			t.Fatalf("baseCleanupScript missing %q:\n%s", want, baseCleanupScript)
		}
	}
	if strings.Contains(baseCleanupScript, "_Packages") || strings.Contains(baseCleanupScript, "/var/lib/dpkg") {
		t.Fatalf("baseCleanupScript must preserve APT package lists and dpkg metadata:\n%s", baseCleanupScript)
	}
	cmd := exec.Command("bash", "-n")
	cmd.Stdin = strings.NewReader(baseCleanupScript)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("baseCleanupScript invalid bash syntax: %v\n%s", err, out)
	}

	// 2. Verify swapBase removes ephemeral cidata.iso and logs from base/ while keeping clone-essential assets.
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	te := newTestEnv(t, vmtest.New())
	limaHome := LimaHome(te.state)
	te.newBack = func() (vm.Backend, error) {
		return &diskPopulatingCloneBackend{Fake: te.fake, limaHome: limaHome}, nil
	}

	t.Setenv("LADYBOX_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	if err := os.WriteFile(te.state.Path("setup.sh"), []byte("echo custom-provision\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var shellInputs []string
	te.fake.ShellFunc = func(_ string, opts vm.ShellOpts) int {
		b, _ := io.ReadAll(opts.Stdin)
		shellInputs = append(shellInputs, string(b))
		return 0
	}

	if code := te.setupBase([]string{"setup", "--preinstall=none"}); code != 0 {
		t.Fatalf("setup failed (%d): %s", code, te.out())
	}
	if len(shellInputs) != 2 || !strings.HasSuffix(shellInputs[1], baseCleanupScript) {
		t.Fatalf("expected custom LadyBox setup.sh to finish with baseCleanupScript; got %d shell calls", len(shellInputs))
	}

	baseDir := filepath.Join(limaHome, vmname.Template)
	for _, removed := range []string{"cidata.iso", "ha.stdout.log", "ha.stderr.log", "serialv.log", "cage-running.json"} {
		if _, err := os.Stat(filepath.Join(baseDir, removed)); !os.IsNotExist(err) {
			t.Errorf("expected ephemeral artifact %s to be pruned from base/, got err=%v", removed, err)
		}
	}
	for _, kept := range []string{"vz.json", "disk", "vz-efi", "kernel/vmlinuz", "kernel/initrd.img", "kernel/boot.json"} {
		if _, err := os.Stat(filepath.Join(baseDir, kept)); err != nil {
			t.Errorf("expected essential base asset %s to be preserved, got err=%v", kept, err)
		}
	}
}

type coldStopObservingBackend struct {
	*vmtest.Fake
	stopColdFlags []bool
}

func (b *coldStopObservingBackend) Stop(ctx context.Context, name string) error {
	b.stopColdFlags = append(b.stopColdFlags, vzengine.IsColdStop(ctx))
	return b.Fake.Stop(ctx, name)
}

func TestSetupStopsBuildingWithColdStopContextPreservingCallLog(t *testing.T) {
	host.CPUs = func() int { return 64 }
	host.MemGiB = func() int { return 256 }
	te := newTestEnv(t, vmtest.New())
	obs := &coldStopObservingBackend{Fake: te.fake}
	te.newBack = func() (vm.Backend, error) { return obs, nil }

	if code := te.setupBase([]string{"setup", "--preinstall=none"}); code != 0 {
		t.Fatalf("setup failed (%d): %s", code, te.out())
	}
	if len(obs.stopColdFlags) == 0 || !obs.stopColdFlags[0] {
		t.Fatalf("expected setup to stop base-building with ColdStop=true, got %v", obs.stopColdFlags)
	}
	const wantPrefix = "delete base-building\ncreate base-building template:debian-13\nstart base-building\nshell base-building bash -l\nstop base-building\ndelete base\nclone base-building base\ndelete base-building"
	if !strings.HasPrefix(te.fake.CallLog(), wantPrefix) {
		t.Fatalf("CallLog order broken:\n%s", te.fake.CallLog())
	}
}
