package cli

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/env"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/mounts"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/runscript"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

var errStop = errors.New("stop")

// get is the VM name, nil when there is none.
func (s *start) get(name string) (*vm.Instance, error) {
	b, err := s.backend()
	if err != nil {
		return nil, err
	}
	inst, err := b.Get(s.ctx, name)
	if errors.Is(err, vm.ErrNotFound) {
		return nil, nil
	}
	return inst, err
}

func (s *start) running() bool {
	inst, err := s.get(s.name)
	return err == nil && inst != nil && inst.Status == vm.Running
}

// ensureRunning makes the project's VM exist and run, with its shares as
// asked: cloned from the base, changed while stopped, the security checks
// done first. Under the VM's lock: another run in the same folder waits for
// this one to be done with the VM, and cleans up nothing of it meanwhile.
func (s *start) ensureRunning() error {
	// A scratch VM has a name of its own, which no other run uses.
	if !s.opts.Scratch {
		unlock, err := s.lockVM(s.ctx, s.name)
		if err != nil {
			s.warnf("Error: could not lock VM '%s': %v", s.name, err)
			return errStop
		}
		defer unlock()
	}
	return s.ensureRunningLocked()
}

func (s *start) ensureRunningLocked() error {
	o := &s.opts
	if o.Scratch && (o.Reset || o.ReadOnly) {
		s.warnf("Error: --scratch makes a new VM that shares nothing: --reset and --readonly do not go with it.")
		return errStop
	}
	wantWritable := !o.ReadOnly
	o.CPUs = host.Cap("cpus", o.CPUs, s.io.Stderr)
	o.Memory = host.Cap("memory", o.Memory, s.io.Stderr)
	host.WarnDiskSpace(LimaHome(s.state), o.Disk, s.io.Stderr)
	b, err := s.backend()
	if err != nil {
		s.warnf("Error: %v", err)
		return errStop
	}
	if !s.limaOverridesOK() {
		return errStop
	}
	warnDomains(s.state, s.io.Stderr)
	// Two VMs set to one port: the second would fail to start.
	if o.SSHPort > 0 {
		if all, err := b.List(s.ctx); err == nil {
			for _, v := range all {
				if v.Name != s.name && v.SSHPortConfig == o.SSHPort {
					s.warnf("Error: SSH port %d is already set for VM '%s'.", o.SSHPort, v.Name)
					return errStop
				}
			}
		}
	}
	// `cd ~ && agent-vm shell` would hand the VM your dotfiles and SSH
	// keys, read-write; a share holding agent-vm's own files lets the VM
	// change what the host runs next. agent-vm's own clone may be shared
	// once the security prompts are off: working on agent-vm in its VM.
	if !o.Scratch {
		refs := s.refs()
		if _, off := s.promptsDisabledBy(); off {
			var others []mounts.Ref
			for _, r := range refs {
				if r.What != mounts.SelfRef {
					others = append(others, r)
				}
			}
			if _, bad := mounts.UnsafeProject(s.dir, others); !bad {
				if why, self := mounts.UnsafeLocation(s.dir, refs); self {
					s.warnf("Warning: sharing %s with the VM: it %s. The VM can change the %s this machine runs next.", s.dir, why, Command)
					s.confirmUnsafe()
				}
				refs = others
			}
		}
		if why, bad := mounts.UnsafeProject(s.dir, refs); bad {
			s.warnf("Error: refusing to share %s with a VM: it %s.\nRun %s from a project directory.", s.dir, why, Command)
			return errStop
		}
		if why, bad := mounts.Unmountable(s.dir); bad {
			s.warnf("Error: project path %s:\n  %s\nRename the directory, then retry.", why, s.dir)
			return errStop
		}
	}
	// A run interrupted while Lima made it leaves a folder without lima.yaml.
	// Under the VM's lock: no other run is making it now.
	if d := filepath.Join(LimaHome(s.state), s.name); isDirNoYAML(d) {
		s.warnf("Detected partial VM state at %s (no lima.yaml): cleaning up.", d)
		if err := os.RemoveAll(d); err != nil {
			s.warnf("Error: could not remove %s:\n%v", d, err)
			return errStop
		}
	}
	inst, err := s.get(s.name)
	if err != nil {
		s.warnf("Error: could not query Lima: %v", err)
		return errStop
	}
	// Existing VMs have their own disks and do not need the template to run.
	// Check it before a reset can stop or delete the retained environment.
	if inst == nil || o.Reset {
		base, err := s.get(vmname.Template)
		if err != nil {
			s.warnf("Error: could not query Lima: %v", err)
			return errStop
		}
		if s.configErr(base) {
			return errStop
		}
		if _, merr := os.Stat(s.state.Path(state.BaseVersion)); base == nil || merr != nil {
			if base != nil {
				s.warnf("Error: Base VM setup did not complete. Run '%s setup' again.", Command)
			} else {
				s.warnf("Error: Base VM not found. Run '%s setup' first.", Command)
			}
			return errStop
		}
	}

	s.vmUp = !o.Reset && s.running()
	if !s.checks() {
		return errStop
	}
	if !o.Reset && s.configErr(inst) {
		return errStop
	}
	// Lima's hostagent died under it: the VM is cut off, and blocks its next
	// start.
	if inst != nil && inst.Orphaned {
		s.warnf("Warning: VM '%s' was left running without Lima's host agent, cut off: stopping it.", s.name)
		if !s.stopVM(s.ctx, s.name) {
			s.warnf("Error: could not stop VM '%s'. See '%s list'.", s.name, Command)
			return errStop
		}
		if inst, err = s.get(s.name); err != nil {
			s.warnf("Error: could not query Lima: %v", err)
			return errStop
		}
	}
	if o.Reset && inst != nil {
		fmt.Fprintf(s.io.Stdout, "Resetting VM '%s'...\n", s.name)
		if !s.deleteVM(s.ctx, s.name) {
			return errStop
		}
		inst = nil
	}

	// 0.1.0 recorded no version for its bases, and their VMs have no sshfs,
	// which the shares need; 0.2 migrated them in place.
	if inst != nil && !o.Scratch && !exists(s.state.Marker(state.BuiltByOf, s.name)) && !exists(s.state.Marker(state.SSHFSOf, s.name)) {
		if isLadyBoxMode() {
			s.warnf("Error: VM '%s' comes from an older base without the sshfs its shares need. Run '%s setup' to rebuild the base VM.", s.name, Command)
		} else {
			s.warnf("Error: VM '%s' comes from a base built by agent-vm 0.1.0, without the sshfs its shares need. Run '%s setup', then '%s --reset <command>' here.", s.name, Command, Command)
		}
		return errStop
	}

	isNew := inst == nil
	applyResize := false
	if isNew {
		fmt.Fprintf(s.io.Stdout, "Creating VM '%s'...\n", s.name)
		marks, err := s.cloneBase()
		if err != nil {
			s.warnf("Error: could not clone the base template into '%s':\n%v", s.name, err)
			if errors.Is(err, vm.ErrNameTooLong) {
				s.warnf("  The VM's name comes from the project folder's: give the folder a shorter name.")
			}
			return errStop
		}
		s.created = true
		for _, k := range []string{state.BuiltByOf, state.SSHFSOf} {
			os.Remove(s.state.Marker(k, s.name))
		}
		if marks.builtBy != nil {
			if err := s.state.Write(state.BuiltByOf+s.name, marks.builtBy); err != nil {
				s.warnf("Error: could not record which %s built the base of VM '%s': %v", Command, s.name, err)
				s.dropNew()
				return errStop
			}
		} else if s.protect {
			// 0.1.0's bases have no sshfs for the protected shares.
			s.warnf("Error: the base VM was built by agent-vm 0.1.0, without what the shares that keep .git read-only need. Run '%s setup' to build a new one.", Command)
			s.dropNew()
			return errStop
		}
		// Configured before its first start. A clone that could not be holds
		// nothing yet: it goes, and the next run starts over.
		if s.applyShares(wantWritable) != nil || s.applyResources() != nil {
			s.dropNew()
			return errStop
		}
		fmt.Fprint(s.io.Stdout, s.notes)
		if marks.version != nil {
			if err := s.state.Write(state.VersionOf+s.name, marks.version); err != nil {
				s.warnf("Warning: could not record the base VM '%s' was cloned from: %v. Every start will say that the base has been updated.", s.name, err)
			}
		}
	} else if ((o.Disk > 0 || o.Memory > 0 || o.CPUs > 0) && s.resourcesDiffer(inst)) || (o.SSHPort >= 0 && o.SSHPort != inst.SSHPortConfig) || (s.wantsUserDataDisk() && inst.Status != vm.Running && !slices.Contains(inst.AdditionalDisks, s.desiredUserDataDisk(inst))) {
		// Only when the request differs: a caller passing its defaults every
		// time would otherwise be asked every time. Declined, the VM keeps
		// its settings and everything below still applies.
		applyResize = true
		if s.running() {
			fmt.Fprintf(s.io.Stdout, "VM '%s' is currently running. It must be stopped to apply new settings.\n", s.name)
			if s.ui.CanAsk() && s.ui.AskYN("Stop the VM and apply changes?", false) {
				fmt.Fprintln(s.io.Stdout, "Stopping VM...")
				if err := s.stopToChange(); err != nil {
					return err
				}
			} else {
				fmt.Fprintln(s.io.Stdout, "Not applied: the VM keeps its current settings.")
				applyResize = false
			}
		}
	}
	if applyResize {
		fmt.Fprintln(s.io.Stdout, "Updating VM settings...")
		if err := s.applyResources(); err != nil {
			return err
		}
	}
	if s.staleState(s.name) == "1" {
		if isLadyBoxMode() {
			s.warnf("Warning: Base VM has been updated since this VM was cloned.")
		} else {
			s.warnf("Warning: Base VM has been updated since this VM was cloned. Use --reset to re-clone from the new base.")
		}
	}

	// The shares Lima has, against those asked: a stopped VM is changed
	// before it boots, so nothing starting with it gets a writable window; a
	// running one keeps its shares until stopped, or is offered a restart.
	wasRunning := s.running()
	if inst, err = s.get(s.name); err != nil || inst == nil {
		s.warnf("Error: could not query Lima: %v", err)
		return errStop
	}
	want, _, wantType := s.desiredMounts(wantWritable)
	if cageWritableGit() && wasRunning && !s.opts.Scratch {
		wantPrimaryMP := s.cagePrimaryMountPoint()
		currentRoot := false
		for _, mount := range inst.Mounts {
			mpOK := mount.MountPoint == wantPrimaryMP || mount.MountPoint == paths.Guest(s.dir)
			currentRoot = currentRoot || (paths.Equal(paths.Host(mount.Location), paths.Host(s.dir)) && mpOK)
		}
		if !currentRoot {
			s.warnf("下载目录与运行中的文件共享不一致。请先保存工作，运行 cage stop 后重新启动；项目文件、会话和登录状态会保留。")
			return errStop
		}
	}
	wasProtected := len(inst.Mounts) > 0 && unprotected(inst, nil) == ""
	gitStale := !o.Scratch && wasProtected != s.protect
	namesStale := s.protect && wasProtected && unprotected(inst, s.names) != ""
	stale := sharesDiffer(inst, want, wantType)
	if !o.ReadOnly && wasRunning && s.protect && (gitStale || namesStale) {
		if gitStale {
			s.warnf("Warning: VM '%s' is running with .git writable, so the agent can still write .git.", s.name)
		} else {
			s.warnf("Warning: VM '%s' runs with an older list of read-only names (it needs %s), so the agent can still write the new ones.", s.name, strings.Join(s.names, ", "))
		}
		if _, off := s.promptsDisabledBy(); !off && s.ui.CanAsk() && s.ui.AskYN("Restart it now to apply them? Sessions using it are cut.", true) {
			if err := s.stopToChange(); err != nil {
				return err
			}
			wasRunning = false
		} else if !s.confirmUnsafe() {
			s.warnf("Aborted. '%s stop', then run again.", Command)
			return errStop
		}
	}
	switch {
	case gitStale && wasRunning && !s.protect:
		s.warnf("Note: VM '%s' keeps .git read-only until it stops.", s.name)
	case !wasRunning && stale:
		switch {
		case gitStale && s.protect:
			fmt.Fprintf(s.io.Stdout, "Making every .git read-only for VM '%s'...\n", s.name)
		case gitStale:
			if cageWritableGit() {
				fmt.Fprintf(s.io.Stdout, "Enabling Git writes in LadyBox projects for VM '%s'...\n", s.name)
			} else {
				s.warnf("Making .git writable for VM '%s' (%s)...", s.name, map[bool]string{true: "--unsafe-writable-git", false: "AGENT_VM_UNSAFE_WRITABLE_GIT=1"}[o.UnsafeWritableGit])
			}
		case namesStale:
			fmt.Fprintf(s.io.Stdout, "Making %s read-only for VM '%s'...\n", strings.Join(s.names, ", "), s.name)
		}
		if gitStale || namesStale {
			fmt.Fprint(s.io.Stdout, s.notes)
		}
		if !isNew {
			switch {
			case !wantWritable && !allReadOnly(inst):
				fmt.Fprintf(s.io.Stdout, "Making every share of VM '%s' read-only...\n", s.name)
			case wantWritable && allReadOnly(inst):
				fmt.Fprintf(s.io.Stdout, "VM '%s' was left read-only by --readonly; making it writable again...\n", s.name)
			}
		}
		if err := s.applyShares(wantWritable); err != nil {
			return err
		}
	}

	if wasRunning {
		s.notePolicyChange()
	} else if err := s.boot(); err != nil {
		return err
	}
	return s.afterBoot(isNew, wasRunning, wantWritable)
}

// boot starts the stopped VM, its config checked first.
func (s *start) boot() error {
	if err := s.beforeBoot(); err != nil {
		return err
	}
	// Existing environments also require KVM. Otherwise Lima silently falls
	// back to software emulation after a host loses virtualization support.
	if !skipPrereqs && !host.LinuxPrereqs(s.io.Stderr) {
		return errStop
	}
	// Windows: QEMU's folder on PATH (winget does not put it there), for the
	// hostagent this starts.
	if !host.WindowsPrereqs(s.io.Stdout, s.io.Stderr) {
		return errStop
	}
	fmt.Fprintf(s.io.Stdout, "Starting VM '%s'...\n", s.name)
	b, _ := s.backend()
	var log bytes.Buffer
	if err := s.startVM(s.ctx, b, s.name, &log); err != nil {
		ha := paths.Host(filepath.Join(LimaHome(s.state), s.name, "ha.stderr.log"))
		s.warnf("Error: Failed to start VM '%s'.\n--- Lima's output ---\n%s%v\nFull log: %s", s.name, log.String(), err, ha)
		host.WindowsStartHint(s.io.Stderr, ha)
		return errStop
	}
	s.recordPolicy()
	return nil
}

// afterBoot brings the running VM's shares in line with the mode asked, by
// a write probe on the project (which pushes the env too), then installs
// the terminal's terminfo, runs the runtime scripts and binds single files.
func (s *start) afterBoot(isNew, wasRunning, wantWritable bool) error {
	o := s.opts
	inst, _ := s.get(s.name)
	guest := s.primaryGuestDir(inst)
	var guestEnv, guestRuntime, projectRuntime, payload string
	var envRel, runtimeRel string
	if o.Scratch {
		if code, err := s.shellRun(nil, "", "sh", "-c", `sudo install -d -o "$(id -u)" -g "$(id -g)" "$1"`, "sh", guest); err != nil || code != 0 {
			s.warnf("Error: could not make %s in VM '%s'.", s.dir, s.name)
			return errStop
		}
		// Only the shared file: the project's stays out. Read as the other
		// path does, a regular file only (a FIFO would block the start).
		if b, ok := readRegular(s.state.Path("env")); ok {
			payload = strings.TrimRight(env.StripCR(b), "\n")
		}
	} else {
		pe := env.ProjectEnvFile(s.dir)
		projectRuntime = runscript.ProjectPath(s.dir)
		// By their path in the project, the one the VM has.
		if rel, ok := env.ProjectRel(s.dir, pe); ok {
			envRel = rel
			guestEnv = guest + "/" + rel
		}
		if rel, ok := env.ProjectRel(s.dir, projectRuntime); ok {
			runtimeRel = rel
			guestRuntime = guest + "/" + rel
		}
		payload = strings.TrimRight(env.Payload(s.state.Path("env"), s.dir), "\n")
	}
	probe := s.probe(guest, payload, guestEnv, guestRuntime)
	if o.Scratch && probe.writable != "true" {
		s.warnf("Error: %s is not writable in VM '%s'.", s.dir, s.name)
		return errStop
	}
	want := fmt.Sprint(wantWritable)
	if !o.Scratch && (probe.writable != want || !wantWritable && inst != nil && !allReadOnly(inst)) {
		switch {
		case probe.writable == "lost":
			s.warnf("Warning: the project share is not mounted in VM '%s': what was written in %s in the VM since then is on the VM's own disk, and hidden once the share is back.", s.name, s.dir)
			s.warnf("Project share is not mounted; repairing...")
		case wantWritable && wasRunning && inst != nil && allReadOnly(inst):
			fmt.Fprintf(s.io.Stdout, "VM '%s' runs read-only (--readonly). It must be restarted to make its shares writable.\n", s.name)
			if !s.ui.CanAsk() || !s.ui.AskYN("Stop the VM and make it writable? Sessions using it are cut.", false) {
				if isLadyBoxMode() {
					s.warnf("Error: not restarted. Run '%s stop' first to restart with writable shares.", Command)
				} else {
					s.warnf("Error: not restarted. Pass --readonly to use it as it is, or '%s stop' it first.", Command)
				}
				return errStop
			}
		case !wantWritable && wasRunning:
			fmt.Fprintf(s.io.Stdout, "VM '%s' was already running. It must be restarted to make its shares read-only.\n", s.name)
			if !s.ui.CanAsk() || !s.ui.AskYN("Stop the VM and apply --readonly?", false) {
				// Carrying on writable after --readonly was asked for is the
				// one outcome that must not be silent.
				s.warnf("Error: --readonly was requested but not applied. Aborting.")
				return errStop
			}
		case wantWritable:
			s.warnf("Project mount is not writable; repairing...")
		}
		// Stopped for sure first: applying read-only shares while it still
		// runs writable would claim what is not true.
		if err := s.stopToChange(); err != nil {
			return err
		}
		if err := s.applyShares(wantWritable); err != nil {
			return err
		}
		if err := s.beforeBoot(); err != nil {
			return err
		}
		b, _ := s.backend()
		if err := s.startVM(s.ctx, b, s.name, io.Discard); err != nil {
			s.warnf("Error: VM '%s' did not come back up after changing the project mount.", s.name)
			return errStop
		}
		s.recordPolicy()
		inst, _ = s.get(s.name)
		guest = s.primaryGuestDir(inst)
		if envRel != "" {
			guestEnv = guest + "/" + envRel
		}
		if runtimeRel != "" {
			guestRuntime = guest + "/" + runtimeRel
		}
		if probe = s.probe(guest, payload, guestEnv, guestRuntime); probe.writable != want {
			switch {
			case probe.writable == "lost":
				s.warnf("Error: the project share did not mount in VM '%s':\n  %s\nLima's log: %s", s.name, s.dir, filepath.Join(LimaHome(s.state), s.name, "ha.stderr.log"))
			case wantWritable:
				if isLadyBoxMode() {
					s.warnf("Error: project directory is still not writable inside the VM:\n  %s\nThe host mount failed to attach. Run '%s stop' and restart the environment.", s.dir, Command)
				} else {
					s.warnf("Error: project directory is still not writable inside the VM:\n  %s\nThe host mount failed to attach. Try '%s --reset <command>'\nto re-clone the VM from the base template.", s.dir, Command)
				}
			default:
				s.warnf("Error: failed to mount the project directory read-only:\n  %s", s.dir)
			}
			return errStop
		}
	}
	// --readonly is claimed once every share Lima has is read-only: the
	// builtin SFTP server enforces it on the host.
	if o.ReadOnly {
		inst, _ := s.get(s.name)
		if inst == nil {
			s.warnf("Error: --readonly cannot hold: could not read Lima's config for VM '%s'.", s.name)
			return errStop
		}
		why := notReadOnly(inst)
		if why == "" && !allReadOnly(inst) {
			why = "no share"
		}
		if why != "" {
			s.warnf("Error: --readonly cannot hold: VM '%s' runs with %s.", s.name, why)
			return errStop
		}
		fmt.Fprintln(s.io.Stdout, "Read-only: the project and every other share (enforced on the host).")
	}

	s.terminfo()
	if _, err := os.Stat(s.state.Path("runtime.sh")); err == nil {
		fmt.Fprintln(s.io.Stdout, "Running user runtime setup...")
		s.runHostScript(s.state.Path("runtime.sh"), guest)
	}
	switch {
	case guestRuntime != "":
		if probe.runtimeFound {
			fmt.Fprintln(s.io.Stdout, "Running project runtime setup...")
			_, _ = s.shellRun(nil, guest, "zsh", "-lc", `[ -f "$3" ] || exit 0; i="$(awk "$1" "$3")" && awk "$2" "$3" | "$i" -s`,
				"agent-vm", runscript.ShebangAWK, runscript.StripCRAWK, guestRuntime)
		}
	case projectRuntime != "" && isFile(projectRuntime):
		fmt.Fprintln(s.io.Stdout, "Running project runtime setup...")
		s.runHostScript(projectRuntime, guest)
	}
	s.bindFiles(isNew)
	if path := os.Getenv(cage.ConfigEnv); path != "" {
		cfg, err := cage.Load(path)
		if err != nil {
			return err
		}
		code, err := s.shellRun(strings.NewReader(cfg.EnvironmentScript()), guest, "bash", "-s")
		if err != nil || code != 0 {
			return fmt.Errorf("cage environment could not be applied (exit %d): %w", code, err)
		}
	}
	return nil
}

// runHostScript runs a runtime script the host reads in the VM, piped in,
// CRs dropped, under the shell it declares, from a login zsh: the VM's PATH
// and ~/.agent-vm.env apply.
func (s *start) runHostScript(path, workdir string) {
	b, ok := readRegular(path)
	if !ok {
		s.warnf("Warning: could not read %s (not a regular file, or unreadable): not run.", path)
		return
	}
	interp := runscript.Interpreter(b)
	_, _ = s.shellRun(strings.NewReader(env.StripCR(b)), workdir, "zsh", "-lc", "exec "+interp+" -s")
}

// shellRun runs args in the VM, its output on the command's, and returns
// the exit status.
func (s *start) shellRun(stdin io.Reader, workdir string, args ...string) (int, error) {
	b, err := s.backend()
	if err != nil {
		return 0, err
	}
	if stdin == nil {
		stdin = strings.NewReader("")
	}
	return b.Shell(s.ctx, s.name, vm.ShellOpts{Workdir: workdir, Args: args, Stdin: stdin, Stdout: s.io.Stdout, Stderr: s.io.Stderr})
}

// terminfo puts the host's terminfo entry in the VM, for terminals Debian
// does not know (xterm-ghostty, xterm-kitty), once per VM and $TERM.
func (s *start) terminfo() {
	t := os.Getenv("TERM")
	if t == "" || s.state.ReadMarker(state.TermOf, s.name) == t {
		return
	}
	entry, err := exec.CommandContext(s.ctx, "infocmp", "-x", t).Output()
	if err != nil {
		return
	}
	b, _ := s.backend()
	code, err := b.Shell(s.ctx, s.name, vm.ShellOpts{Args: []string{"sudo", "tic", "-x", "-"}, Stdin: bytes.NewReader(entry), Stdout: io.Discard, Stderr: io.Discard})
	if err != nil || code != 0 {
		s.warnf("Warning: failed to install '%s' terminfo inside VM.", t)
		return
	}
	if err := s.state.Write(state.TermOf+s.name, []byte(t+"\n")); err != nil {
		s.warnf("Warning: could not record that VM '%s' has the terminfo of '%s': %v", s.name, t, err)
	}
}

// bindFiles binds the single files of ~/.agent-vm/volumes in place in the
// VM, an existing VM's staged copy refreshed first, so an edit saved by
// rename on the host shows. A bind does not survive a restart, and is
// skipped when there.
func (s *start) bindFiles(isNew bool) {
	b, err := os.ReadFile(s.state.Marker(state.FileMountsOf, s.name))
	if err != nil {
		return
	}
	var entries []string
	for _, line := range strings.Split(strings.TrimSuffix(string(b), "\n"), "\n") {
		f := strings.SplitN(line, "|", 4)
		if len(f) != 4 || f[1] == "" {
			continue
		}
		switch {
		case isNew:
		case !exists(f[0]):
			s.warnf("Warning: Mount source '%s' no longer exists; VM will see the last-staged copy.", f[0])
		case !mounts.Stage(f[0], f[1], s.io.Stderr):
			s.warnf("Warning: Failed to refresh staged '%s'; VM may see stale content.", f[0])
		}
		if f[2] != "" && f[3] != "" {
			entries = append(entries, f[2]+"|"+f[3])
		}
	}
	if len(entries) == 0 {
		return
	}
	fmt.Fprintln(s.io.Stdout, "Mounting individual files...")
	// The paths as arguments, never in the script.
	code, err := s.shellRun(nil, "", append([]string{"sudo", "bash", "-c", `
        set -e
        for entry in "$@"; do
          bind_src="${entry%%|*}"
          bind_dst="${entry#*|}"
          if ! findmnt -no TARGET "$bind_dst" >/dev/null 2>&1; then
            mkdir -p "$(dirname "$bind_dst")" && touch "$bind_dst"
            mount --bind "$bind_src" "$bind_dst"
            mount -o remount,ro,bind "$bind_dst"
          fi
        done
      `, "--"}, entries...)...)
	if err != nil {
		s.warnf("Warning: could not bind the single files of ~/.agent-vm/volumes in VM '%s': %v", s.name, err)
	} else if code != 0 {
		s.warnf("Warning: binding the single files of ~/.agent-vm/volumes in VM '%s' failed (status %d).", s.name, code)
	}
}
