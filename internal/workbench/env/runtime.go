package env

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"go.yaml.in/yaml/v3"
)

var (
	_ core.RuntimeContext         = (*Service)(nil)
	_ core.PreferencesProvider    = (*Service)(nil)
	_ core.GuestExecutor          = (*Service)(nil)
	_ core.StorageRecoveryChecker = (*Service)(nil)
	_ core.EnvLifecycle           = (*Service)(nil)
	_ core.JobLauncher            = (*Service)(nil)
)

// StartRequest represents POST /api/start payloads for configuring or starting the Debian 13 guest VM.
type StartRequest struct {
	GuestProfile *guestprofile.Options `json:"guest_profile,omitempty"`
	System       string                `json:"guest_system,omitempty"`
}

// Deps supplies dependencies injected by the root workbench facade.
type Deps struct {
	Profile             string
	ConfigPath          string
	AppUpdateConfigPath string
	Exe                 string
	Origin              string
	InstanceID          string
	Token               string
	DesktopEntry        bool
	ControlPublished    bool
	Identity            core.ControllerIdentity
	Store               *diagnostics.Store
	Logger              *slog.Logger
	Assets              core.EmbeddedAssets

	Events    core.EventPublisher
	Safety    core.SafetyController
	Proxy     core.ProxyGateController
	Browser   core.BrowserController
	Display   core.DisplayViewController
	Projects  core.ProjectResolver
	Terminals core.TerminalInspector
	Mobile    core.MobileCoordinator
	Auth      core.AuthProvider

	Shutdown func()
}

// Service owns workbench environment lifecycle, VM control, settings,
// storage recovery, appearance, diagnostics, resources, and background jobs.
type Service struct {
	deps Deps

	op                  sync.Mutex
	mu                  sync.Mutex
	safetyMu            sync.Mutex
	log                 *slog.Logger
	profile             string
	configPath          string
	appUpdateConfigPath string
	exe                 string
	origin              string
	instanceID          string
	token               string
	desktopEntry        bool
	controlPublished    bool
	identity            core.ControllerIdentity

	preferences          core.Preferences
	jobs                 jobManager
	ready                bool
	closing              bool
	guestManifest        *cage.GuestManifest
	guestUpdateRequired  bool
	guestUpdateError     string
	storageRecoveryError string
	clientWorkspace      string
	credentials          core.GuestCredentials

	localSecrets   localCredentials
	controlSession guestSession
	cache          *cacheMaintenance

	networkMonitorDone      chan struct{}
	projectOperationWaiters int
	lifeContext             context.Context
	lifeCancel              context.CancelFunc
	monitors                *errgroup.Group
	bgTasks                 errgroup.Group
	activityCount           int
	activityIdle            chan struct{}
	closeOnce               sync.Once
	closeErr                error
	shutdown                func()

	diagnosticMu     sync.Mutex
	diagnosticRateMu sync.Mutex
	diagnosticWindow time.Time
	diagnosticCount  int
}

// New constructs a Service from Deps with loaded or default preferences.
func New(deps Deps) *Service {
	log := deps.Logger
	if log == nil {
		log = core.NewDomainLogger(deps.Store, "workbench.env")
	}
	s := &Service{
		deps:                deps,
		log:                 log,
		profile:             deps.Profile,
		configPath:          deps.ConfigPath,
		appUpdateConfigPath: deps.AppUpdateConfigPath,
		exe:                 deps.Exe,
		origin:              deps.Origin,
		instanceID:          deps.InstanceID,
		token:               deps.Token,
		desktopEntry:        deps.DesktopEntry,
		controlPublished:    deps.ControlPublished,
		identity:            deps.Identity,
		shutdown:            deps.Shutdown,
		preferences: core.Preferences{
			Keyboard:        defaultKeyboard(),
			AutoTimezone:    true,
			BalancedDisplay: true,
		},
	}
	s.jobs = jobManager{
		store:    deps.Store,
		log:      log,
		onChange: s.publishStatus,
	}
	s.cache = &cacheMaintenance{execute: s.runCacheMaintenance}
	s.loadInitialPreferences()
	return s
}

func (s *Service) loadInitialPreferences() {
	if s.profile == "" {
		return
	}
	data, err := os.ReadFile(filepath.Join(s.profile, "workbench.json"))
	if err != nil {
		return
	}
	var saved core.Preferences
	// Preserve newer defaults when reading an older workbench.json missing them.
	saved.AutoTimezone = true
	saved.BalancedDisplay = false
	if json.Unmarshal(data, &saved) == nil {
		if saved.Keyboard == "" {
			saved.Keyboard = defaultKeyboard()
		}
		s.preferences = saved
	}
}

// SetInitialStorageError records an unrecovered storage state discovered during startup.
func (s *Service) SetInitialStorageError(err error) {
	if err == nil {
		return
	}
	s.mu.Lock()
	s.storageRecoveryError = err.Error()
	s.ready = false
	s.mu.Unlock()
}

// RegisterRoutes mounts all environment HTTP endpoints onto reg with OpenAPI metadata.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	api := reg.Group("/api")
	api.GET("/status", openapi.Operation{
		OperationID: "getStatus",
		Summary:     "Get workbench and environment runtime status",
		Tags:        []string{"status"},
		Response:    StatusResponse{},
	}, s.handleStatus)
	api.POST("/start", openapi.Operation{
		OperationID: "startEnvironment",
		Summary:     "Start or install the Debian 13 guest environment",
		Tags:        []string{"lifecycle"},
		Request:     StartRequest{},
		Response:    core.Job{},
	}, s.handleStart)
	api.POST("/stop", openapi.Operation{
		OperationID: "stopEnvironment",
		Summary:     "Stop the running guest environment",
		Tags:        []string{"lifecycle"},
		Response:    core.Job{},
	}, s.handleStop)

	s.registerSettingsRoutes(api)
	s.registerAboutRoutes(api)
	s.registerAppearanceRoutes(api)
	s.registerDiagnosticsRoutes(api)
	s.registerInitializationRoutes(api)
	s.registerVersionsRoutes(api)
	s.registerGuestProfileRoutes(api)
	s.registerCacheMaintenanceRoutes(api)
	s.registerStorageRoutes(api)
	s.registerResourceRoutes(api)
}

// RuntimeContext implementation.
func (s *Service) Profile() string             { return s.profile }
func (s *Service) ConfigPath() string          { return s.configPath }
func (s *Service) Exe() string                 { return s.exe }
func (s *Service) Origin() string              { return s.origin }
func (s *Service) InstanceID() string          { return s.instanceID }
func (s *Service) IsDesktopEntry() bool        { return s.desktopEntry }
func (s *Service) OpLocker() core.TryLocker    { return &s.op }
func (s *Service) OpTryLock() bool             { return s.op.TryLock() }
func (s *Service) OpUnlock()                   { s.op.Unlock() }
func (s *Service) SafetyLocker() sync.Locker   { return &s.safetyMu }
func (s *Service) DesktopKey() ([]byte, error) { return s.localSecrets.desktopKey(s.profile) }
func (s *Service) Shutdown() {
	if s.shutdown != nil {
		s.shutdown()
	}
}
func (s *Service) IsReady() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.ready }
func (s *Service) SetReady(ready bool) {
	s.mu.Lock()
	s.ready = ready
	s.mu.Unlock()
	s.publishStatus()
}
func (s *Service) SetOrigin(origin string) { s.mu.Lock(); s.origin = origin; s.mu.Unlock() }
func (s *Service) SetExe(exe string)       { s.mu.Lock(); s.exe = exe; s.mu.Unlock() }
func (s *Service) SetIdentity(id core.ControllerIdentity) {
	s.mu.Lock()
	s.identity = id
	s.mu.Unlock()
}
func (s *Service) SetProfilePaths(profile, configPath, exe string) {
	s.mu.Lock()
	s.profile = profile
	s.configPath = configPath
	s.exe = exe
	s.mu.Unlock()
}
func (s *Service) SetPreferences(p core.Preferences) { s.mu.Lock(); s.preferences = p; s.mu.Unlock() }
func (s *Service) SetCredentials(c core.GuestCredentials) {
	s.mu.Lock()
	s.credentials = c
	s.mu.Unlock()
}
func (s *Service) SetDesktopEntry(entry bool) { s.mu.Lock(); s.desktopEntry = entry; s.mu.Unlock() }
func (s *Service) LifeCancel() {
	s.mu.Lock()
	cancel := s.lifeCancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}
func (s *Service) IsClosing() bool         { s.mu.Lock(); defer s.mu.Unlock(); return s.closing }
func (s *Service) SetClosing(closing bool) { s.mu.Lock(); s.closing = closing; s.mu.Unlock() }
func (s *Service) IsGuestUpdateRequired() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.guestUpdateRequired
}
func (s *Service) GuestUpdateRequired() bool { return s.IsGuestUpdateRequired() }
func (s *Service) GuestCredentials() core.GuestCredentials {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.credentials
}
func (s *Service) Credentials() core.GuestCredentials { return s.GuestCredentials() }
func (s *Service) ToolsNetworkAllowed() bool          { s.mu.Lock(); defer s.mu.Unlock(); return !s.closing }
func (s *Service) StorageRecoveryRequired() bool      { return s.StorageRecoveryStatus().Required }
func (s *Service) NetworkMonitorDone() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.networkMonitorDone
}
func (s *Service) IncProjectOperationWaiters() {
	s.mu.Lock()
	s.projectOperationWaiters++
	s.mu.Unlock()
}
func (s *Service) DecProjectOperationWaiters() {
	s.mu.Lock()
	s.projectOperationWaiters--
	s.mu.Unlock()
}
func (s *Service) LockProjectOperation(ctx context.Context) bool {
	lifetime := s.LifetimeContext()
	if ctx.Err() != nil || lifetime.Err() != nil {
		return false
	}
	s.mu.Lock()
	if s.op.TryLock() {
		s.mu.Unlock()
		if ctx.Err() != nil || lifetime.Err() != nil {
			s.op.Unlock()
			return false
		}
		return true
	}
	done := s.networkMonitorDone
	if done == nil || !s.ready || s.closing || s.Busy() {
		s.mu.Unlock()
		return false
	}
	s.projectOperationWaiters++
	s.mu.Unlock()
	defer s.DecProjectOperationWaiters()

	const projectNetworkWait = 15 * time.Second
	const projectOperationRetry = 10 * time.Millisecond
	wait, cancel := context.WithTimeout(ctx, projectNetworkWait)
	defer cancel()
	select {
	case <-wait.Done():
		return false
	case <-lifetime.Done():
		return false
	case <-done:
	}
	retry := time.NewTicker(projectOperationRetry)
	defer retry.Stop()
	for {
		if wait.Err() != nil || lifetime.Err() != nil {
			return false
		}
		s.mu.Lock()
		eligible := s.ready && !s.closing && !s.Busy()
		acquired := eligible && s.op.TryLock()
		s.mu.Unlock()
		if !eligible {
			return false
		}
		if acquired {
			if wait.Err() != nil || lifetime.Err() != nil {
				s.op.Unlock()
				return false
			}
			return true
		}
		select {
		case <-wait.Done():
			return false
		case <-lifetime.Done():
			return false
		case <-retry.C:
		}
	}
}

func (s *Service) hasTrustedView(c *gin.Context) bool {
	return s.deps.Auth != nil && s.deps.Auth.HasTrustedView(c)
}

func (s *Service) projectPaths() ([]string, error) {
	if s.deps.Projects == nil {
		return []string{}, nil
	}
	return s.deps.Projects.ProjectPaths()
}

func (s *Service) projectGroups() ([]core.ProjectGroup, error) {
	if s.deps.Projects == nil {
		return []core.ProjectGroup{}, nil
	}
	return s.deps.Projects.ProjectGroups()
}

func (s *Service) safetySnapshot() core.SafetySnapshot {
	if s.deps.Safety == nil {
		return core.SafetySnapshot{}
	}
	return s.deps.Safety.SafetySnapshot()
}

func (s *Service) closeProxyGate(reason string) error {
	if s.deps.Proxy == nil {
		return nil
	}
	return s.deps.Proxy.CloseProxyGate(reason)
}

func (s *Service) EnvironmentDir() string { return core.EnvironmentWorkspace(s.profile) }

func (s *Service) SSHTarget() string {
	return "lima-" + cage.InstanceName(s.profile, s.EnvironmentDir())
}

func (s *Service) environmentPrepared() bool {
	_, err := os.Stat(filepath.Join(s.profile, "state", ".agent-vm-base-version"))
	return err == nil
}

// SSHCommand constructs an isolated OpenSSH command with port forwarding disabled.
func (s *Service) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return s.sshCommandOptions(ctx, false, args...)
}

// SSHCommandWithForwarding constructs an OpenSSH command preserving explicit forwarding flags.
func (s *Service) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return s.sshCommandOptions(ctx, true, args...)
}

func (s *Service) sshCommandOptions(ctx context.Context, maintenance bool, args ...string) *exec.Cmd {
	cfg := filepath.Join(s.InstanceDir(), "ssh.config")
	base := []string{"-q", "-e", "none", "-F", cfg, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "PermitLocalCommand=no", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ConnectTimeout=3", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ForwardAgent=no", "-o", "IdentityAgent=none", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "ControlPath=none"}
	if maintenance {
		for index, value := range base {
			if value == "ClearAllForwardings=yes" {
				base[index] = "ClearAllForwardings=no"
			}
		}
	}
	base = append(base, args...)
	cmd := exec.CommandContext(ctx, core.SSHExecutable(), base...)
	cmd.Env = core.SSHEnvironment()
	host.HideCommandWindow(cmd)
	return cmd
}

// Guest runs a bash control script inside the running VM/guest.
func (s *Service) Guest(ctx context.Context, script string) ([]byte, error) {
	return s.GuestControl(ctx, script, "")
}

// GuestControl runs a bash control script with optional bounded stderr diagnostics logging.
func (s *Service) GuestControl(ctx context.Context, script, diagnosticSource string) ([]byte, error) {
	// SSH enters the user's default shell. Run control scripts in Bash so
	// zsh initialization cannot change their redirection or error behavior.
	command := "exec /bin/bash --noprofile --norc -c " + shellescape.Quote(script)
	cmd := s.SSHCommand(ctx, "-T", s.SSHTarget(), "--", command)
	var stderr core.FileControlStderr
	if diagnosticSource != "" {
		cmd.Stderr = &stderr
		defer func() {
			if out := stderr.String(); out != "" {
				_ = s.store().Record("warn", diagnosticSource, "guest control stderr: "+out)
			}
		}()
	}
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	data, readErr := io.ReadAll(io.LimitReader(pipe, (64<<10)+1))
	if readErr != nil || len(data) > 64<<10 {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("guest control response exceeded its limit")
	}
	if err = cmd.Wait(); err != nil {
		return nil, err
	}
	return data, nil
}

// InspectVMLayout checks whether the guest VM enforces isolated filesystem shares and network isolation.
func (s *Service) InspectVMLayout() (bool, bool) {
	workspace, err := core.ValidateWorkspace(s.EnvironmentDir(), s.profile)
	if err != nil {
		return false, false
	}
	data, err := os.ReadFile(filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, workspace), "lima.yaml"))
	if err != nil {
		return false, false
	}
	var spec struct {
		Mounts []struct {
			Location   string `yaml:"location"`
			MountPoint string `yaml:"mountPoint"`
			Writable   bool   `yaml:"writable"`
			SSHFS      struct {
				Driver string `yaml:"sftpDriver"`
			} `yaml:"sshfs"`
		} `yaml:"mounts"`
		Networks  []any  `yaml:"networks"`
		MountType string `yaml:"mountType"`
	}
	if yaml.Unmarshal(data, &spec) != nil {
		return false, false
	}
	netConfined := len(spec.Networks) == 0
	if len(spec.Mounts) == 0 {
		return false, netConfined
	}
	if spec.MountType == "reverse-sshfs" {
		m := spec.Mounts[0]
		shares := len(spec.Mounts) == 1 && hostPathsMatch(m.Location, workspace) && guestPathsMatch(m.MountPoint, workspace) && m.Writable && m.SSHFS.Driver == "builtin"
		return shares, netConfined
	}
	if spec.MountType != "virtiofs" {
		return false, netConfined
	}
	primary := spec.Mounts[0]
	if !hostPathsMatch(primary.Location, workspace) || !guestPathsMatch(primary.MountPoint, workspace) || !primary.Writable {
		return false, netConfined
	}
	allowed := s.authorizedProjectLocations()
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(s.profile); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	seenLoc := map[string]struct{}{paths.Host(primary.Location): {}}
	seenMP := map[string]struct{}{primary.MountPoint: {}}
	for _, m := range spec.Mounts[1:] {
		if m.Location == "" || m.MountPoint == "" || !m.Writable {
			return false, netConfined
		}
		normLoc := paths.Host(m.Location)
		if _, dup := seenLoc[normLoc]; dup {
			return false, netConfined
		}
		if _, dup := seenMP[m.MountPoint]; dup {
			return false, netConfined
		}
		if !matchAuthorizedProjectMount(m.Location, m.MountPoint, workHome, allowed) {
			return false, netConfined
		}
		seenLoc[normLoc] = struct{}{}
		seenMP[m.MountPoint] = struct{}{}
	}
	return true, netConfined
}

func (s *Service) authorizedProjectLocations() []string {
	if s.deps.Projects != nil {
		if list, err := s.deps.Projects.ProjectPaths(); err == nil {
			return list
		}
	}
	var saved struct {
		Paths []string `json:"paths"`
	}
	if b, err := os.ReadFile(filepath.Join(s.profile, "projects.json")); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	list := append([]string(nil), saved.Paths...)
	if ws := s.GetPreferences().Workspace; ws != "" {
		list = append(list, ws)
	}
	return list
}

func resolvePathPair(raw string) (string, string) {
	norm := paths.Host(raw)
	if resolved, err := paths.Resolve(raw); err == nil && resolved != "" {
		return norm, paths.Host(resolved)
	}
	return norm, ""
}

func hostPathsMatch(a, b string) bool {
	na, ra := resolvePathPair(a)
	nb, rb := resolvePathPair(b)
	if paths.Equal(na, nb) {
		return true
	}
	if ra != "" && paths.Equal(ra, nb) {
		return true
	}
	if rb != "" && paths.Equal(na, rb) {
		return true
	}
	return ra != "" && rb != "" && paths.Equal(ra, rb)
}

func guestPathsMatch(mountPoint, workspace string) bool {
	if mountPoint == core.GuestPath(workspace) {
		return true
	}
	if resolved, err := paths.Resolve(workspace); err == nil && resolved != "" {
		return mountPoint == core.GuestPath(resolved)
	}
	return false
}

func matchAuthorizedProjectMount(location, mountPoint, workHome string, allowed []string) bool {
	if home, err := os.UserHomeDir(); err == nil && home != "" && hostPathsMatch(location, home) {
		return false
	}
	normLoc := paths.Host(location)
	if filepath.Dir(normLoc) == normLoc {
		return false
	}
	for _, candidate := range allowed {
		if strings.TrimSpace(candidate) == "" || !hostPathsMatch(location, candidate) {
			continue
		}
		if mountPoint == guestprofile.LinuxProjectPath(workHome, normLoc) {
			return true
		}
		_, rc := resolvePathPair(candidate)
		if mountPoint == guestprofile.LinuxProjectPath(workHome, paths.Host(candidate)) ||
			(rc != "" && mountPoint == guestprofile.LinuxProjectPath(workHome, rc)) {
			return true
		}
	}
	return false
}

// Attach connects or refreshes host-side credentials, guest browser health, and shares.
func (s *Service) Attach() error {
	if err := s.RequireStorageReady(); err != nil {
		return err
	}
	if s.deps.Projects != nil {
		if err := s.deps.Projects.RequireCurrentLinuxTransferMount(); err != nil {
			return err
		}
	}
	ctx, cancel := s.ControlContext()
	defer cancel()
	if !s.IsVMRunning() {
		return errors.New("环境尚未启动")
	}
	b, err := s.Guest(ctx, guestConnectionSnapshot)
	if err != nil {
		return errors.New("环境尚未准备好")
	}
	credentials, manifest, err := parseGuestConnection(b)
	s.mu.Lock()
	s.guestManifest = manifest
	s.guestUpdateRequired = errors.Is(err, core.ErrGuestUpdateRequired)
	s.guestUpdateError = ""
	if err != nil {
		s.ready = false
		s.guestUpdateError = err.Error()
	}
	s.mu.Unlock()
	if err != nil {
		if errors.Is(err, core.ErrGuestUpdateRequired) {
			_ = s.closeProxyGate("环境组件需要更新，外网保持关闭")
		}
		s.publishStatus()
		return err
	}
	if s.deps.Browser != nil {
		// Store credentials before invoking BrowserController which reads Credentials().Token.
		s.mu.Lock()
		s.credentials = credentials
		home := s.preferences.EffectiveBrowserHomeURL()
		s.mu.Unlock()
		if _, err = s.deps.Browser.Audit(ctx); err != nil {
			s.SetReady(false)
			return err
		}
		if err = s.deps.Browser.SetBrowserHome(ctx, home); err != nil {
			s.SetReady(false)
			return err
		}
	} else {
		s.mu.Lock()
		s.credentials = credentials
		s.mu.Unlock()
	}
	s.mu.Lock()
	s.credentials = credentials
	s.ready = true
	s.mu.Unlock()
	if s.deps.Projects != nil {
		s.deps.Projects.RestoreProjectShares()
	}
	if s.deps.Terminals != nil {
		s.deps.Terminals.RestorePersistedTerminals(ctx)
	}
	if s.deps.Display != nil {
		s.deps.Display.BackgroundBrowserViews()
	}
	s.publishStatus()
	return nil
}

func (s *Service) monitor(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	skipped := 0
	for ctx.Err() == nil {
		timing := s.startMonitorTiming()
		if s.op.TryLock() {
			skipped = 0
			if !s.Busy() {
				s.mu.Lock()
				ready := s.ready
				s.mu.Unlock()
				if !ready {
					_ = s.Attach()
				} else if s.deps.Browser != nil {
					checkCtx, cancel := s.ControlContext()
					_, err := s.deps.Browser.Audit(checkCtx)
					cancel()
					if err != nil {
						s.SetReady(false)
					}
				}
				timing.stage("environment_health")
			} else {
				timing.result = "job_running"
			}
			s.op.Unlock()
		} else {
			skipped++
			timing.result = "operation_lock_busy"
		}
		timing.stages = append(timing.stages, fmt.Sprintf("consecutive_lock_skips=%d", skipped))
		s.recordMonitorTiming("environment", timing)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) runCage(args ...string) error {
	if len(args) > 0 && args[0] == "up" && s.deps.Projects != nil {
		if err := s.deps.Projects.RequireCurrentLinuxTransferMount(); err != nil {
			return err
		}
	}
	ctx := s.OperationContext()
	// Setup and startup can both install dependencies. Downloads own their
	// inactivity timeouts; the operation context still permits an explicit stop.
	if len(args) != 1 || (args[0] != "setup" && args[0] != "up") {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 30*time.Minute)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, s.exe, args...)
	host.HideCommandWindow(cmd)
	cmd.Dir = s.EnvironmentDir()
	if cmd.Dir == "" {
		cmd.Dir = s.profile
	} else if len(args) > 0 && args[0] == "stop" {
		if info, err := os.Stat(cmd.Dir); err != nil || !info.IsDir() {
			cmd.Dir = s.profile
		}
	}
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath)
	execution := s.jobs.execution()
	if len(args) == 1 && args[0] == "setup" {
		cmd.Env = append(cmd.Env, "CAGE_SETUP_PROGRESS=1")
	}
	cmd.Env = append(cmd.Env, cage.JobEnv+"="+execution.id)
	cmd.Stdout, cmd.Stderr = execution, execution
	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return context.Canceled
		}
		action := map[string]string{"setup": "准备 Linux 环境", "up": "启动环境", "down": "停止环境", "stop": "停止环境"}[args[0]]
		if action == "" {
			action = "执行环境操作"
		}
		snap := s.jobs.snapshot()
		if p := snap.SetupProgress; p != nil && p.Label != "" {
			action = strings.TrimPrefix(p.Label, "正在")
		}
		// CLI failures can include the original QEMU stderr before a generic footer.
		for _, line := range strings.Split(snap.Log, "\n") {
			if _, reason, ok := strings.Cut(line, "Error: QEMU 启动失败："); ok {
				return fmt.Errorf("%s失败：虚拟机未能启动。QEMU 启动失败：%s。请查看操作详情；仍无法启动时，在设置中导出诊断包。", action, reason)
			}
		}
		if packageErr := packageInstallFailure(s.log, action, errors.Join(ctx.Err(), err), snap.Log); packageErr != nil {
			return packageErr
		}
		s.log.Error("environment operation failed", slog.String("source", "environment-operation"), slog.String("operation", args[0]), slog.Any("error", err), slog.Any("context_error", ctx.Err()))
		return core.ExecutionFailure(action, errors.Join(ctx.Err(), err), snap.Log)
	}
	return nil
}

// StartEnvironment starts the configured guest environment, optionally syncing timezone/locale.
func (s *Service) StartEnvironment(syncTimezone bool) error {
	if s.deps.Display != nil {
		s.deps.Display.ResetBrowserViews()
	}
	s.controlSession.close()
	if err := s.RequireStorageReady(); err != nil {
		return err
	}
	if s.deps.Projects != nil {
		if err := s.deps.Projects.RequireCurrentLinuxTransferMount(); err != nil {
			return err
		}
	}
	if _, err := core.ValidateWorkspace(s.EnvironmentDir(), s.profile); err != nil {
		return err
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	if err = cfg.RequireManagedProxy(s.profile); err != nil {
		_ = s.closeProxyGate(err.Error())
		return err
	}
	if s.deps.Proxy != nil {
		p, e := managedproxy.Load(s.profile)
		if e != nil {
			return e
		}
		if p.Selected == "" || p.Endpoint() != cfg.ProxyURL || p.Revision != cfg.ProxyRevision {
			return errors.New("内置代理配置未应用，请重新选择节点")
		}
		name, e := s.deps.Proxy.PhysicalProxyInterface(s.OperationContext())
		if e != nil {
			_ = s.closeProxyGate(e.Error())
			return e
		}
		bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(s.profile), "config.yaml"))
		if bound != name || !managedproxy.Running(s.OperationContext(), s.profile, p) {
			if e = s.deps.Proxy.ActivateProxy(p, cfg); e != nil {
				return e
			}
			cfg, e = core.LoadConfig(s.configPath)
			if e != nil {
				return e
			}
		}
	}

	attachErr := s.Attach()
	if errors.Is(attachErr, core.ErrGuestUpdateRequired) {
		return s.synchronizeEnvironment()
	}
	if attachErr == nil && s.deps.Safety != nil {
		client, gateErr := s.deps.Safety.GateClient()
		if gateErr == nil {
			state, e := client.Status(context.Background())
			if e == nil {
				if state.Mode == cage.GateOpen && state.Report != nil && state.Report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()) == nil {
					s.deps.Safety.PublishGate(state)
					return nil
				}
				return s.deps.Safety.CheckNetworkIfWanted()
			}
		}
		s.SetMessage("正在重启环境以加载 VM 外网络门槛…")
		if err := s.StopEnvironment(); err != nil {
			return err
		}
	}
	s.mu.Lock()
	preferences := s.preferences
	auto := preferences.AutoTimezone
	s.mu.Unlock()
	s.SetMessage("正在验证代理出口…")
	var loc core.Location
	var probeErr error
	if s.deps.Proxy != nil {
		loc, probeErr = s.deps.Proxy.ProbeLocation(s.OperationContext(), cfg)
	}
	if s.OperationContext().Err() != nil {
		return s.OperationContext().Err()
	}
	if s.deps.Safety != nil {
		if err := s.deps.Safety.FinishLocationProbe(cfg, loc, probeErr); err != nil {
			return err
		}
	}
	if probeErr != nil && !s.environmentPrepared() {
		return probeErr
	}
	if cfg.ExitPolicy.NeedsBinding() && loc.IP != "" && !s.IsVMRunning() {
		bound := cfg.ExitPolicy.BindMissing(exitLocation(loc))
		if bound != cfg.ExitPolicy && s.deps.Proxy != nil {
			cfg.ExitPolicy = bound
			if err = s.deps.Proxy.SaveExitPolicyConfig(cfg); err != nil {
				return err
			}
		}
	}
	if auto && syncTimezone && !s.IsVMRunning() && probeErr == nil {
		observed := exitLocation(loc)
		within, _ := cfg.ExitPolicy.Evaluate(loc.IP, &observed)
		updated := cfg
		if within == cage.CheckPassed && s.deps.Proxy != nil {
			updated = s.deps.Proxy.AutoRegionSettings(cfg, preferences, loc)
		}
		if updated != cfg {
			s.SetMessage("正在应用出口所在地的时区建议…")
			if err = s.StopEnvironment(); err != nil {
				return err
			}
			cfg = updated
			if err = core.WritePrivate(s.configPath, cfg); err != nil {
				return err
			}
		}
	} else if probeErr != nil {
		s.SetMessage("代理出口无法通过检查，正在启动离线环境…")
	}
	if _, err = os.Stat(filepath.Join(s.profile, "state", ".agent-vm-base-version")); os.IsNotExist(err) {
		s.SetMessage("首次准备 Linux 环境与开发工具，可能需要数分钟…")
		job := s.jobs.execution()
		job.setSetupProgress(&SetupProgress{Phase: "image", System: "debian-13", Label: "正在准备 Debian 13 镜像"})
		if err = s.runCage("setup"); err != nil {
			return err
		}
		job.setSetupProgress(&SetupProgress{Phase: "services", Label: "正在启动浏览器"})
		defer job.setSetupProgress(nil)
	}
	s.SetMessage("正在启动浏览器与共享文件…")
	if err = s.runCage("up"); err != nil {
		return err
	}
	for range 8 {
		if s.OperationContext().Err() != nil {
			return s.OperationContext().Err()
		}
		if err = s.Attach(); err == nil {
			if s.deps.Safety != nil {
				return s.deps.Safety.CheckNetworkIfWanted()
			}
			return nil
		}
		time.Sleep(time.Second)
	}
	return errors.New("环境已启动，但浏览器连接尚未就绪。请重试连接或查看操作详情。")
}

// StopEnvironment stops the running guest environment cleanly.
func (s *Service) StopEnvironment() (returned error) {
	explicitStop := s.jobs.snapshot().Kind == "stop"
	defer func() {
		if explicitStop && returned == nil {
			returned = managedproxy.Stop(s.profile)
		}
		s.publishStatus()
	}()
	s.SetMessage("正在停止 Cage 环境…")
	if (explicitStop || s.jobs.snapshot().Kind == "storage") && cage.InstanceJobID(filepath.Join(s.profile, "state"), "base-building") != "" {
		if err := s.runCage("stop", "--keep-proxy", "base-building"); err != nil {
			return err
		}
	}
	if s.deps.Safety != nil {
		if client, err := s.deps.Safety.GateClient(); err == nil {
			if state, e := client.Close(context.Background(), "环境正在停止"); e == nil {
				s.deps.Safety.PublishGate(state)
			}
		}
		s.deps.Safety.SetMonitorError("")
	}
	s.mu.Lock()
	s.ready = false
	s.credentials = core.GuestCredentials{}
	s.guestManifest = nil
	s.guestUpdateRequired = false
	s.guestUpdateError = ""
	s.mu.Unlock()
	if s.deps.Terminals != nil {
		s.deps.Terminals.CloseAll()
	}
	if s.deps.Mobile != nil {
		s.deps.Mobile.StopAllTurns()
	}
	if s.deps.Projects != nil {
		s.deps.Projects.CloseProjectShares()
	}
	if _, err := os.Stat(filepath.Join(s.InstanceDir(), "lima.yaml")); os.IsNotExist(err) {
		return nil
	}
	// Internal restarts keep the already validated core alive. Explicit stop
	// releases it above only after the environment has stopped successfully.
	return s.runCage("stop", "--keep-proxy")
}

// Apply persists validated settings and optionally restarts/rechecks the environment.
func (s *Service) Apply(v core.SavedProfile, validate bool) error {
	old, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	// Network endpoints are generated by the node manager, including restore.
	v.Config.ProxyURL, v.Config.ProxyRevision = old.ProxyURL, old.ProxyRevision
	s.mu.Lock()
	oldPrefs := s.preferences
	wasReady := vmAlive(s.profile, s.EnvironmentDir())
	s.mu.Unlock()
	var resumeVersion uint64
	if s.deps.Safety != nil {
		resumeVersion = s.deps.Safety.PauseVersion()
	}
	if execution := s.jobs.execution(); execution.id != "" {
		resumeVersion = execution.pauseVersion
	}
	changed := old != v.Config || oldPrefs.AutoTimezone != v.Preferences.AutoTimezone
	if changed && validate && old.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
		s.SetMessage("正在验证新出口，现有环境保持运行…")
		loc, e := s.deps.Proxy.ProbeLocation(s.OperationContext(), v.Config)
		if s.deps.Safety != nil {
			if err := s.deps.Safety.FinishLocationProbe(v.Config, loc, e); err != nil {
				return err
			}
		}
		if e != nil {
			if v.Preferences.AutoTimezone || loc.IP == "" {
				return e
			}
		} else {
			v.Config = s.deps.Proxy.AutoRegionSettings(v.Config, v.Preferences, loc)
		}
		v.Config.ExitPolicy = v.Config.ExitPolicy.BindMissing(exitLocation(loc))
		observed := exitLocation(loc)
		if result, message := v.Config.ExitPolicy.Evaluate(loc.IP, &observed); result != cage.CheckPassed {
			if result == cage.CheckUnknown && e != nil && !v.Preferences.AutoTimezone {
				return errors.New("时区已选择手动设置，但所有出口仍须确认国家或地区。请重试位置检测或切换节点；静态 IP 和不限地区不能跳过大陆出口检查，原配置保持不变")
			}
			return errors.New(message)
		}
	}
	if changed {
		if s.deps.Safety != nil {
			if err := s.deps.Safety.ResumeNetworkIntentAt(resumeVersion); err != nil {
				return err
			}
		}
		if s.OperationContext().Err() != nil {
			return s.OperationContext().Err()
		}
		if err = core.WritePrivate(filepath.Join(s.profile, "previous-profile.json"), core.SavedProfile{Config: old, Preferences: oldPrefs}); err != nil {
			return err
		}
		if err = s.StopEnvironment(); err != nil {
			return err
		}
	}
	// A project is a live directory grant in the same VM, never a lifecycle change.
	if v.Preferences.Workspace != "" && s.IsVMRunning() && s.deps.Projects != nil {
		s.SetMessage("正在连接项目文件夹…")
		if _, err = s.deps.Projects.ConnectProject(v.Preferences.Workspace, true); err != nil {
			return err
		}
	}
	if v.Config.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
		err = s.deps.Proxy.SaveExitPolicyConfig(v.Config)
	} else {
		err = core.WritePrivate(s.configPath, v.Config)
	}
	if err != nil {
		return err
	}
	if err = core.WritePrivate(filepath.Join(s.profile, "workbench.json"), v.Preferences); err != nil {
		_ = core.WritePrivate(s.configPath, old)
		return err
	}
	s.mu.Lock()
	s.preferences = v.Preferences
	ready := s.ready
	s.mu.Unlock()
	s.jobs.execution().settingsSaved()
	if !changed && ready && oldPrefs.EffectiveBrowserHomeURL() != v.Preferences.EffectiveBrowserHomeURL() && s.deps.Browser != nil {
		ctx, cancel := s.ControlContext()
		defer cancel()
		if err = s.deps.Browser.SetBrowserHome(ctx, v.Preferences.EffectiveBrowserHomeURL()); err != nil {
			return fmt.Errorf("设置已保存，但浏览器暂时未能应用默认网站，请恢复连接后重试：%w", err)
		}
	}
	if !changed && ready && oldPrefs.BlockHostingASN != v.Preferences.BlockHostingASN && s.deps.Safety != nil {
		if !s.deps.Safety.NetworkPaused() {
			return s.deps.Safety.RunSafetyCheck()
		}
	}
	if changed && wasReady {
		s.SetMessage("正在重新连接客机…")
		if err = s.StartEnvironment(false); err != nil {
			var network core.NetworkCheckError
			if errors.As(err, &network) {
				return fmt.Errorf("设置已保存，环境已启动。外网仍关闭，修复以下问题后可重新检测：%w", err)
			}
			return fmt.Errorf("设置已保存，环境尚未恢复就绪。请核对客机状态后重试启动：%w", err)
		}
	}
	return nil
}

func (s *Service) monitorNetworkTick() {
	timing := s.startMonitorTiming()
	defer s.recordMonitorTiming("network", timing)
	if s.StorageRecoveryStatus().Required {
		timing.result = "storage_recovery_pending"
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.MonitorProxyInterface()
		timing.stage("physical_interface")
		_ = s.deps.Proxy.CheckProxyHealth(s.LifetimeContext())
		timing.stage("proxy_health")
	}
	if s.deps.Safety != nil {
		s.deps.Safety.MonitorSafety()
		timing.stage("safety")
		s.deps.Safety.RecoverNetwork()
		timing.stage("recovery")
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.RefreshProxySubscriptions(s.LifetimeContext())
		timing.stage("subscriptions")
	}
}

func (s *Service) monitorNetwork(ctx context.Context) {
	s.runNetworkMonitor(ctx, s.monitorNetworkTick)
}

func (s *Service) runNetworkMonitor(ctx context.Context, tick func()) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	skipped := 0
	for ctx.Err() == nil {
		s.mu.Lock()
		yielded := s.projectOperationWaiters > 0
		acquired := !yielded && s.op.TryLock()
		if acquired {
			s.networkMonitorDone = make(chan struct{})
		}
		s.mu.Unlock()
		if acquired {
			skipped = 0
			tick()
			s.mu.Lock()
			s.op.Unlock()
			close(s.networkMonitorDone)
			s.networkMonitorDone = nil
			s.mu.Unlock()
		} else if yielded {
			skipped = 0
			timing := s.startMonitorTiming()
			timing.result = "project_operations_waiting"
			s.recordMonitorTiming("network", timing)
		} else {
			skipped++
			timing := s.startMonitorTiming()
			timing.result = "operation_lock_busy"
			timing.stages = append(timing.stages, fmt.Sprintf("consecutive_lock_skips=%d", skipped))
			s.recordMonitorTiming("network", timing)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func vmAlive(profile, workspace string) bool {
	if workspace == "" {
		return false
	}
	b, e := os.ReadFile(filepath.Join(profile, "state", "lima", cage.InstanceName(profile, workspace), "cage-running.json"))
	if e != nil {
		return false
	}
	var record struct {
		PID     int    `json:"pid"`
		Started string `json:"started"`
	}
	if json.Unmarshal(b, &record) != nil || record.PID < 1 {
		return false
	}
	return core.ProcessExists(record.PID) && cage.ProcessStartMatches(record.PID, record.Started)
}

// IsVMRunning reports whether the configured guest VM or container is currently running.
func (s *Service) IsVMRunning() bool {
	return vmAlive(s.profile, s.EnvironmentDir())
}

// StatusResponse represents GET /api/status.
type StatusResponse struct {
	Projects                  []string                 `json:"projects"`
	ProjectGroups             []core.ProjectGroup      `json:"project_groups"`
	Ready                     bool                     `json:"ready"`
	VMRunning                 bool                     `json:"vm_running"`
	Workspace                 string                   `json:"workspace"`
	EnvironmentDirectory      string                   `json:"environment_directory"`
	EnvironmentIdentityDir    string                   `json:"environment_identity_directory"`
	LocalVMStorage            bool                     `json:"local_vm_storage"`
	ProjectError              string                   `json:"project_error"`
	ProjectErrors             []core.ProjectShareError `json:"project_errors"`
	StorageRecovery           core.StorageRecoveryView `json:"storage_recovery"`
	Keyboard                  string                   `json:"keyboard"`
	AutoTimezone              bool                     `json:"auto_timezone"`
	Job                       core.Job                 `json:"job"`
	Location                  *core.Location           `json:"location"`
	NetworkError              string                   `json:"network_error"`
	CanRestore                bool                     `json:"can_restore"`
	Safety                    core.SafetySnapshot      `json:"safety"`
	EnvironmentUpdateRequired bool                     `json:"environment_update_required"`
	EnvironmentUpdateError    string                   `json:"environment_update_error"`
}

func (s *Service) buildStatus(projects []string, groups []core.ProjectGroup, running bool) StatusResponse {
	var projectErrors []core.ProjectShareError
	if s.deps.Projects != nil {
		projectErrors = s.deps.Projects.ProjectErrors()
	}
	var loc *core.Location
	var netErr string
	var safetySnap core.SafetySnapshot
	if s.deps.Safety != nil {
		loc = s.deps.Safety.LocationSnapshot()
		netErr = s.deps.Safety.CurrentNetworkError()
		safetySnap = s.deps.Safety.SafetySnapshot()
	}
	_, prevErr := os.Stat(filepath.Join(s.profile, "previous-profile.json"))

	s.mu.Lock()
	projectError := ""
	if len(projectErrors) > 0 {
		projectError = "部分项目文件夹尚未连接，环境和浏览器可继续使用。"
	}
	resp := StatusResponse{
		Projects:                  projects,
		ProjectGroups:             groups,
		Ready:                     s.ready,
		VMRunning:                 running,
		Workspace:                 s.workspaceLocked(),
		EnvironmentDirectory:      s.EnvironmentDir(),
		EnvironmentIdentityDir:    cage.EnvironmentIdentityDir(s.profile),
		LocalVMStorage:            s.LocalVMStorage(),
		ProjectError:              projectError,
		ProjectErrors:             projectErrors,
		StorageRecovery:           s.storageRecoveryStatusLocked(),
		Keyboard:                  s.preferences.Keyboard,
		AutoTimezone:              s.preferences.AutoTimezone,
		Job:                       s.jobs.snapshot(),
		Location:                  loc,
		NetworkError:              netErr,
		CanRestore:                prevErr == nil,
		Safety:                    safetySnap,
		EnvironmentUpdateRequired: s.guestUpdateRequired,
		EnvironmentUpdateError:    s.guestUpdateError,
	}
	s.mu.Unlock()

	return resp
}

func (s *Service) handleStatus(c *gin.Context) {
	projects, err := s.projectPaths()
	if err != nil {
		core.RequestError(c, s.log, errors.New("无法读取项目列表，请检查项目配置"))
		return
	}
	groups, err := s.projectGroups()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	running := s.IsVMRunning()
	c.JSON(http.StatusOK, s.buildStatus(projects, groups, running))
}

func (s *Service) publishStatus() {
	if s.deps.Events == nil {
		return
	}
	projects, err := s.projectPaths()
	if err != nil {
		projects = []string{}
	}
	groups, err := s.projectGroups()
	if err != nil {
		groups = []core.ProjectGroup{}
	}
	running := s.IsVMRunning()
	full := s.buildStatus(projects, groups, running)
	raw, _ := json.Marshal(full)
	s.deps.Events.Publish(string(controlws.EventStatus), controlws.StatusPayload{
		Ready:                     full.Ready,
		VMRunning:                 full.VMRunning,
		Workspace:                 full.Workspace,
		Job:                       full.Job,
		Location:                  full.Location,
		NetworkError:              full.NetworkError,
		ProjectError:              full.ProjectError,
		EnvironmentUpdateRequired: full.EnvironmentUpdateRequired,
		EnvironmentUpdateError:    full.EnvironmentUpdateError,
		Data:                      raw,
	})
}

func (s *Service) handleStart(c *gin.Context) {
	var input StartRequest
	if c.Request.ContentLength != 0 && !core.ReadJSON(c, &input) {
		return
	}
	if input.GuestProfile != nil {
		if err := input.GuestProfile.Validate(); err != nil {
			core.RequestError(c, s.log, err)
			return
		}
	}
	if input.System != "" && input.System != "debian-13" {
		core.AbortErrorCode(c, http.StatusConflict, "guest_system_unavailable", "当前环境仅支持 Debian 13 Linux 客机，请保留原环境并重新检查安装选择")
		return
	}
	s.Launch(c, "start", func() error {
		if err := s.prepareGuestProfile(input.GuestProfile); err != nil {
			return err
		}
		if err := s.PrepareEnvironment(); err != nil {
			return err
		}
		return s.StartEnvironment(true)
	})
}

func (s *Service) handleStop(c *gin.Context) {
	s.RequestStop(c, false, nil)
}

// RequestStop cancels active non-stop jobs, revokes/pauses network, and submits stop/logout.
func (s *Service) RequestStop(c *gin.Context, logout bool, afterSuccess func() error) {
	if err := s.RequireStorageReady(); err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
		return
	}
	for _, name := range []string{cage.InstanceName(s.profile, s.EnvironmentDir()), "base-building"} {
		if owner := cage.InstanceJobID(filepath.Join(s.profile, "state"), name); owner != "" {
			_ = cage.RequestJobStop(s.profile, owner)
		}
	}
	jobID := s.jobs.cancelRunning()
	if jobID != "" {
		_ = cage.RequestJobStop(s.profile, jobID)
	}
	if s.deps.Safety != nil {
		_ = s.deps.Safety.PauseNetworkNow("正在停止环境")
	}
	kind := "stop"
	if logout {
		kind = "logout"
	}
	var job Job
	var err error
	if logout && afterSuccess != nil {
		job, err = s.SubmitStopJob(kind, afterSuccess, s.StopEnvironment)
	} else {
		job, err = s.SubmitJob(kind, s.StopEnvironment)
	}
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, job)
}

// Launch submits a background job from an HTTP handler and responds with JSON or mapped HTTP errors.
func (s *Service) Launch(c *gin.Context, kind string, run func() error) {
	job, err := s.SubmitJob(kind, run)
	if err != nil {
		if errors.Is(err, core.ErrJobBusy) {
			core.AbortErrorCode(c, http.StatusConflict, "job_busy", err.Error())
			return
		}
		if errors.Is(err, core.ErrJobsClosed) {
			core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_closed", err.Error())
			return
		}
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, job)
}

type monitorTiming struct {
	started, checkpoint time.Time
	until, verified     time.Time
	result              string
	stages              []string
}

func (s *Service) startMonitorTiming() *monitorTiming {
	now := time.Now()
	timing := &monitorTiming{started: now, checkpoint: now, result: "completed"}
	snap := s.safetySnapshot()
	timing.verified = snap.VerifiedAt
	if snap.Gate != nil {
		timing.until = snap.Gate.Until
	}
	return timing
}

func (t *monitorTiming) stage(name string) {
	now := time.Now()
	t.stages = append(t.stages, fmt.Sprintf("%s_ms=%d", name, now.Sub(t.checkpoint).Milliseconds()))
	t.checkpoint = now
}

func (s *Service) recordMonitorTiming(kind string, timing *monitorTiming) {
	if s.profile == "" {
		return
	}
	finished := time.Now()
	age, remainingStart, remainingEnd := int64(-1), int64(-1), int64(-1)
	if !timing.verified.IsZero() {
		age = timing.started.Sub(timing.verified).Milliseconds()
	}
	if !timing.until.IsZero() {
		remainingStart = timing.until.Sub(timing.started).Milliseconds()
		remainingEnd = timing.until.Sub(finished).Milliseconds()
	}
	_ = s.store().Record("info", "network-monitor", fmt.Sprintf(
		"monitor=%s started=%s duration_ms=%d result=%s verified_age_ms=%d lease_known=%t lease_remaining_start_ms=%d lease_remaining_end_ms=%d %s",
		kind, timing.started.UTC().Format(time.RFC3339Nano), finished.Sub(timing.started).Milliseconds(),
		timing.result, age, !timing.until.IsZero(), remainingStart, remainingEnd, strings.Join(timing.stages, " ")))
}

func exitLocation(l core.Location) cage.ExitLocation {
	return cage.ExitLocation{
		IP:          l.IP,
		CountryCode: l.CountryCode,
		Region:      l.Region,
		City:        l.City,
		Timezone:    l.Timezone,
		ASN:         l.ASN,
	}
}
