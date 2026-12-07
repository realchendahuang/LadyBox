package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/env"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/mounts"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/runscript"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

// doctorFreeGiB is overridable in tests to exercise low-disk warnings deterministically.
var doctorFreeGiB = host.FreeGiB

// doctor counts what it finds.
type doctor struct {
	e          *app
	warn, fail int
}

// line prints one finding: level ok, warn, fail or info, then hints.
func (d *doctor) line(level, msg string, hints ...string) {
	w := d.e.io.Stdout
	switch level {
	case "ok":
		fmt.Fprintf(w, "  ok    %s\n", msg)
	case "warn":
		fmt.Fprintf(w, "  warn  %s\n", msg)
		d.warn++
	case "fail":
		fmt.Fprintf(w, "  FAIL  %s\n", msg)
		d.fail++
	default:
		fmt.Fprintf(w, "  -     %s\n", msg)
	}
	for _, h := range hints {
		fmt.Fprintf(w, "        %s\n", h)
	}
}

func (d *doctor) section(name string) { fmt.Fprintf(d.e.io.Stdout, "\n%s\n", name) }

// `doctor`: checks the host, Lima, the base template and the current
// directory, and says what to do about each problem. Read-only: it never
// creates, starts or stops a VM, so it is safe to run first and to paste
// into an issue (names, no secret values). 1 when a check failed.
func (e *app) doctorCmd(ctx context.Context, args []string) int {
	if len(args) > 0 {
		fmt.Fprintf(e.io.Stderr, "Usage: %s doctor\n", Command)
		return 2
	}
	d := &doctor{e: e}
	w := e.io.Stdout
	fmt.Fprintf(w, "%s doctor\n", Command)
	d.section(Command)
	exe, _ := os.Executable()
	d.line("info", fmt.Sprintf("version %s, from %s", version.Version, exe))

	d.section("Host")
	d.line("info", runtime.GOOS+" "+runtime.GOARCH)
	cpus, mem := host.CPUs(), host.MemGiB()
	if cpus > 0 && mem > 0 {
		div, bad, invalid := host.Divisor()
		var discard bytes.Buffer
		d.line("info", fmt.Sprintf("%d CPUs, %d GiB RAM; a VM gets at most %d CPUs and %d GiB (a 1/%d share)",
			cpus, mem, host.Cap("cpus", cpus, &discard), host.Cap("memory", mem, &discard), div))
		if invalid {
			d.line("warn", fmt.Sprintf("AGENT_VM_HOST_SHARE='%s' is not a positive integer: 2 is used", bad))
		}
	} else {
		d.line("warn", "could not read the host's CPU or RAM: --cpus and --memory are not clamped")
	}
	dir := LimaHome(e.state)
	defaultDisk := 10
	if isLadyBoxMode() {
		defaultDisk = 24
	}
	switch free, ok := doctorFreeGiB(dir); {
	case !ok:
		d.line("warn", "could not read the free disk space")
	case free < defaultDisk:
		d.line("warn", fmt.Sprintf("%d GiB free for the VMs", free), fmt.Sprintf("A default VM disk is %d GiB (sparse).", defaultDisk))
	default:
		d.line("ok", fmt.Sprintf("%d GiB free for the VMs", free))
	}

	d.section("Virtualization")
	d.line("info", fmt.Sprintf("Native macOS Virtualization.framework (vzengine); VMs in %s", LimaHome(e.state)))
	protects := !writableGitOptOut(false)
	if cageWritableGit() {
		d.line("info", "LadyBox projects allow Git writes within the shared directories")
	} else if !protects {
		d.line("warn", "AGENT_VM_UNSAFE_WRITABLE_GIT=1: the VMs can write .git, and git on this machine runs what .git/config and hooks name",
			"Unset it to receive host git-risk checks.")
	}

	d.section("Base template")
	b, berr := e.readOnlyBackend()
	getVM := func(name string) (*vm.Instance, error) {
		if berr != nil {
			return nil, berr
		}
		inst, err := b.Get(ctx, name)
		if errors.Is(err, vm.ErrNotFound) {
			return nil, nil
		}
		return inst, err
	}
	base, err := getVM(vmname.Template)
	_, merr := os.Stat(e.state.Path(state.BaseVersion))
	switch {
	case err != nil:
		d.line("warn", "could not query VM backend")
	case base != nil && merr == nil:
		if built, perr := strconv.ParseInt(e.state.Read(state.BaseVersion), 10, 64); perr == nil {
			d.line("ok", fmt.Sprintf("%s is ready, built %s", vmname.Template, time.Unix(built, 0).Format("2006-01-02")))
			if time.Since(time.Unix(built, 0)) > 90*24*time.Hour {
				d.line("warn", "the base template is over 90 days old", "Its agents and packages are as old. '"+Command+" setup' rebuilds it.")
			}
		} else {
			d.line("ok", vmname.Template+" is ready")
		}
		if _, err := os.Stat(e.state.Path(state.BaseBuiltBy)); err != nil {
			d.line("warn", "the base template is missing its build version metadata", "'"+Command+" setup' rebuilds the base VM.")
		}
	case base != nil:
		d.line("fail", vmname.Template+" exists but its setup did not complete", "Run '"+Command+" setup' again.")
	default:
		d.line("fail", "no base template yet", "Run '"+Command+" setup'.")
	}

	d.section(fmt.Sprintf("Settings (%s)", e.state))
	if content, err := os.ReadFile(e.state.Path("env")); err == nil {
		keys := len(unique(env.Names(string(content))))
		fi, serr := os.Stat(e.state.Path("env"))
		switch {
		case serr == nil && fi.Mode().Perm()&0o077 == 0:
			d.line("ok", fmt.Sprintf("env: %d key(s), private to you (mode %o)", keys, fi.Mode().Perm()))
		case serr == nil:
			d.line("warn", fmt.Sprintf("env is readable by other users on this machine (mode %o)", fi.Mode().Perm()), fmt.Sprintf("chmod 600 '%s'", e.state.Path("env")))
		default:
			d.line("warn", "env permissions could not be checked", fmt.Sprintf("chmod 600 '%s'", e.state.Path("env")))
		}
	} else if isLadyBoxMode() {
		d.line("info", "env: none")
	} else {
		d.line("info", "env: none ("+Command+" env set KEY VALUE)")
	}
	for _, f := range []string{"volumes", "setup.sh", "runtime.sh"} {
		if _, err := os.Stat(e.state.Path(f)); err == nil {
			d.line("info", f+": present")
		}
	}
	switch pol, err := netguard.Load(string(e.state)); {
	case err != nil:
		d.line("fail", err.Error(), "No VM starts until it is fixed.")
	case pol.Open:
		d.line("warn", "network isolation off (AGENT_VM_UNSAFE_OPEN_NETWORK=1): the VMs reach this machine and its networks")
	case len(pol.Allow) > 0 || len(pol.Domains) > 0:
		d.line("info", netguard.FileName+": present")
	}

	wd, _ := vmname.AbsDir("")
	d.section(fmt.Sprintf("This directory (%s)", wd))
	d.directory(ctx, wd, protects, getVM)

	d.section("All VMs")
	if vms, err := e.lookVMs(ctx); err == nil {
		n, c, m := 0, 0, 0
		for _, v := range vms {
			if v.Status == vm.Running {
				n, c, m = n+1, c+v.CPUs, m+int(v.Memory>>30)
			}
		}
		switch {
		case n == 0:
			d.line("info", "none running")
		case mem > 0 && m > mem:
			d.line("warn", fmt.Sprintf("%d running, %d CPUs and %d GiB in total: more memory than the host has", n, c, m),
				"'"+Command+" list' lists them; '"+Command+" stop <name>' frees one.")
		default:
			d.line("info", fmt.Sprintf("%d running, %d CPUs and %d GiB in total", n, c, m))
		}
	}
	dead, unknown := e.scratchLeftovers()
	for _, left := range dead {
		if isLadyBoxMode() {
			d.line("warn", "leftover temporary VM "+left+" was left by an interrupted run", "Clean up or recreate the environment from LadyBox settings.")
		} else {
			d.line("warn", "scratch VM "+left+" was left by a run that did not finish", "The next --scratch run deletes it, or: "+Command+" rm "+left)
		}
	}
	for _, left := range unknown {
		if isLadyBoxMode() {
			d.line("warn", "leftover temporary VM "+left+" has a record without a process number", "Clean up or recreate the environment from LadyBox settings.")
		} else {
			d.line("warn", "scratch VM "+left+" has a record without a process number: not known whether a run still uses it", Command+" rm "+left+" deletes it.")
		}
	}

	fmt.Fprintln(w)
	if d.fail > 0 {
		fmt.Fprintf(w, "%d problem(s), %d warning(s).\n", d.fail, d.warn)
		return 1
	}
	fmt.Fprintf(w, "No problems found, %d warning(s).\n", d.warn)
	return 0
}

func unique(s []string) []string {
	var out []string
	for _, x := range s {
		if !slices.Contains(out, x) {
			out = append(out, x)
		}
	}
	return out
}

// directory checks the project dir: its path, its VM and what protects it,
// the hooks and config git runs from its shares, its runtime and env files.
func (d *doctor) directory(ctx context.Context, dir string, protects bool, getVM func(string) (*vm.Instance, error)) {
	e := d.e
	if why, bad := mounts.Unmountable(dir); bad {
		d.line("fail", "the path "+why, Command+" refuses to mount it. Rename the directory.")
	}
	if why, bad := mounts.UnsafeProject(dir, e.refs()); bad {
		d.line("fail", "this directory "+why, Command+" refuses to share it with a VM. Run it from a project directory.")
	}
	scan := &gitguard.Result{}
	if !cageWritableGit() {
		scan = e.scan(ctx, dir)
	}
	names := scan.Names()
	name := e.instanceName(dir)
	inst, err := getVM(name)
	switch {
	case err != nil:
		d.line("warn", "could not query VM backend")
	case inst == nil:
		d.line("info", name+" will be created on the first "+Command+" command here")
	case inst.ConfigErr != nil:
		hint := "'" + Command + " --reset <command>' re-clones it."
		if isLadyBoxMode() {
			hint = "Stop the environment in LadyBox or recreate the VM after backing up data."
		}
		d.line("fail", "cannot read the config of "+name, inst.ConfigErr.Error(), hint)
	default:
		if e.staleState(name) == "1" {
			hint := "'" + Command + " --reset <command>' re-clones it."
			if isLadyBoxMode() {
				hint = "Update or rebuild the environment from LadyBox settings."
			}
			d.line("warn", name+" was cloned from an older base template", hint)
		} else {
			d.line("ok", name+" exists")
		}
		confined := vm.Confined(inst)
		switch {
		case inst.Status == vm.Running && confined == nil:
			if isLadyBoxMode() {
				d.line("ok", "running; the project share is enforced on the host")
			} else {
				d.line("ok", "running; the project share is enforced on the host (--readonly works)")
			}
		case inst.Status == vm.Running:
			d.line("warn", "running with a share the host does not confine: "+confined.Error(),
				"The next start (after '"+Command+" stop') sets its shares back.")
		case inst.Orphaned:
			d.line("warn", "running without its host agent, cut off", "'"+Command+" stop' stops it, and so does the next "+Command+" command here that starts a VM.")
		case inst.Status == vm.Broken:
			d.line("warn", "Broken: cannot say whether it runs")
		default:
			d.line("info", "stopped")
		}
		if cageWritableGit() {
			d.line("info", "its shares allow Git writes in LadyBox projects")
		}
	}
	for _, h := range scan.Hooks {
		rel, inRepo, _ := strings.Cut(h, "\t")
		if rel == "" {
			continue
		}
		what := "git runs hooks from " + rel + " (core.hooksPath)"
		switch {
		case rel == ".":
			what = "git runs hooks from the project directory itself (core.hooksPath)"
		case inRepo == ".":
			what = "git runs hooks from " + rel + " (core.hooksPath)"
		}
		if !protects {
			d.line("warn", what+", which the VM can write")
		} else {
			d.line("warn", what+", which the VM can write", "Point core.hooksPath outside the shared folders to prevent host hook execution.")
		}
	}
	if risks := scan.Risks(names); len(risks) > 0 {
		d.line("warn", "git on this machine uses these, and the VM can write them:",
			append(risks, "Move them out of the shared folders, or have them name commands outside them.")...)
	}
	rt := runscript.ProjectPath(dir)
	if rel, ok := env.ProjectRel(dir, rt); ok {
		// Not by its path: the VM can make it a symlink.
		if b, err := env.ReadIn(dir, rel); err == nil {
			d.line("info", fmt.Sprintf("project runtime: %s (%s)", rt, runscript.Interpreter(string(b))))
		}
	} else if b, err := os.ReadFile(rt); err == nil {
		d.line("info", fmt.Sprintf("project runtime: %s (%s)", rt, runscript.Interpreter(string(b))))
	}
	pe := env.ProjectEnvFile(dir)
	if _, err := os.Stat(pe); err == nil {
		var warn bytes.Buffer
		saved := e.io.Stderr
		e.io.Stderr = &warn
		e.warnUnignored(ctx, pe)
		e.io.Stderr = saved
		if warn.Len() > 0 {
			var hints []string
			for _, l := range strings.Split(strings.TrimSuffix(warn.String(), "\n"), "\n") {
				hints = append(hints, strings.TrimLeft(l, " "))
			}
			d.line("warn", "project env: "+pe, hints...)
		} else {
			d.line("ok", "project env: "+pe)
		}
	}
}
