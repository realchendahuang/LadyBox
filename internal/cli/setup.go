package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	agentvm "github.com/sylvinus/agent-vm"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/env"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/ui"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

const setupUsage = "Usage: agent-vm setup [--disk GB] [--memory GB] [--cpus N] [--preinstall=LIST]"

const setupHelp = `Usage: agent-vm setup [options]

Create a base VM template with dev tools and agents pre-installed. Runs an
interactive wizard by default; the first prompt offers a "default install"
(everything except the opt-in Ruby, Rust, Go, Pi, Playwright MCP, code-server
and its extensions). Answer 'n' for per-component prompts. Pass
--preinstall=... to skip the wizard and pick a specific subset
non-interactively. When no terminal can be asked on (no controlling
terminal, or stderr redirected, as in CI), the wizard is skipped
automatically and the default set is installed.

Options:
  --disk GB           VM disk size (default: 10)
  --memory GB         VM memory (default: 3, 4 with code-server in the wizard)
  --cpus N            Number of CPUs (default: 1)
  --preinstall=LIST   Comma-separated list of tools to preinstall in the base
                      VM image (skips the wizard). Anything not listed is
                      skipped. Use:
                        'default' for the default set
                                  (everything except Ruby, Rust, Go, Pi,
                                  mcp-playwright, code-server, code-*),
                        'all' for everything,
                        'none' for nothing.
                      Available names:
                        python, node, ruby, rust, golang, docker, chromium,
                        gh, claude, opencode, codex, vibe, pi, mcp-chrome,
                        mcp-playwright, code-server, code-claude,
                        code-opencode, code-codex, code-vibe
                      'code-server' is VS Code in the browser, for
                      'agent-vm code', with GitHub Copilot turned off.
                      'code-claude', 'code-opencode', 'code-codex' and
                      'code-vibe' add that agent's extension, and code-server
                      with it. The Claude, Codex and Vibe extensions bring
                      their own copy of the agent: 'claude', 'codex' and
                      'vibe' are the command-line ones, for 'agent-vm claude'
                      and the others. OpenCode's does not: 'code-opencode'
                      also installs 'opencode'.
                      Selecting codex or pi also installs node (npm). So does
                      mcp-chrome when chromium and an agent are selected
                      (npx). mcp-playwright does not: list node yourself.
                      The mcp-* names wire an MCP server into each installed
                      agent's config. Both 'mcp-chrome' (Chrome DevTools) and
                      'mcp-playwright' drive the preinstalled Chromium, so
                      both need node and chromium and are skipped, with a
                      notice, without them. Pi has no MCP support, so they
                      are not wired into it. 'mcp-playwright' is opt-in and not
                      part of 'default': a second browser-driving server is
                      redundant for most users. Omit them to leave the agents'
                      MCP config untouched, for when MCP servers are
                      managed per project rather than baked into the image.
                      Examples:
                        --preinstall=default,rust       # default set plus Rust
                        --preinstall=python,docker,claude
                        --preinstall=node,chromium,opencode   # no chrome MCP
                        --preinstall=default,code-claude      # plus the editor
  --help              Show this help
`

// The software of the base, as agent-vm.setup.sh names it
// (AGENT_VM_INSTALL_<NAME>).
var software = []string{"python", "node", "ruby", "rust", "golang", "docker", "chromium", "gh", "claude", "opencode", "codex", "vibe", "pi",
	"code-server", "code-claude", "code-opencode", "code-codex", "code-vibe", "mcp-chrome", "mcp-playwright"}

// The default set. Opt-in: Ruby, Rust, Go, Pi (released several times a
// week), Playwright MCP (a second browser-driving server, whose tools cost
// context in every agent), and code-server with its extensions (an editor
// most use on the host).
var defaultSoftware = []string{"python", "node", "docker", "chromium", "gh", "claude", "opencode", "codex", "vibe", "mcp-chrome"}

type install map[string]bool

func (in install) set(names ...string) {
	for _, n := range names {
		in[n] = true
	}
}

// nodeNeededBy says why the choices need Node.js, if they do: Codex and Pi
// install with npm, Chrome DevTools MCP runs with npx.
func (in install) nodeNeededBy() string {
	switch {
	case in["codex"]:
		return "Codex CLI requires npm"
	case in["pi"]:
		return "Pi requires npm"
	case in["chromium"] && in["mcp-chrome"] && (in["claude"] || in["opencode"] || in["vibe"] || in["code-claude"] || in["code-codex"] || in["code-vibe"]):
		return "Chrome DevTools MCP uses npx"
	}
	return ""
}

// exports are the choices as the setup script reads them.
func (in install) exports() string {
	var b strings.Builder
	for _, n := range software {
		v := 0
		if in[n] {
			v = 1
		}
		fmt.Fprintf(&b, "export AGENT_VM_INSTALL_%s=%d\n", strings.ToUpper(strings.ReplaceAll(n, "-", "_")), v)
	}
	return b.String()
}

// setupCmd: `setup [options]`, the options given before it included. Of the
// VM options, it takes the resources.
func (e *app) setupCmd(ctx context.Context, args []string) int {
	disk, memory, cpus := 10, 3, 1
	memorySeen := false
	in := install{}
	in.set(defaultSoftware...)
	preinstall, preinstallSeen := "", false
	for len(args) > 0 {
		o := newVMOpts()
		n, err := o.take(args)
		if err != nil {
			fmt.Fprintf(e.io.Stderr, "Error: %v\n", err)
			return exitUsage
		}
		if n > 0 {
			switch {
			case o.Disk > 0:
				disk = o.Disk
			case o.Memory > 0:
				memory, memorySeen = o.Memory, true
			case o.CPUs > 0:
				cpus = o.CPUs
			default:
				name, _, _ := strings.Cut(args[0], "=")
				fmt.Fprintf(e.io.Stderr, "Unknown option: %s\n%s\n", name, strings.ReplaceAll(setupUsage, "agent-vm", Command))
				return exitUsage
			}
			args = args[n:]
			continue
		}
		switch a := args[0]; {
		case a == "--help" || a == "-h":
			help := strings.ReplaceAll(setupHelp, "agent-vm", Command)
			if isLadyBoxMode() {
				help = strings.ReplaceAll(help, "--disk GB           VM disk size (default: 10)", "--disk GB           VM disk size (default: 24)")
				help = strings.ReplaceAll(help, "for\n                      '"+Command+" code'", "for the built-in LadyBox editor")
			}
			fmt.Fprint(e.io.Stdout, help)
			return 0
		case a == "--preinstall":
			// Only a value that is not an option: a bare --preinstall is the
			// default set, without swallowing a following --disk.
			preinstallSeen = true
			if len(args) > 1 && args[1] != "" && !strings.HasPrefix(args[1], "-") {
				preinstall, args = args[1], args[2:]
			} else {
				args = args[1:]
			}
		case strings.HasPrefix(a, "--preinstall="):
			preinstall, preinstallSeen, args = strings.TrimPrefix(a, "--preinstall="), true, args[1:]
		default:
			fmt.Fprintf(e.io.Stderr, "Unknown option: %s\n%s\n", a, strings.ReplaceAll(setupUsage, "agent-vm", Command))
			return exitUsage
		}
	}
	if preinstallSeen {
		in = install{}
		if preinstall == "" {
			preinstall = "default"
		}
		for _, f := range strings.Split(preinstall, ",") {
			f = strings.TrimPrefix(strings.TrimSuffix(f, " "), " ")
			switch {
			case f == "":
			case f == "all":
				in.set(software...)
			case f == "default":
				in.set(defaultSoftware...)
			case f == "none":
			case f == "code-claude" || f == "code-codex" || f == "code-vibe":
				// An extension needs the editor.
				in.set(f, "code-server")
			case f == "code-opencode":
				// OpenCode's extension requires both the editor and the OpenCode CLI.
				in.set(f, "code-server", "opencode")
			case contains(software, f):
				in.set(f)
			default:
				fmt.Fprintf(e.io.Stderr, "Unknown preinstall name: %s (names are lowercase)\n", f)
				fmt.Fprintf(e.io.Stderr, "Valid: %s, default, all, none\n", strings.Join(software, ", "))
				return exitUsage
			}
		}
	}

	fmt.Fprintf(e.io.Stdout, "Starting %s setup...\n", Command)
	if !preinstallSeen && e.ui.CanAsk() {
		disk, memory, cpus = e.wizard(in, disk, memory, cpus, memorySeen)
	}
	if r := in.nodeNeededBy(); r != "" && !in["node"] {
		fmt.Fprintf(e.io.Stderr, "Enabling Node.js because %s.\n", r)
		in["node"] = true
	}
	return e.buildBase(ctx, in, disk, memory, cpus)
}

var (
	swapFreeGiB       = host.FreeGiB
	dirDiskUsageBytes = dirAllocatedBytes
)

const swapMinMarginBytes int64 = 512 << 20

func dirAllocatedBytes(dir string) (int64, error) {
	var total int64
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if os.IsNotExist(walkErr) {
				return nil
			}
			return walkErr
		}
		if d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if info.Mode().IsRegular() {
			total += fileAllocatedBytes(info)
		}
		return nil
	})
	if os.IsNotExist(err) {
		return 0, nil
	}
	return total, err
}

// baseCleanupScript runs idempotently at the end of base-building provisioning
// before stopping and cloning to base. It clears temporary build debris and APT
// .deb download caches while preserving APT package index lists (/var/lib/apt/lists)
// and dpkg metadata needed for offline dependency repair, then punches sparse
// blocks via fstrim. Keep brand-neutral (no "ladybox" string).
const baseCleanupScript = `
sudo apt-get clean 2>/dev/null || true
sudo rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/* /var/lib/apt/lists/partial/* 2>/dev/null || true
sudo find /tmp /var/tmp -mindepth 1 -maxdepth 1 ! -name '.X11-unix' ! -name '.ICE-unix' ! -name '.XIM-unix' ! -name '.font-unix' ! -name 'systemd-private-*' -exec rm -rf -- {} + 2>/dev/null || true
sync || true
sudo fstrim -av 2>/dev/null || true
`

// baseTemplateEphemeralFiles lists first-boot cloud-init and runtime log/state
// artifacts inside the cloned base/ instance directory that are never needed when
// cloning downstream VMs (vz.json, disk, vz-efi, kernel/, etc. are preserved).
var baseTemplateEphemeralFiles = []string{
	"cidata.iso",
	"ha.stdout.log",
	"ha.stderr.log",
	"serialv.log",
	"vz-state.vzmstate",
	"vz-state.meta.json",
	"boot-session.tmp",
	"cage-resources.json",
	"cage-gate.json",
	"cage-gate.sock",
	"ssh.config",
	"ha.pid",
	"ha.sock",
}

func pruneBaseTemplateDir(baseDir string, warn io.Writer) {
	// The clone copies the build's running record. The base never runs, and a
	// record whose PID is later reused would hold every configuration change.
	if err := os.Remove(filepath.Join(baseDir, "cage-running.json")); err != nil && !os.IsNotExist(err) {
		fmt.Fprintf(warn, "Warning: could not remove the copied running record from the base VM: %v\n", err)
	}
	for _, name := range baseTemplateEphemeralFiles {
		_ = os.Remove(filepath.Join(baseDir, name))
	}
}

func requiredSwapGiB(buildingBytes int64) int {
	if buildingBytes <= 0 {
		return 0
	}
	margin := buildingBytes / 10
	if margin < swapMinMarginBytes {
		margin = swapMinMarginBytes
	}
	need := buildingBytes + margin
	return int((need + (1 << 30) - 1) >> 30)
}

// swapBase puts the finished build in the base's place: the old base and its
// markers go, the build is cloned to the base's name and marked ready, last
// the build goes. Under the base's lock, so that no start clones the base
// meanwhile. Lima has no rename, so the disk is copied once more; the build
// is kept if the copy cannot be made, and said.
func (e *app) swapBase(ctx context.Context, b vm.Backend) bool {
	w := e.io.Stderr
	unlock, err := e.lockVM(ctx, vmname.Template)
	if err != nil {
		fmt.Fprintf(w, "Error: could not lock the base template: %v. The new base is VM '%s'; '%s setup' again builds another.\n", err, building, Command)
		return false
	}
	defer unlock()
	// Pre-check destination volume free space before deleting the existing base
	// template so ENOSPC during clone cannot leave the user with no base at all.
	buildingDir := filepath.Join(LimaHome(e.state), building)
	if usedBytes, err := dirDiskUsageBytes(buildingDir); err == nil && usedBytes > 0 {
		needGiB := requiredSwapGiB(usedBytes)
		if freeGiB, ok := swapFreeGiB(LimaHome(e.state)); ok && freeGiB < needGiB {
			fmt.Fprintf(w, "Error: insufficient free disk space to replace the base VM (~%d GiB free, need at least %d GiB to copy '%s'). The existing base VM was kept intact; free disk space and run '%s setup' again.\n", freeGiB, needGiB, building, Command)
			return false
		}
	}
	if d := filepath.Join(LimaHome(e.state), vmname.Template); isDirNoYAML(d) {
		fmt.Fprintf(w, "Detected partial VM state at %s (no vz.json or lima.yaml): cleaning up.\n", d)
		if err := os.RemoveAll(d); err != nil {
			fmt.Fprintf(w, "Error: could not remove %s: %v\n", d, err)
			return false
		}
	}
	// Forgets the old base's markers with it: from here on, nothing says a
	// base is ready.
	if !e.deleteVM(ctx, vmname.Template) {
		fmt.Fprintf(w, "Error: could not replace the base VM. The new one is VM '%s'; '%s setup' again builds another.\n", building, Command)
		return false
	}
	if err := b.Clone(ctx, building, vmname.Template); err != nil {
		fmt.Fprintf(w, "Error: could not copy the new base VM to '%s': %v\nThere is no base now. The new one is VM '%s'; '%s setup' again builds another.\n", vmname.Template, err, building, Command)
		return false
	}
	pruneBaseTemplateDir(filepath.Join(LimaHome(e.state), vmname.Template), w)
	// The version last: it says the base can be cloned.
	if err := e.state.Write(state.BaseBuiltBy, []byte(version.Version+"\n")); err != nil {
		fmt.Fprintf(w, "Error: could not record the version that built the base: %v\nThe base VM is not marked ready: '%s setup' again.\n", err, Command)
		return false
	}
	if err := e.state.Write(state.BaseVersion, []byte(strconv.FormatInt(time.Now().Unix(), 10)+"\n")); err != nil {
		fmt.Fprintf(w, "Error: could not record when the base was built: %v\nThe base VM is not marked ready: '%s setup' again.\n", err, Command)
		return false
	}
	e.clearBuildingReady()
	if !e.deleteVM(ctx, building) {
		if isLadyBoxMode() {
			fmt.Fprintf(w, "Warning: the base is ready, but temporary VM '%s' could not be removed automatically.\n", building)
		} else {
			fmt.Fprintf(w, "Warning: the base is ready, but VM '%s' stays: '%s rm %s' frees its disk.\n", building, Command, building)
		}
	}
	return true
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

// wizard asks for the software and the resources, on the terminal.
func (e *app) wizard(in install, disk, memory, cpus int, memorySeen bool) (int, int, int) {
	w := e.io.Stderr
	u := e.ui
	yn := func(q string, def bool) bool { return u.AskYN(q, def) }
	fmt.Fprintf(w, "\n%s setup wizard\n─────────────────────\n\n"+
		"These settings apply to the base VM image. Every per-project VM is\n"+
		"cloned from it, so anything preinstalled here is available in all\n"+
		"future agent VMs. You can still install extra tools inside any\n"+
		"individual VM later (e.g. via `%s shell`).\n\n"+
		"Software\n────────\n"+
		"  Agents:   Claude Code, OpenCode, Codex CLI, Mistral Vibe\n"+
		"  Tools:    Python, Node.js, Docker, Chromium, gh,\n"+
		"            Chrome DevTools MCP\n"+
		"  Skip:     Pi, Ruby, Rust, Go, Playwright MCP, code-server\n\n", Command, Command)
	if !yn("Use this default", true) {
		fmt.Fprint(w, "\nAI coding agents\n────────────────\n")
		in["claude"] = yn("Claude Code", true)
		in["opencode"] = yn("OpenCode", true)
		in["codex"] = yn("Codex CLI", true)
		in["vibe"] = yn("Mistral Vibe", true)
		in["pi"] = yn("Pi", false)
		fmt.Fprint(w, "\nEditor\n──────\n")
		codePrompt := fmt.Sprintf("code-server (VS Code in the browser, for '%s code')", Command)
		if isLadyBoxMode() {
			codePrompt = "code-server (VS Code in the browser, built into LadyBox)"
		}
		in["code-server"] = yn(codePrompt, false)
		e.askCodeExtensions(in)
		fmt.Fprint(w, "\nSystem tools\n────────────\n")
		in["docker"] = yn("Docker", true)
		in["chromium"] = yn("Chromium (headless browser)", true)
		in["gh"] = yn("GitHub CLI (gh)", true)
		in["mcp-chrome"], in["mcp-playwright"] = false, false
		if in["chromium"] {
			in["mcp-chrome"] = yn("Chrome DevTools MCP (wired into each agent's config)", true)
			in["mcp-playwright"] = yn("Playwright MCP (also drives that Chromium)", false)
		}
		reason := in.nodeNeededBy()
		fmt.Fprint(w, "\nLanguages\n─────────\n")
		in["python"] = yn("Python 3", true)
		if reason != "" {
			in["node"] = true
			fmt.Fprintf(w, "Node.js 24: yes (%s)\n", reason)
		} else {
			in["node"] = yn("Node.js 24", true)
		}
		in["ruby"] = yn("Ruby", false)
		in["rust"] = yn("Rust", false)
		in["golang"] = yn("Go", false)
	}
	// The editor needs more memory than the agents alone. --memory wins.
	if in["code-server"] && !memorySeen {
		memory = 4
	}
	fmt.Fprintf(w, "\nDefault resources\n─────────────────\n(per-VM override with --disk / --memory / --cpus on any %s command)\n\n", Command)
	fmt.Fprintf(w, "  Disk     %d GB\n  Memory   %d GB\n  CPUs     %d\n\n", disk, memory, cpus)
	if !yn("Use these defaults", true) {
		disk = u.AskInt("Disk size in GB", disk, 0)
		memory = u.AskInt("Memory in GB", memory, 0)
		cpus = u.AskInt("Number of CPUs", cpus, 0)
	}
	fmt.Fprintln(w)
	return disk, memory, cpus
}

// askCodeExtensions asks, after code-server, how the agents picked that
// have an extension are installed. Only when there is one.
func (e *app) askCodeExtensions(in install) {
	if !in["code-server"] {
		return
	}
	var names []string
	for _, a := range []struct{ key, name string }{
		{"claude", "Claude Code"},
		{"opencode", "OpenCode"},
		{"codex", "Codex"},
		{"vibe", "Mistral Vibe"},
	} {
		if in[a.key] {
			names = append(names, a.name)
		}
	}
	if len(names) == 0 {
		return
	}
	fmt.Fprintf(e.io.Stderr, "  %s in the editor:\n", strings.Join(names, ", "))
	if in["opencode"] {
		fmt.Fprintln(e.io.Stderr, "  (OpenCode's extension needs its command line: it stays installed.)")
	}
	choice := e.ui.AskChoice("Pick one", 1, fmt.Sprintf("Extension and command line (%s claude...)", Command), "Extension only", "Command line only")
	if choice == 3 {
		return
	}
	in["code-claude"], in["code-opencode"], in["code-codex"], in["code-vibe"] = in["claude"], in["opencode"], in["codex"], in["vibe"]
	if choice == 2 {
		in["claude"], in["codex"], in["vibe"] = false, false, false
	}
}

// building is the VM the new base is built as. The base that is there keeps
// serving the starts, with its markers, until the new one is complete.
const (
	building            = vmname.Template + "-building"
	buildingTemplate    = "template:debian-13"
	buildingReadyMarker = ".agent-vm-base-building-ready"
)

type buildingSpec struct {
	Template  string `json:"template"`
	CPUs      int    `json:"cpus"`
	MemoryGiB int    `json:"memory_gib"`
	DiskGiB   int    `json:"disk_gib"`
}

func (e *app) writeBuildingReady(cpus, memory, disk int) {
	data, err := json.Marshal(buildingSpec{
		Template:  buildingTemplate,
		CPUs:      cpus,
		MemoryGiB: memory,
		DiskGiB:   disk,
	})
	if err != nil {
		return
	}
	_ = e.state.Write(buildingReadyMarker, append(data, '\n'))
}

func (e *app) clearBuildingReady() {
	_ = os.Remove(e.state.Path(buildingReadyMarker))
}

func (e *app) canResumeBuilding(previous *vm.Instance, cpus, memory, disk int) bool {
	if previous == nil || previous.Status == vm.Broken || previous.ConfigErr != nil || previous.Orphaned {
		return false
	}
	raw, err := os.ReadFile(e.state.Path(buildingReadyMarker))
	if err != nil {
		return false
	}
	var spec buildingSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return false
	}
	if spec.Template != buildingTemplate || spec.CPUs != cpus || spec.MemoryGiB != memory || spec.DiskGiB != disk {
		return false
	}
	return previous.CPUs == cpus && previous.Memory == int64(memory)<<30 && previous.Disk == int64(disk)<<30
}

// stopVMCold performs a clean cold ACPI shutdown of name (never triggering
// FastSuspend memory freezing that would leave a dirty ext4 journal on a template
// disk), while preserving the exact Backend Stop + Get call sequence expected by tests.
func (e *app) stopVMCold(ctx context.Context, name string) bool {
	b, err := e.backend()
	if err != nil {
		return false
	}
	_ = b.Stop(vzengine.WithColdStop(ctx), name)
	inst, err := b.Get(ctx, name)
	return err == nil && inst.Status == vm.Stopped
}

// buildBase makes the base template: built as `building` (created, booted,
// provisioned by the setup script and the user's, stopped), then swapped in
// for the base and marked as ready. A setup that fails before the swap
// leaves the base it found.
func (e *app) buildBase(ctx context.Context, in install, disk, memory, cpus int) int {
	b, err := e.backend()
	if err != nil {
		fmt.Fprintf(e.io.Stderr, "Error: %v\n", err)
		return 1
	}
	// One setup at a time: two would build in the same VM.
	unlockSetup, err := e.lockVM(ctx, vmname.Template+"-setup")
	if err != nil {
		fmt.Fprintf(e.io.Stderr, "Error: could not lock the base template's setup: %v\n", err)
		return 1
	}
	defer unlockSetup()
	if err := policiesErr(e.state); err != nil {
		fmt.Fprintf(e.io.Stderr, "Error: %v\n", err)
		return 1
	}
	warnDomains(e.state, e.io.Stderr)

	cpus = host.Cap("cpus", cpus, e.io.Stderr)
	memory = host.Cap("memory", memory, e.io.Stderr)
	host.WarnDiskSpace(LimaHome(e.state), disk, e.io.Stderr)

	// A build an earlier setup left, finished or not, is not this one's unless
	// it completed Create+Start cleanly with matching resource specs.
	if d := filepath.Join(LimaHome(e.state), building); isDirNoYAML(d) {
		fmt.Fprintf(e.io.Stderr, "Detected partial VM state at %s (no vz.json or lima.yaml): cleaning up.\n", d)
		e.clearBuildingReady()
		if err := os.RemoveAll(d); err != nil {
			fmt.Fprintf(e.io.Stderr, "Error: could not remove %s: %v\n", d, err)
			return 1
		}
	}
	resume := false
	if isLadyBoxMode() {
		if previous, err := b.Get(ctx, building); err == nil && e.canResumeBuilding(previous, cpus, memory, disk) {
			if previous.Status == vm.Running {
				resume = e.stopVMCold(ctx, building)
			} else {
				resume = previous.Status == vm.Stopped
			}
		}
	}
	if !resume {
		e.clearBuildingReady()
		if !e.deleteVM(ctx, building) {
			return 1
		}
	}

	if err := os.MkdirAll(string(e.state), 0o755); err != nil {
		fmt.Fprintf(e.io.Stderr, "Error: %v\n", err)
		return 1
	}
	logPath := e.state.Path("setup.log")
	var log io.WriteCloser
	if configPath := os.Getenv(cage.ConfigEnv); configPath != "" {
		logPath = filepath.Join(filepath.Dir(configPath), "logs")
		log = diagnostics.New(filepath.Dir(configPath)).Stream("setup", "info")
	} else {
		log, err = os.Create(logPath)
	}
	if err != nil {
		fmt.Fprintf(e.io.Stderr, "Error: %v\n", err)
		return 1
	}
	defer log.Close()
	// Every step from here shows its output in a 10-line window, all of it
	// kept in one log for when something fails.
	windowed := func(fn func(w io.Writer) error) bool {
		win := e.ui.NewWindow(e.io.Stdout, log)
		err := fn(win)
		win.Close()
		if err != nil {
			fmt.Fprintf(log, "%v\n", err)
			fmt.Fprintf(e.io.Stderr, "Error: %s\n", diagnostics.Redact(err.Error()))
			if f, ok := e.io.Stdout.(*os.File); ok && ui.IsTerminal(f) && os.Getenv(cage.ConfigEnv) == "" {
				fmt.Fprint(e.io.Stderr, ui.Tail(logPath, 20))
			}
			return false
		}
		return true
	}
	stopBase := func() {
		stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		_ = b.Stop(vzengine.WithColdStop(stopCtx), building)
	}

	fmt.Fprintln(e.io.Stdout, "Creating base VM...")
	none := []vm.Mount{}
	if !resume && !windowed(func(w io.Writer) error {
		return b.Create(ctx, building, buildingTemplate, vm.Settings{CPUs: cpus, MemoryGiB: memory, DiskGiB: disk, Mounts: &none}, w)
	}) {
		e.clearBuildingReady()
		fmt.Fprintf(e.io.Stderr, "Error: Failed to create base VM. Full log: %s\n", logPath)
		return 1
	}
	(&start{app: e, ctx: ctx, name: building}).printResources()

	fmt.Fprintln(e.io.Stdout, "Starting the selected base system...")
	if !windowed(func(w io.Writer) error { return e.startVM(ctx, b, building, w) }) {
		e.clearBuildingReady()
		if ctx.Err() != nil {
			stopBase()
		}
		ha := filepath.Join(LimaHome(e.state), building, "ha.stderr.log")
		fmt.Fprintf(e.io.Stderr, "Error: Failed to start base VM. Full log: %s\nVM log: %s\n", logPath, ha)
		return 1
	}
	e.writeBuildingReady(cpus, memory, disk)

	// The choices as export lines, then the script, on stdin. Without them it
	// installs the default set.
	fmt.Fprintln(e.io.Stdout, "Installing packages inside VM...")
	if !windowed(func(w io.Writer) error {
		code, err := b.Shell(ctx, building, vm.ShellOpts{Args: []string{"bash", "-l"},
			Stdin: strings.NewReader(cageInstallEnv() + in.exports() + agentvm.SetupScript + baseCleanupScript), Stdout: w, Stderr: w})
		if err == nil && code != 0 {
			err = fmt.Errorf("exit status %d", code)
		}
		return err
	}) {
		fmt.Fprintf(e.io.Stderr, "Error: Setup script failed. Full log: %s\n", logPath)
		stopBase()
		return 1
	}

	if user, ok := readRegular(e.state.Path("setup.sh")); ok {
		fmt.Fprintf(e.io.Stdout, "Running custom setup from %s...\n", e.state.Path("setup.sh"))
		shell := "zsh"
		customStdin := env.StripCR(user)
		if os.Getenv(cage.ConfigEnv) != "" {
			// Cage owns this script and its Bash functions. A guest's default
			// login shell must not change their syntax or reserved variables.
			shell = "bash"
			customStdin += "\n" + baseCleanupScript
		}
		code, err := b.Shell(ctx, building, vm.ShellOpts{Args: []string{shell, "-l"},
			Stdin: strings.NewReader(customStdin), Stdout: e.io.Stdout, Stderr: e.io.Stderr})
		if err != nil || code != 0 {
			fmt.Fprintln(e.io.Stderr, "Error: Custom setup script failed.")
			stopBase()
			return 1
		}
	}

	// Synchronously extract/refresh building/kernel/ before cold-stopping so the
	// cloned base template is guaranteed to have a verified direct-boot kernel
	// matching any kernel/initramfs updates applied during setup.
	kernelCtx, cancelKernel := context.WithTimeout(ctx, 25*time.Second)
	_ = vzengine.SyncKernelCache(kernelCtx, filepath.Join(LimaHome(e.state), building))
	cancelKernel()

	// Ready only once cold-stopped (cleanly unmounting ext4 root disk without FastSuspend).
	if !e.stopVMCold(ctx, building) {
		fmt.Fprintf(e.io.Stderr, "Error: the new base VM is set up but did not stop: '%s stop %s', then '%s setup' again. The base from before is untouched.\n", Command, building, Command)
		return 1
	}
	if !e.swapBase(ctx, b) {
		return 1
	}

	if isLadyBoxMode() {
		fmt.Fprintf(e.io.Stdout, "\nBase VM ready. Next steps:\n  %s desktop\n  %s up\n  %s shell\n", Command, Command, Command)
		if in["claude"] {
			fmt.Fprintf(e.io.Stdout, "  %s claude\n", Command)
		}
	} else {
		fmt.Fprintf(e.io.Stdout, "\nBase VM ready. Try one of these in any project directory:\n  %s shell\n", Command)
		for _, a := range []string{"claude", "opencode", "codex", "vibe", "pi"} {
			if in[a] {
				fmt.Fprintf(e.io.Stdout, "  %s %s\n", Command, a)
			}
		}
		if in["code-server"] {
			fmt.Fprintf(e.io.Stdout, "  %s code\n", Command)
		}
	}
	// Only worth saying to someone with a VM to re-clone.
	if vms, err := e.agentVMs(ctx); err == nil && len(vms) > 1 {
		if isLadyBoxMode() {
			fmt.Fprint(e.io.Stdout, "\nNote: Existing VMs keep their current disk until recreated from the new base.\n")
		} else {
			fmt.Fprint(e.io.Stdout, "\nNote: Existing VMs were not updated. Use --reset to re-clone them from the new base.\n")
		}
	}
	return 0
}

func cageInstallEnv() string {
	if os.Getenv("LADYBOX_CONFIG") != "" {
		progress := ""
		if os.Getenv("CAGE_SETUP_PROGRESS") == "1" {
			progress = "export CAGE_SETUP_PROGRESS=1\n"
		}
		return "set -e\nexport CLAUDE_CAGE=1\n" + progress + cage.DebianPrepareScript + "\n" + cage.ToolInstallPrelude()
	}
	return ""
}
