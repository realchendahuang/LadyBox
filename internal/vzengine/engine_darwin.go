//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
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
	"github.com/sylvinus/agent-vm/internal/vmname"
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
		return st, nil //nolint:nilerr // Config load error is surfaced on st.ConfigErr with Broken status.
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

	// Clone root disk, vz-efi, and cached kernel files in a single batch with
	// APFS clonefile CoW + cross-volume sparse fallback and deduplicated directory syncs.
	clonePairs := [][2]string{
		{filepath.Join(srcInst.Dir, DiskFile), filepath.Join(dstDir, DiskFile)},
	}
	if efiSrc := filepath.Join(srcInst.Dir, VZEFI); fileExists(efiSrc) {
		clonePairs = append(clonePairs, [2]string{efiSrc, filepath.Join(dstDir, VZEFI)})
	}
	if kSrc := filepath.Join(srcInst.Dir, KernelDir); dirExists(kSrc) {
		kPairs, kErr := collectDirClonePairs(kSrc, filepath.Join(dstDir, KernelDir))
		if kErr == nil {
			clonePairs = append(clonePairs, kPairs...)
		}
	}
	if err := cowdisk.CloneFilesBatchContext(ctx, clonePairs); err != nil {
		return err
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
		if cageCfg, cErr := cage.Load(cagePath); cErr == nil {
			if cageCfg.Timezone != "" {
				cfg.Timezone = cageCfg.Timezone
			}
			if p := cageCfg.GuestProfile; p != nil {
				if p.Hostname != "" {
					identity.Hostname = p.Hostname
				}
				if cfg.WorkUser == "" {
					cfg.WorkUser = p.WorkUser()
				}
				if cfg.WorkHome == "" {
					cfg.WorkHome = p.WorkHomePath()
				}
				if cfg.BrowserUser == "" {
					cfg.BrowserUser = p.BrowserUser()
				}
				if cfg.BrowserHome == "" {
					cfg.BrowserHome = p.BrowserHomePath()
				}
			}
		} else if p, pErr := guestprofile.Load(filepath.Dir(cagePath)); pErr == nil && p != nil && p.Hostname != "" {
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
				return nil
			}
			// Also accept SSH readiness on first boot before ws-sessiond.service is installed
			// (while avoiding premature return when AF_VSOCK:9001 is actively bootstrapping).
			if !ds.Bootstrapping && ds.SSHLocalPort > 0 {
				if sshReady(ctx, ds.SSHLocalPort) {
					if log != nil {
						_, _ = fmt.Fprintf(log, "隔离环境已就绪（模式=%s, ssh=%d, rosetta=%v）\n", ds.BootMode, ds.SSHLocalPort, ds.RosettaActive)
					}
					return nil
				}
			}
		}
		time.Sleep(80 * time.Millisecond)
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

type coldStopContextKey struct{}

// WithColdStop marks ctx so Engine.Stop performs a clean ACPI shutdown (umounting
// guest filesystems cleanly) instead of FastSuspend memory snapshot freezing.
func WithColdStop(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, coldStopContextKey{}, true)
}

// IsColdStop reports whether ctx requests a cold shutdown bypassing FastSuspend.
func IsColdStop(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(coldStopContextKey{}).(bool)
	return v
}

// Stop stops a running VM. When FastSuspend is enabled on the instance and no
// force-cold-stop flag/context is set, Stop attempts a fast VZ suspend first and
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

	forceCold := IsColdStop(ctx) || os.Getenv("LADYBOX_COLD_STOP") == "1" || name == vmname.Template+"-building"
	if name == vmname.Template+"-building" {
		kCtx, kCancel := context.WithTimeout(ctx, 20*time.Second)
		_ = SyncKernelCache(kCtx, dir)
		kCancel()
	}

	// Support explicit cold shutdown (e.g. setup base-building, snapshot rollback,
	// or config rebuild); otherwise prefer fast VZ suspend when enabled.
	if !forceCold {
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
	_ = e.Stop(WithColdStop(ctx), name)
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
	if !isInteractiveShellRequest(o) && name != vmname.Template+"-building" {
		if code, handled, execErr := tryShellViaVsockExecV2(ctx, haSock, cfg.WorkUser, script, o); handled {
			return code, execErr
		}
	}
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

func isInteractiveShellRequest(o ShellRequest) bool {
	if o.Interactive {
		return true
	}
	return isTerminalFile(o.Stdout) && (o.Stdin == nil || isTerminalFile(o.Stdin))
}

func shouldUseVsockPTY(o ShellRequest) bool {
	if isInteractiveShellRequest(o) {
		return true
	}
	return o.Stdin == nil && o.Stderr == nil
}

const maxVsockShellStdinBytes = 512 << 10

func tryShellViaVsockExecV2(ctx context.Context, haSock, workUser, script string, o ShellRequest) (int, bool, error) {
	user := strings.TrimSpace(workUser)
	// Never invoke vsock exec with an empty User (prevents escalating to root).
	if user == "" || !isSocketFile(haSock) {
		return 0, false, nil
	}
	if o.Stdin != nil {
		// Streaming OS file descriptors (e.g. live pipe / terminal) stay on streaming transports.
		if _, isOSFile := o.Stdin.(*os.File); isOSFile {
			return 0, false, nil
		}
		if sized, ok := o.Stdin.(interface{ Len() int }); ok && sized.Len() > maxVsockShellStdinBytes {
			return 0, false, nil
		}
	}
	if err := ctx.Err(); err != nil {
		return 0, true, err
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 2*time.Second)
	rawConn, dialErr := DialVsockViaHASock(dialCtx, haSock, VsockPortRPC)
	dialCancel()
	if dialErr != nil {
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		return 0, false, nil
	}

	client := guestd.NewClient(rawConn, rawConn, rawConn)
	defer client.Close()

	pingCtx, pingCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	var pingRes guestd.PingResult
	pingErr := client.Call(pingCtx, "ping", nil, &pingRes)
	pingCancel()
	if pingErr != nil || !pingRes.HasCapability(guestd.CapExecV2) {
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		return 0, false, nil
	}

	var stdinBytes []byte
	var seeker io.Seeker
	var startOffset int64
	if o.Stdin != nil {
		if sk, ok := o.Stdin.(io.Seeker); ok {
			if pos, sErr := sk.Seek(0, io.SeekCurrent); sErr == nil {
				seeker = sk
				startOffset = pos
			}
		}
		buf, readErr := io.ReadAll(io.LimitReader(o.Stdin, maxVsockShellStdinBytes+1))
		if readErr != nil {
			if seeker != nil {
				_, _ = seeker.Seek(startOffset, io.SeekStart)
				return 0, false, nil
			}
			return 0, true, readErr
		}
		if len(buf) > maxVsockShellStdinBytes {
			if seeker != nil {
				_, _ = seeker.Seek(startOffset, io.SeekStart)
				return 0, false, nil
			}
			return 0, false, nil
		}
		stdinBytes = buf
	}

	var execEnv []string
	if colorTerm, ok := os.LookupEnv("COLORTERM"); ok {
		execEnv = append(execEnv, "COLORTERM="+colorTerm)
	}
	timeoutSec := 300
	if dl, hasDL := ctx.Deadline(); hasDL {
		rem := int(time.Until(dl).Seconds()) + 1
		if rem > 0 && rem < timeoutSec {
			timeoutSec = rem
		} else if rem > timeoutSec {
			timeoutSec = min(rem, 3600)
		}
	}

	var execRes guestd.ExecResult
	callErr := client.Call(ctx, "exec", guestd.ExecRequest{
		User:       user,
		Workdir:    o.Workdir,
		Cmd:        []string{"/bin/sh", "-c", script},
		Env:        execEnv,
		Stdin:      stdinBytes,
		TimeoutSec: timeoutSec,
		MaxStdout:  16 << 20,
		MaxStderr:  4 << 20,
	}, &execRes)
	if callErr != nil {
		if ctx.Err() != nil {
			return 0, true, ctx.Err()
		}
		if len(stdinBytes) == 0 {
			return 0, false, nil
		}
		if seeker != nil {
			if _, sErr := seeker.Seek(startOffset, io.SeekStart); sErr == nil {
				return 0, false, nil
			}
		}
		return 0, true, callErr
	}

	if o.Stdout != nil && len(execRes.Stdout) > 0 {
		if _, wErr := o.Stdout.Write(execRes.Stdout); wErr != nil {
			return execRes.Code, true, wErr
		}
	}
	if o.Stderr != nil && len(execRes.Stderr) > 0 {
		_, _ = o.Stderr.Write(execRes.Stderr)
	}
	return execRes.Code, true, nil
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

func collectDirClonePairs(src, dst string) ([][2]string, error) {
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return nil, err
	}
	var pairs [][2]string
	for _, ent := range entries {
		sp := filepath.Join(src, ent.Name())
		dp := filepath.Join(dst, ent.Name())
		if ent.IsDir() {
			sub, err := collectDirClonePairs(sp, dp)
			if err != nil {
				return nil, err
			}
			pairs = append(pairs, sub...)
			continue
		}
		if ent.Type().IsRegular() {
			pairs = append(pairs, [2]string{sp, dp})
		}
	}
	return pairs, nil
}
