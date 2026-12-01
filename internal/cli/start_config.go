package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guard"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/mounts"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

// shares is what the VM gets now: the project and the volumes, writable or
// not, with the read-only names when .git is protected; nothing for a
// scratch VM. The mount type that goes with them is reverse-sshfs: with the
// read-only names, it is what enforces them; without, the builtin SFTP
// server still serves the shares alone.
//
// Built once per mode and names, so its warnings show once.
func (s *start) shares(writable bool) ([]vm.Mount, []mounts.FileMount) {
	if s.opts.Scratch {
		return []vm.Mount{}, nil
	}
	n := s.names
	if !s.protect {
		n = []string{}
	}
	key := fmt.Sprint(writable, n)
	if s.built != nil && s.builtKey == key {
		return s.built, s.builtFiles
	}
	s.built, s.builtFiles = mounts.Build(mounts.Shares{
		VM: s.name, Dir: s.dir, Writable: writable, Names: n,
		Entries: s.entries(s.dir, s.io.Stderr), StateDir: string(s.state), Warn: s.io.Stderr,
	})
	s.builtKey = key
	return s.built, s.builtFiles
}

// desiredMounts builds the VM's mounts along with the resolved mountType.
// In persistent Cage desktop mode (LADYBOX_CONFIG != "" and !s.protect), when
// the host supports virtiofs for the share set (macOS VZ always; Linux KVM
// with Rust virtiofsd when all shares are writable), the workspace and valid
// authorized projects from projects.json / workbench.json are mounted via
// virtiofs; otherwise confined builtin reverse-sshfs is used.
func (s *start) cagePrimaryMountPoint() string {
	configPath := os.Getenv(cage.ConfigEnv)
	if configPath == "" {
		return paths.Guest(s.dir)
	}
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(filepath.Dir(configPath)); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	return strings.TrimRight(workHome, "/") + "/Workspace"
}

// primaryGuestDir returns the actual guest directory corresponding to s.dir.
// Scratch VMs keep paths.Guest(s.dir). For persistent VMs it prefers the
// instance's configured primary mountpoint (preserving already-running legacy
// VMs mounted at the raw host spelling), otherwise falling back to
// cagePrimaryMountPoint() in Cage mode or paths.Guest(s.dir) in standalone mode.
func (s *start) primaryGuestDir(inst *vm.Instance) string {
	if s.opts.Scratch {
		return paths.Guest(s.dir)
	}
	if inst == nil {
		inst, _ = s.get(s.name)
	}
	if inst != nil && len(inst.Mounts) > 0 && inst.Mounts[0].MountPoint != "" {
		return inst.Mounts[0].MountPoint
	}
	if os.Getenv(cage.ConfigEnv) != "" {
		return s.cagePrimaryMountPoint()
	}
	return paths.Guest(s.dir)
}

func (s *start) desiredMounts(writable bool) ([]vm.Mount, []mounts.FileMount, string) {
	ms, files := s.shares(writable)
	if os.Getenv(cage.ConfigEnv) != "" && len(ms) > 0 {
		// Redact the primary transfer workspace mountpoint inside Cage VMs so the
		// host username and .ladybox-downloads path never enter the guest.
		ms = append([]vm.Mount(nil), ms...)
		ms[0].MountPoint = s.cagePrimaryMountPoint()
	}
	if !cageWritableGit() || s.protect || len(ms) == 0 {
		return ms, files, vm.ReverseSSHFS
	}
	combined := append([]vm.Mount(nil), ms...)
	if !s.opts.ReadOnly {
		combined = append(combined, s.cageProjectMounts(ms)...)
	}
	if !vm.SupportsVirtioFS(s.ctx, vm.AllWritable(combined)) {
		return ms, files, vm.ReverseSSHFS
	}
	for i := range combined {
		combined[i].SSHFS = nil
	}
	return combined, files, vm.VirtioFS
}

func (s *start) cageProjectMounts(existing []vm.Mount) []vm.Mount {
	configPath := os.Getenv(cage.ConfigEnv)
	if configPath == "" {
		return nil
	}
	profile := filepath.Dir(configPath)
	var saved struct {
		Paths []string `json:"paths"`
	}
	if b, err := os.ReadFile(filepath.Join(profile, "projects.json")); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	var prefs struct {
		Workspace string `json:"workspace"`
	}
	if b, err := os.ReadFile(filepath.Join(profile, "workbench.json")); err == nil {
		_ = json.Unmarshal(b, &prefs)
	}
	candidates := append(saved.Paths, prefs.Workspace)
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(profile); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	home, _ := os.UserHomeDir()
	if resolvedHome, err := paths.Resolve(home); err == nil {
		home = resolvedHome
	}
	exe, _ := os.Executable()
	if resolvedExe, err := paths.Resolve(exe); err == nil {
		exe = resolvedExe
	}
	defaultProfile := ""
	if home != "" {
		defaultProfile = filepath.Join(home, ".ladybox")
	}
	privateDirs, err := privateProfileDirs(profile)
	if err != nil {
		return nil
	}
	if defaultProfile != "" && !paths.Equal(profile, defaultProfile) {
		if extraPrivate, err := privateProfileDirs(defaultProfile); err == nil {
			privateDirs = append(privateDirs, extraPrivate...)
		}
	}
	refs := mounts.Refs(paths.Host(home), "", paths.Host(defaultProfile))

	seenLoc := map[string]struct{}{}
	seenMP := map[string]struct{}{}
	for _, m := range existing {
		seenLoc[paths.Host(m.Location)] = struct{}{}
		seenMP[m.MountPoint] = struct{}{}
	}
	var out []vm.Mount
	for _, raw := range candidates {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			continue
		}
		resolved, err := paths.Resolve(abs)
		if err != nil {
			continue
		}
		fi, err := os.Stat(resolved)
		if err != nil || !fi.IsDir() {
			continue
		}
		if exe != "" && cage.StorageContains(resolved, exe) {
			continue
		}
		if mounts.UnderName(filepath.ToSlash(resolved), nil) {
			continue
		}
		if paths.Equal(resolved, home) || filepath.Dir(resolved) == resolved {
			continue
		}
		blocked := false
		for _, priv := range privateDirs {
			if cage.StoragePathsOverlap(resolved, priv) {
				blocked = true
				break
			}
		}
		if blocked {
			continue
		}
		if _, unsafe := mounts.UnsafeProject(paths.Host(resolved), refs); unsafe {
			continue
		}
		loc := paths.Host(resolved)
		if _, dup := seenLoc[loc]; dup {
			continue
		}
		mp := guestprofile.LinuxProjectPath(workHome, resolved)
		if _, dup := seenMP[mp]; dup {
			continue
		}
		seenLoc[loc] = struct{}{}
		seenMP[mp] = struct{}{}
		out = append(out, vm.Mount{Location: loc, MountPoint: mp, Writable: true})
	}
	return out
}

func privateProfileDirs(profile string) ([]string, error) {
	dirs, err := cage.StoragePrivatePaths(profile)
	if err != nil {
		return nil, err
	}
	dirs = append(dirs, profile)
	for _, d := range dirs {
		physical, err := cage.StoragePhysicalPath(d)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !paths.Equal(physical, d) {
			dirs = append(dirs, physical)
		}
	}
	return dirs, nil
}

// applyShares gives the stopped VM its shares, and records the single files
// of the volumes for the bind once it runs.
func (s *start) applyShares(writable bool) error {
	b, err := s.backend()
	if err != nil {
		return err
	}
	ms, files, mt := s.desiredMounts(writable)
	if err := b.Edit(s.ctx, s.name, vm.Settings{Mounts: &ms, MountType: &mt}); err != nil {
		s.warnf("Error: could not set the shares of VM '%s':\n%v", s.name, err)
		return errStop
	}
	cache := s.state.Marker(state.FileMountsOf, s.name)
	if err := os.Remove(cache); err != nil && !os.IsNotExist(err) {
		s.warnf("Error: could not remove %s:\n%v", cache, err)
		return errStop
	}
	if len(files) > 0 {
		var lines []string
		for _, f := range files {
			lines = append(lines, f.Line())
		}
		if err := s.state.Write(state.FileMountsOf+s.name, []byte(strings.Join(lines, "\n")+"\n")); err != nil {
			s.warnf("Error: could not record the single files of ~/.agent-vm/volumes for VM '%s':\n%v", s.name, err)
			return errStop
		}
	}
	return nil
}

func (s *start) wantsUserDataDisk() bool {
	return !s.opts.Scratch && os.Getenv(cage.ConfigEnv) != ""
}

func (s *start) desiredUserDataDisk(inst *vm.Instance) string {
	// Preserve legacy shared "userdata" disk when an existing instance already has it attached.
	if inst != nil && slices.Contains(inst.AdditionalDisks, vm.UserDataDiskName) {
		return vm.UserDataDiskName
	}
	return vm.UserDataDiskNameFor(s.name)
}

// applyResources gives the stopped VM the memory, CPUs and SSH port asked
// for. For persistent Cage workspace VMs it also ensures the separate user data
// disk is attached. The disk apart, with a warning only: it can grow, not shrink.
func (s *start) applyResources() error {
	b, err := s.backend()
	if err != nil {
		return err
	}
	var existing *vm.Instance
	if inst, getErr := b.Get(s.ctx, s.name); getErr == nil {
		existing = inst
	}
	set := vm.Settings{CPUs: s.opts.CPUs, MemoryGiB: s.opts.Memory}
	if s.wantsUserDataDisk() {
		disk := s.desiredUserDataDisk(existing)
		set.UserDataDisk = &disk
	}
	if s.opts.SSHPort >= 0 {
		p := s.opts.SSHPort
		set.SSHLocalPort = &p
	}
	if err := b.Edit(s.ctx, s.name, set); err != nil {
		s.warnf("Error: could not set the memory, CPUs or SSH port of VM '%s':\n%v", s.name, err)
		return errStop
	}
	if s.opts.Disk > 0 {
		if err := b.Edit(s.ctx, s.name, vm.Settings{DiskGiB: s.opts.Disk}); err != nil {
			s.warnf("Warning: cannot set the disk of VM '%s' to %d GiB: it can grow, not shrink ('%s setup --disk %d' for a smaller base).\n%v", s.name, s.opts.Disk, Command, s.opts.Disk, err)
		}
	}
	return nil
}

// resourcesDiffer: would the resources asked change anything? Compared in
// bytes; the disk one way, since it can only grow. True when the VM cannot
// be read: never "no change" from missing information.
func (s *start) resourcesDiffer(inst *vm.Instance) bool {
	o := s.opts
	switch {
	case inst == nil:
		return true
	case o.CPUs > 0 && o.CPUs != inst.CPUs:
		return true
	case o.Memory > 0 && int64(o.Memory)<<30 != inst.Memory:
		return true
	case o.Disk > 0 && int64(o.Disk)<<30 > inst.Disk:
		return true
	}
	return false
}

// stopToChange stops the VM to change it, then asks what its start did not,
// a running VM having been asked nothing.
func (s *start) stopToChange() error {
	if !s.stopVM(s.ctx, s.name) {
		s.warnf("Error: could not stop VM '%s': nothing was changed.", s.name)
		return errStop
	}
	if s.vmUp {
		s.vmUp = false
		if !s.checks() {
			s.warnf("VM '%s' is stopped.", s.name)
			return errStop
		}
	}
	return nil
}

// beforeBoot fails unless what Lima would boot the stopped VM with is what
// agent-vm set: every share with the read-only names when protected, no
// share for a scratch VM.
func (s *start) beforeBoot() error {
	inst, err := s.get(s.name)
	if err != nil || inst == nil {
		s.warnf("Error: could not read Lima's config for VM '%s', so what it would boot with is not known.", s.name)
		return errStop
	}
	// Each that applies, none in place of another: --readonly with .git
	// protected must hold both.
	var whys []string
	if s.opts.Scratch && len(inst.Mounts) > 0 {
		whys = append(whys, "a share, though a scratch VM gets none")
	}
	if err := vm.Confined(inst); err != nil {
		whys = append(whys, err.Error())
	}
	if s.protect && !s.opts.Scratch {
		whys = append(whys, unprotected(inst, s.names))
	}
	if s.opts.ReadOnly {
		whys = append(whys, notReadOnly(inst))
	}
	for _, why := range whys {
		if why != "" {
			s.warnf("Error: VM '%s' would not boot as asked: %s.", s.name, why)
			return errStop
		}
	}
	if err := policiesErr(s.state); err != nil {
		s.warnf("Error: %v", err)
		return errStop
	}
	return nil
}

// policiesErr is what the hostagent would stop on in the network and
// guarded files: said here, where the user sees it, not in Lima's log.
func policiesErr(st state.Dir) error {
	if _, err := netguard.Load(string(st)); err != nil {
		return err
	}
	_, err := guard.Load(string(st), "")
	return err
}

// configErr says so when Lima cannot read inst's config.
func (s *start) configErr(inst *vm.Instance) bool {
	if inst == nil || inst.ConfigErr == nil {
		return false
	}
	if isLadyBoxMode() {
		s.warnf("Error: Lima cannot read the config of VM '%s':\n  %v\nCheck the VM configuration or recreate the environment in LadyBox.", inst.Name, inst.ConfigErr)
	} else {
		s.warnf("Error: Lima cannot read the config of VM '%s':\n  %v\n'%s --reset <command>' re-clones it.", inst.Name, inst.ConfigErr, Command)
	}
	return true
}

// limaOverridesOK says so when Lima's default.yaml or override.yaml would
// add to what agent-vm sets for every VM.
func (s *start) limaOverridesOK() bool {
	found := vm.LimaOverrides(LimaHome(s.state))
	for _, f := range found {
		s.warnf("Error: %s adds to every VM's config (shares, mount type...): %s makes and starts no VM while it is there. Move it out of the way.", f, Command)
	}
	return len(found) == 0
}

// The verdicts on a VM's shares, "" when they hold. Each starts from
// vm.Confined: only the builtin SFTP server over reverse-sshfs enforces
// anything on the host.

// unprotected says why inst's shares leave .git writable: not confined, or
// a share without one of names (mounts.BaseNames when nil; more is no less
// safe).
func unprotected(inst *vm.Instance, names []string) string {
	if err := vm.Confined(inst); err != nil {
		return err.Error()
	}
	if inst.MountType != vm.ReverseSSHFS {
		return fmt.Sprintf("the mount type is %q, which cannot keep names read-only", inst.MountType)
	}
	if names == nil {
		names = mounts.BaseNames
	}
	for _, m := range inst.Mounts {
		if slices.ContainsFunc(names, func(n string) bool { return !slices.Contains(m.SSHFS.ReadonlyNames, n) }) {
			return "the share of " + m.Location + " lacks the read-only names"
		}
	}
	return ""
}

// notReadOnly says why inst's shares are not all read-only on the host.
func notReadOnly(inst *vm.Instance) string {
	if err := vm.Confined(inst); err != nil {
		return err.Error()
	}
	for _, m := range inst.Mounts {
		if m.Writable {
			return "a writable share of " + m.Location
		}
	}
	return ""
}

// sharesDiffer reports whether inst's shares differ from want/wantType,
// filling in Lima's SFTP defaults when reverse-sshfs is used.
func sharesDiffer(inst *vm.Instance, want []vm.Mount, wantType string) bool {
	if len(inst.Mounts) == 0 && len(want) == 0 {
		return false
	}
	if inst.MountType != wantType {
		return true
	}
	if wantType == vm.VirtioFS {
		return !reflect.DeepEqual(inst.Mounts, want)
	}
	norm := func(ms []vm.Mount) []vm.Mount {
		out := make([]vm.Mount, len(ms))
		for i, m := range ms {
			o := vm.SSHFS{}
			if m.SSHFS != nil {
				o = *m.SSHFS
			}
			if o.Cache == nil {
				on := true
				o.Cache = &on
			}
			if len(o.ReadonlyNames) == 0 {
				o.ReadonlyNames = nil
			}
			m.SSHFS = &o
			out[i] = m
		}
		return out
	}
	return !reflect.DeepEqual(norm(inst.Mounts), norm(want))
}

// allReadOnly reports whether every share of inst is read-only.
func allReadOnly(inst *vm.Instance) bool {
	for _, m := range inst.Mounts {
		if m.Writable {
			return false
		}
	}
	return len(inst.Mounts) > 0
}

// baseMarkers are the base's markers as they were when it was cloned: nil
// for one that was not there.
type baseMarkers struct{ builtBy, version []byte }

// cloneBase clones the base template into the VM, under the base's lock: a
// setup swapping the base in is not cloned from half way. The base's markers
// are read under it too, so that they are those of the base cloned.
func (s *start) cloneBase() (baseMarkers, error) {
	var m baseMarkers
	b, err := s.backend()
	if err != nil {
		return m, err
	}
	unlock, err := s.lockVM(s.ctx, vmname.Template)
	if err != nil {
		return m, err
	}
	defer unlock()
	if err := b.Clone(s.ctx, vmname.Template, s.name); err != nil {
		return m, err
	}
	m.builtBy, _ = os.ReadFile(s.state.Path(state.BaseBuiltBy))
	m.version, _ = os.ReadFile(s.state.Path(state.BaseVersion))
	return m, nil
}

// dropNew deletes the VM this run just made and could not set up.
func (s *start) dropNew() {
	if s.deleteVM(context.WithoutCancel(s.ctx), s.name) {
		s.created = false
	}
}

func isDirNoYAML(d string) bool {
	if fi, err := os.Stat(d); err != nil || !fi.IsDir() {
		return false
	}
	if _, err := os.Stat(filepath.Join(d, "vz.json")); err == nil {
		return false
	}
	_, err := os.Stat(filepath.Join(d, "lima.yaml"))
	return err != nil
}

func isFile(p string) bool { fi, err := os.Stat(p); return err == nil && fi.Mode().IsRegular() }

// readRegular is the content of p when it is a regular file once links are
// followed. Another kind (a FIFO, a device) is not read: it could block.
func readRegular(p string) (string, bool) {
	if !isFile(p) {
		return "", false
	}
	b, err := os.ReadFile(p)
	return string(b), err == nil
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }
