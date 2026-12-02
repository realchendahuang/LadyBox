//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/mattn/go-isatty"
	"golang.org/x/sys/unix"
	"golang.org/x/term"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestidentity"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
)

var (
	ErrNotFound    = errors.New("no such VM")
	ErrNameTooLong = errors.New("VM name too long")
)

// InstanceState describes a managed VZ instance on disk / in runtime.
type InstanceState struct {
	Name            string
	Status          string // "Running", "Stopped", "Broken"
	Dir             string
	CPUs            int
	Memory          int64
	Disk            int64
	SSHLocalPort    int
	SSHPortConfig   int
	SSHAddress      string
	SSHConfig       string
	VMType          string
	Arch            string
	MountType       string
	Mounts          []spec.Mount
	AdditionalDisks []string
	ConfigErr       error
	Orphaned        bool
	BootMode        string
	Resumed         bool
	RosettaActive   bool
	VsockReady      bool
}

// CreateOpts specifies options when creating a new macOS VZ Linux instance.
type CreateOpts struct {
	CPUs            int
	MemoryGiB       int
	DiskGiB         int
	UserDataDisk    string
	SSHLocalPort    int
	Mounts          []spec.Mount
	Candidates      []ImageCandidate
	ExtraBootScript string
}

// EditOpts updates a stopped VZ instance configuration.
type EditOpts struct {
	CPUs         int
	MemoryGiB    int
	DiskGiB      int
	UserDataDisk *string
	SSHLocalPort *int
	Mounts       *[]spec.Mount
	MountType    *string
}

// ShellRequest describes a command executed inside a running VZ guest.
type ShellRequest struct {
	Workdir     string
	Args        []string
	Stdin       io.Reader
	Stdout      io.Writer
	Stderr      io.Writer
	Interactive bool
}

// Engine manages Apple Silicon macOS VZ Linux instances directly under home
// (typically ~/.ladybox/state/lima) with zero Lima dependency.
type Engine struct {
	home     string
	stateDir string
}

// NewEngine creates a native macOS VZ engine storing instances in home.
func NewEngine(home, stateDir string) *Engine {
	return &Engine{
		home:     home,
		stateDir: stateDir,
	}
}

// Home returns the instance root directory.
func (e *Engine) Home() string { return e.home }

// List returns all managed instances sorted by name.
func (e *Engine) List(ctx context.Context) ([]*InstanceState, error) {
	entries, err := os.ReadDir(e.home)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, ent := range entries {
		if !ent.IsDir() || strings.HasPrefix(ent.Name(), "_") {
			continue
		}
		dir := filepath.Join(e.home, ent.Name())
		if hasInstanceConfig(dir) {
			names = append(names, ent.Name())
		}
	}
	sort.Strings(names)
	var out []*InstanceState
	for _, name := range names {
		inst, err := e.Get(ctx, name)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, inst)
	}
	return out, nil
}

func hasInstanceConfig(dir string) bool {
	if _, err := os.Stat(filepath.Join(dir, ConfigFile)); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(dir, LegacyLimaYAML)); err == nil {
		return true
	}
	return false
}

// Get inspects a single instance by name.
func (e *Engine) Get(ctx context.Context, name string) (*InstanceState, error) {
	dir := filepath.Join(e.home, name)
	if !hasInstanceConfig(dir) {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, name)
	}
	cfg, cfgErr := LoadInstanceConfig(dir)
	st := &InstanceState{
		Name:       name,
		Dir:        dir,
		Status:     "Stopped",
		VMType:     "vz",
		Arch:       "aarch64",
		SSHAddress: "127.0.0.1",
		SSHConfig:  filepath.Join(dir, SSHConfig),
		MountType:  "virtiofs",
	}
	if cfgErr != nil {
		st.Status = "Broken"
		st.ConfigErr = cfgErr
		return st, nil
	}
	st.CPUs = cfg.CPUs
	st.Memory = cfg.MemoryBytes
	st.Disk = cfg.DiskBytes
	st.SSHPortConfig = cfg.SSHLocalPort
	st.SSHLocalPort = cfg.SSHLocalPort
	st.Arch = cfg.Arch
	st.MountType = cfg.MountType
	st.Mounts = append([]spec.Mount(nil), cfg.Mounts...)
	st.AdditionalDisks = append([]string(nil), cfg.AdditionalDisks...)

	haSock := filepath.Join(dir, HostAgentSock)
	pid, _ := ReadPIDFile(filepath.Join(dir, HostAgentPID))
	if pid != 0 {
		if ds, err := QueryDaemonStatus(ctx, haSock); err == nil && ds.Running {
			st.Status = "Running"
			st.SSHLocalPort = ds.SSHLocalPort
			st.BootMode = ds.BootMode
			st.Resumed = ds.Resumed
			st.RosettaActive = ds.RosettaActive
			st.VsockReady = ds.VsockReady
		} else {
			// Process exists, wait briefly or mark Running if socket still coming up.
			st.Status = "Running"
		}
	}
	return st, nil
}

// Create initializes a new VZ instance directory, config, SSH keypair, and cidata.iso.
func (e *Engine) Create(ctx context.Context, name string, opts CreateOpts, log io.Writer) error {
	dir := filepath.Join(e.home, name)
	if sock := filepath.Join(dir, LongestSock); len(sock) >= UnixPathMax {
		return fmt.Errorf("%w: socket path %d >= %d", ErrNameTooLong, len(sock), UnixPathMax)
	}
	if hasInstanceConfig(dir) {
		return fmt.Errorf("VM %s already exists", name)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}

	identity, err := guestidentity.NewForOS("linux")
	if err != nil {
		_ = os.RemoveAll(dir)
		return err
	}

	cfg := &InstanceConfig{
		SchemaVersion: 1,
		Name:          name,
		Arch:          "aarch64",
		CPUs:          opts.CPUs,
		MountType:     "virtiofs",
		Mounts:        append([]spec.Mount(nil), opts.Mounts...),
		SSHLocalPort:  opts.SSHLocalPort,
		GuestIdentity: identity,
		Rosetta:       true,
		FastSuspend:   true,
		DirectKernel:  true,
	}
	if opts.MemoryGiB > 0 {
		cfg.MemoryBytes = int64(opts.MemoryGiB) << 30
	}
	if opts.DiskGiB > 0 {
		cfg.DiskBytes = int64(opts.DiskGiB) << 30
	}
	if strings.TrimSpace(opts.UserDataDisk) != "" {
		cfg.AdditionalDisks = []string{strings.TrimSpace(opts.UserDataDisk)}
	}

	// Pull LadyBox profile settings (work user, home, timezone, randomized hostname) when configured.
	if cagePath := os.Getenv(cage.ConfigEnv); cagePath != "" {
		if cageCfg, loadErr := cage.Load(cagePath); loadErr == nil {
			if cageCfg.Timezone != "" {
				cfg.Timezone = cageCfg.Timezone
			}
			if p := cageCfg.GuestProfile; p != nil {
				if p.Hostname != "" {
					cfg.GuestIdentity.Hostname = p.Hostname
				}
				cfg.WorkUser = p.WorkUser()
				cfg.WorkHome = p.WorkHomePath()
				cfg.BrowserUser = p.BrowserUser()
				cfg.BrowserHome = p.BrowserHomePath()
			}
		}
	}
	cfg.normalize(name)

	if err := EnsureInstanceDisk(ctx, e.home, dir, cfg.DiskBytes, opts.Candidates, log); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	for _, diskName := range cfg.AdditionalDisks {
		if _, err := EnsureUserDataDisk(e.home, diskName, 32); err != nil {
			_ = os.RemoveAll(dir)
			return err
		}
	}
	if err := BuildCIDataISO(dir, e.home, cfg, opts.ExtraBootScript); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	if err := SaveInstanceConfig(dir, cfg); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	return nil
}

// Clone APFS copy-on-write clones a stopped VM with a fresh random guest identity.
func (e *Engine) Clone(ctx context.Context, from, to string) error {
	srcInst, err := e.Get(ctx, from)
	if err != nil {
		return err
	}
	if srcInst.Status == "Running" {
		return fmt.Errorf("cannot clone running VM %s", from)
	}
	dstDir := filepath.Join(e.home, to)
	if sock := filepath.Join(dstDir, LongestSock); len(sock) >= UnixPathMax {
		return fmt.Errorf("%w: %s", ErrNameTooLong, to)
	}
	if _, err := os.Stat(dstDir); err == nil {
		return fmt.Errorf("VM %s already exists", to)
	}
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return err
	}

	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(dstDir)
		}
	}()

	// Copy root disk using instant APFS clonefile CoW!
	srcDisk := filepath.Join(srcInst.Dir, DiskFile)
	dstDisk := filepath.Join(dstDir, DiskFile)
	if _, err := cowdisk.CloneDiskCoWOnly(srcDisk, dstDisk); err != nil {
		if copyErr := copySparseFile(srcDisk, dstDisk); copyErr != nil {
			return copyErr
		}
	}
	// Copy vz-efi and cached kernel if present.
	if efiSrc := filepath.Join(srcInst.Dir, VZEFI); fileExists(efiSrc) {
		_, _ = cowdisk.CloneDiskCoWOnly(efiSrc, filepath.Join(dstDir, VZEFI))
	}
	if kSrc := filepath.Join(srcInst.Dir, KernelDir); dirExists(kSrc) {
		_ = copyDirCoW(kSrc, filepath.Join(dstDir, KernelDir))
	}

	cfg, err := LoadInstanceConfig(srcInst.Dir)
	if err != nil {
		return err
	}
	identity, err := guestidentity.NewForOS("linux")
	if err != nil {
		return err
	}
	if cagePath := os.Getenv(cage.ConfigEnv); cagePath != "" {
		if p, pErr := guestprofile.Load(filepath.Dir(cagePath)); pErr == nil && p != nil && p.Hostname != "" {
			identity.Hostname = p.Hostname
		}
	}
	cfg.Name = to
	cfg.GuestIdentity = identity
	cfg.SSHLocalPort = 0
	if err := BuildCIDataISO(dstDir, e.home, cfg, ""); err != nil {
		return err
	}
	if err := SaveInstanceConfig(dstDir, cfg); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// Edit updates a stopped VM's vz.json configuration and invalidates any stale suspend state.
func (e *Engine) Edit(ctx context.Context, name string, opts EditOpts) error {
	inst, err := e.Get(ctx, name)
	if err != nil {
		return err
	}
	if inst.Status == "Running" {
		return fmt.Errorf("cannot edit running VM %s", name)
	}
	cfg, err := LoadInstanceConfig(inst.Dir)
	if err != nil {
		return err
	}
	beforeHash := cfg.ConfigFingerprint()
	if opts.CPUs > 0 {
		cfg.CPUs = opts.CPUs
	}
	if opts.MemoryGiB > 0 {
		cfg.MemoryBytes = int64(opts.MemoryGiB) << 30
	}
	if opts.DiskGiB > 0 {
		target := int64(opts.DiskGiB) << 30
		if target > cfg.DiskBytes {
			cfg.DiskBytes = target
		}
	}
	if opts.SSHLocalPort != nil {
		cfg.SSHLocalPort = *opts.SSHLocalPort
	}
	if opts.MountType != nil {
		if *opts.MountType == "" {
			cfg.MountType = "virtiofs"
		} else {
			cfg.MountType = *opts.MountType
		}
	}
	if opts.Mounts != nil {
		cfg.Mounts = append([]spec.Mount(nil), (*opts.Mounts)...)
	}
	if opts.UserDataDisk != nil {
		if strings.TrimSpace(*opts.UserDataDisk) == "" {
			cfg.AdditionalDisks = nil
		} else {
			cfg.AdditionalDisks = []string{strings.TrimSpace(*opts.UserDataDisk)}
		}
	}
	if err := SaveInstanceConfig(inst.Dir, cfg); err != nil {
		return err
	}
	// If hardware geometry changed, remove any stale suspend state so next Start cold-boots cleanly.
	if cfg.ConfigFingerprint() != beforeHash {
		_ = os.Remove(filepath.Join(inst.Dir, SuspendStateFile))
		_ = os.Remove(filepath.Join(inst.Dir, SuspendMetaFile))
	}
	return nil
}

// Start launches the vz-hostagent daemon for name and waits until either
// native AF_VSOCK (port 9001) or SSH (port 22) becomes reachable.
func (e *Engine) Start(ctx context.Context, name string, log io.Writer) error {
	inst, err := e.Get(ctx, name)
	if err != nil {
		return err
	}
	if inst.Status == "Running" {
		return nil
	}
	cfg, err := LoadInstanceConfig(inst.Dir)
	if err != nil {
		return err
	}

	// Sync dynamic resource limits from LadyBox config before boot.
	if cagePath := os.Getenv(cage.ConfigEnv); cagePath != "" {
		if alloc, loadErr := cage.LoadResourceAllocation(cagePath); loadErr == nil {
			if memGiB, cpus, limErr := alloc.Limits(); limErr == nil {
				changed := false
				if cpus > 0 && cfg.CPUs != cpus {
					cfg.CPUs = cpus
					changed = true
				}
				if memGiB > 0 && cfg.MemoryBytes != int64(memGiB)<<30 {
					cfg.MemoryBytes = int64(memGiB) << 30
					changed = true
				}
				if changed {
					_ = SaveInstanceConfig(inst.Dir, cfg)
					_ = os.Remove(filepath.Join(inst.Dir, SuspendStateFile))
					_ = os.Remove(filepath.Join(inst.Dir, SuspendMetaFile))
				}
			}
		}
	}

	// Ensure root and userdata disks exist and are sized appropriately.
	if err := EnsureInstanceDisk(ctx, e.home, inst.Dir, cfg.DiskBytes, nil, log); err != nil {
		return err
	}
	for _, diskName := range cfg.AdditionalDisks {
		if _, err := EnsureUserDataDisk(e.home, diskName, 32); err != nil {
			return err
		}
	}

	exe, err := os.Executable()
	if err != nil {
		return err
	}

	stdoutLog, err := os.OpenFile(filepath.Join(inst.Dir, HostAgentStdout), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	stderrLog, err := os.OpenFile(filepath.Join(inst.Dir, HostAgentStderr), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		_ = stdoutLog.Close()
		return err
	}

	cmd := exec.Command(exe, "vz-hostagent", "--home", e.home, name)
	cmd.Env = os.Environ()
	cmd.Stdout = stdoutLog
	cmd.Stderr = stderrLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = stdoutLog.Close()
		_ = stderrLog.Close()
		return fmt.Errorf("launch vz-hostagent: %w", err)
	}
	_ = stdoutLog.Close()
	_ = stderrLog.Close()
	daemonPID := cmd.Process.Pid
	_ = cmd.Process.Release()

	if log != nil {
		_, _ = fmt.Fprintf(log, "正在启动原生 macOS VZ 隔离环境 %s (pid=%d)…\n", name, daemonPID)
	}

	// Wait for ha.sock readiness and guest vsock/SSH reachability.
	haSock := filepath.Join(inst.Dir, HostAgentSock)
	deadline := time.Now().Add(90 * time.Second)
	var ds *DaemonStatus
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			return err
		}
		// Detect early daemon crash.
		if err := syscall.Kill(daemonPID, 0); err != nil && !errors.Is(err, syscall.EPERM) {
			tail := readLogTail(filepath.Join(inst.Dir, HostAgentStderr), 2048)
			return fmt.Errorf("vz-hostagent exited unexpectedly: %s", tail)
		}
		if status, err := QueryDaemonStatus(ctx, haSock); err == nil && status.Running {
			ds = status
			if ds.VsockReady {
				if log != nil {
					mode := ds.BootMode
					if ds.Resumed {
						mode = "instant-resume"
					}
					_, _ = fmt.Fprintf(log, "隔离环境已就绪（模式=%s, vsock=直连, rosetta=%v）\n", mode, ds.RosettaActive)
				}
				// Ensure kernel cache & guest systemd optimizations in background.
				go e.ensureGuestOptimizations(inst.Dir, cfg)
				return nil
			}
			// Also accept SSH readiness (first boot before ws-sessiond.service is installed).
			if ds.SSHLocalPort > 0 {
				if sshReady(ctx, ds.SSHLocalPort) {
					if log != nil {
						_, _ = fmt.Fprintf(log, "隔离环境已就绪（模式=%s, ssh=%d, rosetta=%v）\n", ds.BootMode, ds.SSHLocalPort, ds.RosettaActive)
					}
					go e.ensureGuestOptimizations(inst.Dir, cfg)
					return nil
				}
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for VM %s to become ready", name)
}

func sshReady(ctx context.Context, port int) bool {
	d := &net.Dialer{Timeout: 500 * time.Millisecond}
	c, err := d.DialContext(ctx, "tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = c.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	buf := make([]byte, 8)
	n, _ := c.Read(buf)
	_ = c.Close()
	return n >= 4 && bytes.HasPrefix(buf[:n], []byte("SSH-"))
}

// Suspend performs a fast native VZ SaveMachineState suspend so next Start
// instant-resumes in ~1-2s.
func (e *Engine) Suspend(ctx context.Context, name string) error {
	dir := filepath.Join(e.home, name)
	haSock := filepath.Join(dir, HostAgentSock)
	if err := RequestDaemonSuspend(ctx, haSock); err != nil {
		return err
	}
	return waitDaemonExit(dir, 15*time.Second)
}

// Stop stops a running VM. When FastSuspend is enabled on the instance and no
// force-cold-stop env flag is set, Stop attempts a fast VZ suspend first and
// falls back to graceful ACPI shutdown on any error.
func (e *Engine) Stop(ctx context.Context, name string) error {
	dir := filepath.Join(e.home, name)
	if !hasInstanceConfig(dir) {
		return fmt.Errorf("%w: %s", ErrNotFound, name)
	}
	haSock := filepath.Join(dir, HostAgentSock)
	pid, _ := ReadPIDFile(filepath.Join(dir, HostAgentPID))
	if pid == 0 {
		return nil
	}

	// Support explicit cold shutdown (e.g. before snapshot rollback or config rebuild)
	// via LADYBOX_COLD_STOP=1; otherwise prefer fast VZ suspend when enabled.
	if os.Getenv("LADYBOX_COLD_STOP") != "1" {
		if cfg, err := LoadInstanceConfig(dir); err == nil && cfg.FastSuspend {
			suspCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := RequestDaemonSuspend(suspCtx, haSock)
			cancel()
			if err == nil {
				return waitDaemonExit(dir, 10*time.Second)
			}
		}
	}

	stopCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	_ = RequestDaemonStop(stopCtx, haSock)
	cancel()
	if waitDaemonExit(dir, 12*time.Second) == nil {
		return nil
	}
	_ = syscall.Kill(pid, syscall.SIGTERM)
	if waitDaemonExit(dir, 5*time.Second) == nil {
		return nil
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	_ = os.Remove(filepath.Join(dir, HostAgentPID))
	_ = os.Remove(haSock)
	return nil
}

// Delete stops (cold) and removes an instance directory.
func (e *Engine) Delete(ctx context.Context, name string) error {
	prev := os.Getenv("LADYBOX_COLD_STOP")
	_ = os.Setenv("LADYBOX_COLD_STOP", "1")
	_ = e.Stop(ctx, name)
	if prev == "" {
		_ = os.Unsetenv("LADYBOX_COLD_STOP")
	} else {
		_ = os.Setenv("LADYBOX_COLD_STOP", prev)
	}
	return os.RemoveAll(filepath.Join(e.home, name))
}

var (
	termMakeRaw = term.MakeRaw
	termRestore = term.Restore
)

// Shell executes a command inside the running VM, preferring native AF_VSOCK PTY
// (port 9003 via ha.sock) when available and seamlessly falling back to OpenSSH.
func (e *Engine) Shell(ctx context.Context, name string, o ShellRequest) (int, error) {
	inst, err := e.Get(ctx, name)
	if err != nil {
		return 0, err
	}
	if inst.Status != "Running" {
		return 0, fmt.Errorf("VM %s is not running", name)
	}
	cfg, err := LoadInstanceConfig(inst.Dir)
	if err != nil {
		return 0, err
	}

	script := buildGuestShellScript(o.Workdir, o.Args)
	haSock := filepath.Join(inst.Dir, HostAgentSock)
	if code, handled, vsockErr := tryShellViaVsockPTY(ctx, haSock, cfg.WorkUser, script, o); handled {
		return code, vsockErr
	}

	sshCfg := filepath.Join(inst.Dir, SSHConfig)
	args := []string{"-F", sshCfg, "-o", "LogLevel=ERROR"}
	if isTerminalFile(o.Stdout) || (o.Interactive && isTerminalFile(o.Stdin)) {
		args = append(args, "-t")
	}
	if _, ok := os.LookupEnv("COLORTERM"); ok {
		args = append(args, "-o", "SendEnv=COLORTERM")
	}
	if inst.SSHLocalPort > 0 {
		args = append(args, "-p", strconv.Itoa(inst.SSHLocalPort))
	}
	args = append(args, cfg.WorkUser+"@127.0.0.1", "--", script)

	cmd := exec.CommandContext(ctx, "ssh", args...)
	env := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "LANG=") || strings.HasPrefix(entry, "LC_") {
			continue
		}
		env = append(env, entry)
	}
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = o.Stdin, o.Stdout, o.Stderr
	err = cmd.Run()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode(), nil
	}
	if err != nil {
		return 0, err
	}
	return 0, nil
}

func buildGuestShellScript(workdir string, args []string) string {
	cd := "true"
	if workdir != "" {
		cd = "cd " + shellescape.Quote(workdir) + " || exit 1"
	}
	script := cd + " ; exec \"$SHELL\" -l"
	if len(args) > 0 {
		q := make([]string, len(args))
		for i, a := range args {
			q[i] = shellescape.Quote(a)
		}
		script += " -c " + shellescape.Quote(strings.Join(q, " "))
	}
	return script
}

func shouldUseVsockPTY(o ShellRequest) bool {
	if o.Interactive {
		return true
	}
	if isTerminalFile(o.Stdout) && (o.Stdin == nil || isTerminalFile(o.Stdin)) {
		return true
	}
	return o.Stdin == nil && o.Stderr == nil
}

func terminalSizeFromShellIO(stdin io.Reader, stdout io.Writer) (cols, rows uint16, hasTTY bool) {
	for _, candidate := range []any{stdout, stdin} {
		f, ok := candidate.(*os.File)
		if !ok || !isatty.IsTerminal(f.Fd()) {
			continue
		}
		hasTTY = true
		if w, h, err := term.GetSize(int(f.Fd())); err == nil && w > 0 && h > 0 {
			return uint16(min(w, 65535)), uint16(min(h, 65535)), true
		}
	}
	return 0, 0, hasTTY
}

func tryShellViaVsockPTY(ctx context.Context, haSock, workUser, script string, o ShellRequest) (int, bool, error) {
	user := strings.TrimSpace(workUser)
	// Strictly refuse empty User so vsock PTY never drops into a root shell.
	if user == "" || !isSocketFile(haSock) || !shouldUseVsockPTY(o) {
		return 0, false, nil
	}
	if err := ctx.Err(); err != nil {
		return 0, true, err
	}

	cols, rows, hasTTY := terminalSizeFromShellIO(o.Stdin, o.Stdout)

	if stdinFile, ok := o.Stdin.(*os.File); ok && isatty.IsTerminal(stdinFile.Fd()) && (o.Interactive || isTerminalFile(o.Stdout)) {
		stdinFD := int(stdinFile.Fd())
		oldState, rawErr := termMakeRaw(stdinFD)
		if rawErr != nil {
			// Cannot safely switch stdin to raw mode; fall back to external ssh.
			return 0, false, nil
		}
		restored := false
		restoreTerm := func() {
			if !restored {
				restored = true
				_ = termRestore(stdinFD, oldState)
			}
		}
		defer restoreTerm()
	}

	var ptyEnv []string
	if termVal := strings.TrimSpace(os.Getenv("TERM")); termVal != "" {
		ptyEnv = append(ptyEnv, "TERM="+termVal)
	}
	if colorTerm, ok := os.LookupEnv("COLORTERM"); ok {
		ptyEnv = append(ptyEnv, "COLORTERM="+colorTerm)
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 2*time.Second)
	rawConn, dialErr := DialVsockViaHASock(dialCtx, haSock, VsockPortPTY)
	if dialErr != nil {
		dialCancel()
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		return 0, false, nil
	}
	ptyConn, hsErr := guestd.DialVsockPTY(dialCtx, rawConn, guestd.PTYStartRequest{
		User:    user,
		Workdir: o.Workdir,
		Command: []string{"/bin/sh", "-c", script},
		Env:     ptyEnv,
		Cols:    cols,
		Rows:    rows,
	})
	dialCancel()
	if hsErr != nil {
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		return 0, false, nil
	}
	defer ptyConn.Close()

	stopCtx := context.AfterFunc(ctx, func() {
		_ = ptyConn.Signal(int(syscall.SIGTERM))
		_ = ptyConn.Close()
	})
	defer stopCtx()

	if hasTTY {
		winchCh := make(chan os.Signal, 1)
		signal.Notify(winchCh, syscall.SIGWINCH)
		winchDone := make(chan struct{})
		defer func() {
			signal.Stop(winchCh)
			close(winchDone)
		}()
		go func() {
			for {
				select {
				case <-winchDone:
					return
				case <-winchCh:
					if c, r, _ := terminalSizeFromShellIO(o.Stdin, o.Stdout); c > 0 && r > 0 {
						_ = ptyConn.Resize(c, r)
					}
				}
			}
		}()
	}

	outWriter := o.Stdout
	if outWriter == nil {
		outWriter = io.Discard
	}
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		_, _ = io.Copy(outWriter, ptyConn)
	}()

	stopStdin := startShellStdinPump(ptyConn, o.Stdin)
	defer stopStdin()

	code, waitErr := ptyConn.Wait()
	stopStdin()
	select {
	case <-outDone:
	case <-time.After(250 * time.Millisecond):
	}
	_ = ptyConn.Close()
	<-outDone

	if waitErr != nil {
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		return 0, true, waitErr
	}
	return code, true, nil
}

// startShellStdinPump forwards stdin to dst and cleanly interrupts the read loop
// via a wakeup pipe + poll(2) when the remote PTY exits (preventing leaked stdin
// reader goroutines or macOS tty fdMu close deadlocks).
func startShellStdinPump(dst io.Writer, stdin io.Reader) func() {
	if stdin == nil {
		return func() {}
	}
	stdinFile, ok := stdin.(*os.File)
	if !ok {
		go func() {
			_, _ = io.Copy(dst, stdin)
		}()
		return func() {}
	}
	wakeR, wakeW, err := os.Pipe()
	if err != nil {
		go func() {
			_, _ = io.Copy(dst, stdin)
		}()
		return func() {}
	}

	stdinFD := int(stdinFile.Fd())
	wakeFD := int(wakeR.Fd())
	done := make(chan struct{})
	var stopOnce sync.Once

	go func() {
		defer close(done)
		defer wakeR.Close()
		buf := make([]byte, 32<<10)
		fds := []unix.PollFd{
			{Fd: int32(stdinFD), Events: unix.POLLIN},
			{Fd: int32(wakeFD), Events: unix.POLLIN},
		}
		for {
			fds[0].Revents = 0
			fds[1].Revents = 0
			nPoll, pollErr := unix.Poll(fds, -1)
			if pollErr != nil {
				if errors.Is(pollErr, syscall.EINTR) {
					continue
				}
				return
			}
			if nPoll <= 0 {
				continue
			}
			if fds[1].Revents != 0 {
				return
			}
			if fds[0].Revents&(unix.POLLIN|unix.POLLHUP|unix.POLLERR) != 0 {
				rn, rerr := syscall.Read(stdinFD, buf)
				if rn > 0 {
					if _, werr := dst.Write(buf[:rn]); werr != nil {
						return
					}
				}
				if rerr != nil {
					if errors.Is(rerr, syscall.EINTR) || errors.Is(rerr, syscall.EAGAIN) {
						continue
					}
					return
				}
				if rn == 0 {
					return
				}
			}
			if fds[0].Revents&unix.POLLNVAL != 0 {
				return
			}
		}
	}()

	return func() {
		stopOnce.Do(func() {
			_ = wakeW.Close()
			<-done
			runtime.KeepAlive(stdinFile)
		})
	}
}

const wsSessiondServiceUnit = `[Unit]
Description=Native Vsock Control Daemon
After=local-fs.target
Before=network.target ssh.service

[Service]
Type=simple
ExecStart=/usr/local/libexec/ws-sessiond --vsock-rpc 9001 --vsock-dial 9002 --vsock-hostbridge 18970 --vsock-pty 9003
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
`

// ensureGuestOptimizations runs asynchronously after VM boot to:
//  1. Deploy/update the embedded Linux arm64 ws-sessiond binary & systemd vsock service (--vsock-pty 9003)
//  2. Enable fstrim.timer, disable redundant cloud-init runs, register Rosetta binfmt
//  3. Extract /boot/vmlinuz-* + /boot/initrd.img-* + root PARTUUID into instDir/kernel/
//     via AF_VSOCK RPC (file.read_raw) when ws-sessiond is already running, falling back
//     to SSH only for first-boot bootstrap or legacy guests without ws-sessiond.
func (e *Engine) ensureGuestOptimizations(instDir string, cfg *InstanceConfig) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	haSock := filepath.Join(instDir, HostAgentSock)
	sshCfg := filepath.Join(instDir, SSHConfig)
	hasSSH := fileExists(sshCfg)

	var rpc *persistentVsockRPC
	if fileExists(haSock) || isSocketFile(haSock) {
		candidate := newPersistentVsockRPC(func(dialCtx context.Context) (net.Conn, error) {
			return DialVsockViaHASock(dialCtx, haSock, VsockPortRPC)
		})
		pingCtx, pingCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		if err := candidate.Call(pingCtx, "ping", nil, nil); err == nil {
			rpc = candidate
			defer rpc.Close()
		} else {
			_ = candidate.Close()
		}
		pingCancel()
	}
	if rpc == nil && !hasSSH {
		return
	}

	runGuestScript := func(script string) ([]byte, error) {
		if rpc != nil {
			var res guestd.ExecResult
			callCtx, callCancel := context.WithTimeout(ctx, 20*time.Second)
			err := rpc.Call(callCtx, "exec", guestd.ExecRequest{
				Script:     script,
				TimeoutSec: 20,
			}, &res)
			callCancel()
			if err == nil {
				if res.Code != 0 {
					return res.Stdout, fmt.Errorf("guest exec exited %d: %s", res.Code, strings.TrimSpace(string(res.Stderr)))
				}
				return res.Stdout, nil
			}
		}
		if !hasSSH {
			return nil, errors.New("guest ssh.config unavailable")
		}
		return exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", script).Output()
	}

	// 1. Deploy embedded ws-sessiond (arm64 Linux ELF) and ensure systemd unit includes --vsock-pty 9003.
	if bin, err := guestd.Binary("arm64"); err == nil && len(bin) > 0 {
		wantSum := sha256.Sum256(bin)
		wantHex := hex.EncodeToString(wantSum[:])
		checkScript := `printf '%s\n' "$(sha256sum /usr/local/libexec/ws-sessiond 2>/dev/null | awk '{print $1}')"
if grep -qF -- '--vsock-pty 9003' /etc/systemd/system/ws-sessiond.service 2>/dev/null; then
  printf 'pty-ok\n'
else
  printf 'pty-missing\n'
fi`
		out, _ := runGuestScript(checkScript)
		parts := strings.Split(strings.TrimSpace(string(out)), "\n")
		gotHex := ""
		ptyConfigured := false
		if len(parts) >= 1 {
			gotHex = strings.TrimSpace(parts[0])
		}
		if len(parts) >= 2 && strings.TrimSpace(parts[1]) == "pty-ok" {
			ptyConfigured = true
		}

		if gotHex != wantHex {
			if hasSSH {
				installScript := `set -eu
tmp=$(mktemp /tmp/.ws-sessiond.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chmod 0755 "$tmp"
sudo install -D -m 0755 "$tmp" /usr/local/libexec/ws-sessiond
sudo tee /etc/systemd/system/ws-sessiond.service >/dev/null <<'UNIT'
` + wsSessiondServiceUnit + `UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now ws-sessiond.service
sudo systemctl restart ws-sessiond.service
`
				upCmd := exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", installScript)
				upCmd.Stdin = bytes.NewReader(bin)
				if upCmd.Run() == nil {
					// Re-attach vsock RPC after upgrading ws-sessiond so subsequent steps use fast vsock + file.read_raw.
					if rpc == nil && isSocketFile(haSock) {
						candidate := newPersistentVsockRPC(func(dialCtx context.Context) (net.Conn, error) {
							return DialVsockViaHASock(dialCtx, haSock, VsockPortRPC)
						})
						if waitVsockRPCReady(ctx, candidate, 3*time.Second) {
							rpc = candidate
							defer rpc.Close()
						} else {
							_ = candidate.Close()
						}
					} else if rpc != nil {
						_ = waitVsockRPCReady(ctx, rpc, 3*time.Second)
					}
				}
			}
		} else if !ptyConfigured {
			unitUpdateScript := `set -eu
sudo tee /etc/systemd/system/ws-sessiond.service >/dev/null <<'UNIT'
` + wsSessiondServiceUnit + `UNIT
sudo systemctl daemon-reload
sudo systemctl enable ws-sessiond.service 2>/dev/null || true
sudo systemctl restart --no-block ws-sessiond.service
`
			_, _ = runGuestScript(unitUpdateScript)
			if rpc != nil {
				_ = waitVsockRPCReady(ctx, rpc, 3*time.Second)
			}
		}
	}

	// 2. Persist userdata/virtiofs/rosetta mounts into /etc/fstab (so legacy Lima-migrated
	// VMs mount cleanly without cloud-init), enable fstrim.timer & Rosetta binfmt_misc,
	// and only then disable slow cloud-init on future cold boots.
	var opt strings.Builder
	opt.WriteString("set -eu\n")
	opt.WriteString("sudo systemctl enable --now fstrim.timer 2>/dev/null || true\n")
	for _, diskName := range cfg.AdditionalDisks {
		label := "lima-" + diskName
		mnt := "/mnt/lima-" + diskName
		opt.WriteString(fmt.Sprintf(`if [ -b /dev/disk/by-label/%s ]; then
  sudo mkdir -p %s
  if ! grep -qF %s /etc/fstab 2>/dev/null; then
    printf 'LABEL=%s %s ext4 defaults,discard,noatime,nofail 0 2\n' | sudo tee -a /etc/fstab >/dev/null
  fi
  mountpoint -q %s || sudo mount %s 2>/dev/null || true
fi
`, shellescape.Quote(label), shellescape.Quote(mnt), shellescape.Quote(mnt), label, mnt, shellescape.Quote(mnt), shellescape.Quote(mnt)))
	}
	for _, m := range cfg.Mounts {
		if strings.TrimSpace(m.Location) == "" {
			continue
		}
		mp := m.MountPoint
		if mp == "" {
			mp = m.Location
		}
		tag := MountTag(m.Location, mp)
		opts := "ro,nofail"
		if m.Writable {
			opts = "rw,nofail"
		}
		opt.WriteString(fmt.Sprintf(`sudo mkdir -p %s
if ! grep -qF %s /etc/fstab 2>/dev/null; then
  printf '%s %s virtiofs %s 0 0\n' | sudo tee -a /etc/fstab >/dev/null
fi
mountpoint -q %s || sudo mount -t virtiofs -o %s %s %s 2>/dev/null || true
`, shellescape.Quote(mp), shellescape.Quote(tag), tag, mp, opts, shellescape.Quote(mp), opts, shellescape.Quote(tag), shellescape.Quote(mp)))
	}
	opt.WriteString(`sudo mkdir -p /mnt/rosetta
if ! grep -qF 'rosetta /mnt/rosetta' /etc/fstab 2>/dev/null; then
  printf 'rosetta /mnt/rosetta virtiofs ro,nofail 0 0\n' | sudo tee -a /etc/fstab >/dev/null
fi
if ! mountpoint -q /mnt/rosetta 2>/dev/null; then
  sudo mount -t virtiofs -o ro rosetta /mnt/rosetta 2>/dev/null || true
fi
if [ -x /mnt/rosetta/rosetta ]; then
  sudo mkdir -p /etc/binfmt.d
  sudo tee /etc/binfmt.d/rosetta.conf >/dev/null <<'BINFMT'
:rosetta:M::\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x3e\x00:\xff\xff\xff\xff\xff\xfe\xfe\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff:/mnt/rosetta/rosetta:OCF
BINFMT
  if [ -d /proc/sys/fs/binfmt_misc ] && [ ! -e /proc/sys/fs/binfmt_misc/rosetta ]; then
    cat /etc/binfmt.d/rosetta.conf | sudo tee /proc/sys/fs/binfmt_misc/register >/dev/null 2>&1 || true
  fi
fi
if [ -f /etc/systemd/system/ws-bind-userdata.service ]; then
  sudo systemctl enable ws-bind-userdata.service 2>/dev/null || true
fi
sudo mkdir -p /etc/cloud && sudo touch /etc/cloud/cloud-init.disabled 2>/dev/null || true
`)
	_, _ = runGuestScript(opt.String())

	// 3. Cache direct-boot kernel + initrd + root PARTUUID for future 2-3s VZLinuxBootLoader cold boots.
	if !cfg.DirectKernel {
		return
	}
	kDir := filepath.Join(instDir, KernelDir)
	metaPath := filepath.Join(kDir, KernelMetaFile)
	if _, err := loadVerifiedKernelMeta(metaPath, filepath.Join(kDir, KernelVmlinuz), filepath.Join(kDir, KernelInitrd)); err == nil {
		return
	}

	probeScript := `set -eu
kver=$(uname -r)
vml="/boot/vmlinuz-${kver}"
[ -r "$vml" ] || exit 1
root_src=$(findmnt -n -o SOURCE / | head -n1)
root_partuuid=$(blkid -s PARTUUID -o value "$root_src" 2>/dev/null || true)
root_uuid=$(blkid -s UUID -o value "$root_src" 2>/dev/null || true)
root_arg=""
if [ -n "$root_partuuid" ]; then root_arg="PARTUUID=${root_partuuid}"; elif [ -n "$root_uuid" ]; then root_arg="UUID=${root_uuid}"; else root_arg="$root_src"; fi
printf '%s\n%s\n' "$kver" "$root_arg"
`
	metaOut, err := runGuestScript(probeScript)
	if err != nil {
		return
	}
	lines := strings.Split(strings.TrimSpace(string(metaOut)), "\n")
	if len(lines) < 2 || lines[0] == "" || lines[1] == "" {
		return
	}
	kver, rootArg := strings.TrimSpace(lines[0]), strings.TrimSpace(lines[1])
	if err := os.MkdirAll(kDir, 0o700); err != nil {
		return
	}

	readGuestBootFile := func(guestPath string) ([]byte, error) {
		if rpc != nil {
			if data, rpcErr := readGuestFileRawViaRPC(ctx, rpc, guestPath); rpcErr == nil && len(data) > 0 {
				return data, nil
			}
		}
		if !hasSSH {
			return nil, errors.New("guest ssh.config unavailable")
		}
		b64Bytes, sshErr := exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1",
			fmt.Sprintf("sudo base64 %s", shellescape.Quote(guestPath))).Output()
		if sshErr != nil || len(b64Bytes) == 0 {
			if sshErr != nil {
				return nil, sshErr
			}
			return nil, errors.New("empty ssh base64 output")
		}
		return base64.StdEncoding.DecodeString(strings.ReplaceAll(string(b64Bytes), "\n", ""))
	}

	decodedVml, err := readGuestBootFile("/boot/vmlinuz-" + kver)
	if err != nil || len(decodedVml) < 1<<20 {
		return
	}
	if err := writeFileAtomic(filepath.Join(kDir, KernelVmlinuz), decodedVml, 0o600); err != nil {
		return
	}
	vmlHash := sha256.Sum256(decodedVml)

	var irdHashHex string
	if decodedIrd, irdErr := readGuestBootFile("/boot/initrd.img-" + kver); irdErr == nil && len(decodedIrd) > 100<<10 {
		if err := writeFileAtomic(filepath.Join(kDir, KernelInitrd), decodedIrd, 0o600); err == nil {
			h := sha256.Sum256(decodedIrd)
			irdHashHex = hex.EncodeToString(h[:])
		}
	}

	meta := BootKernelMeta{
		KernelVersion: kver,
		RootDevice:    rootArg,
		Cmdline:       fmt.Sprintf("root=%s rw console=hvc0 quiet", rootArg),
		VmlinuzSHA256: hex.EncodeToString(vmlHash[:]),
		InitrdSHA256:  irdHashHex,
		ExtractedAt:   time.Now().UTC(),
	}
	if raw, err := json.MarshalIndent(meta, "", "  "); err == nil {
		_ = writeFileAtomic(metaPath, raw, 0o600)
	}
}

const rawFileReadChunkBytes int64 = 16 << 20 // 16 MiB per RPC frame

// readGuestFileRawViaRPC streams an allowlisted guest file (such as /boot/vmlinuz-*)
// over AF_VSOCK RPC using "file.read_raw" with per-chunk SHA-256 verification.
func readGuestFileRawViaRPC(ctx context.Context, rpc *persistentVsockRPC, guestPath string) ([]byte, error) {
	if rpc == nil {
		return nil, errors.New("vsock rpc unavailable")
	}
	var out bytes.Buffer
	var offset int64
	for {
		var res guestd.FileReadRawResult
		req := guestd.FileReadRawRequest{
			Path:   guestPath,
			Offset: offset,
			Limit:  rawFileReadChunkBytes,
		}
		if err := rpc.Call(ctx, "file.read_raw", req, &res); err != nil {
			return nil, err
		}
		chunk, err := base64.StdEncoding.DecodeString(res.DataBase64)
		if err != nil {
			return nil, fmt.Errorf("decode file.read_raw chunk for %s: %w", guestPath, err)
		}
		if res.SHA256 != "" {
			sum := sha256.Sum256(chunk)
			if hex.EncodeToString(sum[:]) != res.SHA256 {
				return nil, fmt.Errorf("file.read_raw chunk sha256 mismatch for %s at offset %d", guestPath, offset)
			}
		}
		if out.Cap() == 0 && res.Size > 0 && res.Size <= 256<<20 {
			out.Grow(int(res.Size))
		}
		_, _ = out.Write(chunk)
		offset += int64(len(chunk))
		if res.EOF || len(chunk) == 0 {
			break
		}
	}
	return out.Bytes(), nil
}

func waitVsockRPCReady(ctx context.Context, rpc *persistentVsockRPC, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return false
		}
		pingCtx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
		err := rpc.Call(pingCtx, "ping", nil, nil)
		cancel()
		if err == nil {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(150 * time.Millisecond):
		}
	}
	return false
}

func writeFileAtomic(dst string, data []byte, perm os.FileMode) error {
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func isSocketFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && (info.Mode()&os.ModeSocket) != 0
}

func waitDaemonExit(dir string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		pid, _ := ReadPIDFile(filepath.Join(dir, HostAgentPID))
		if pid == 0 {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("timed out waiting for vz-hostagent exit")
}

func readLogTail(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return ""
	}
	start := info.Size() - maxBytes
	if start < 0 {
		start = 0
	}
	_, _ = f.Seek(start, io.SeekStart)
	data, _ := io.ReadAll(io.LimitReader(f, maxBytes))
	return strings.TrimSpace(string(data))
}

func isTerminalFile(v any) bool {
	f, ok := v.(*os.File)
	return ok && isatty.IsTerminal(f.Fd())
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func copyDirCoW(src, dst string) error {
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, ent := range entries {
		sp := filepath.Join(src, ent.Name())
		dp := filepath.Join(dst, ent.Name())
		if ent.IsDir() {
			if err := copyDirCoW(sp, dp); err != nil {
				return err
			}
			continue
		}
		if _, err := cowdisk.CloneDiskCoWOnly(sp, dp); err != nil {
			if err := copySparseFile(sp, dp); err != nil {
				return err
			}
		}
	}
	return nil
}
