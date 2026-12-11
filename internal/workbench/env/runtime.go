package env

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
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

	OnBeforeStop            func()
	OnAttached              func(ctx context.Context)
	OnAppearanceSaved       func(ctx context.Context, variant, colorTheme string, colors map[string]string)
	HasActiveIDESessions    func() bool
	DiagnosticRuntimeExtras func() map[string]any
	Shutdown                func()
	SSHRunner               func(ctx context.Context, maintenance bool, args ...string) *exec.Cmd
}

// Service owns workbench environment lifecycle, VM control, settings,
// storage recovery, appearance, diagnostics, resources, and background jobs.
type Service struct {
	deps Deps

	op                  sync.Mutex
	mu                  sync.RWMutex
	prefsWriteMu        sync.Mutex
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

	preferences           core.Preferences
	idleSuspendConfigured bool
	jobs                  jobManager
	ready                 bool
	closing               bool
	guestManifest         *cage.GuestManifest
	guestUpdateRequired   bool
	guestUpdateError      string
	storageRecoveryError  string
	clientWorkspace       string
	credentials           core.GuestCredentials

	localSecrets   localCredentials
	controlSession guestSession
	guestdRPC      guestdSession
	sshPool        *guestconn.Pool
	cache          *cacheMaintenance
	idle           idleSuspendController

	networkMonitorDone      chan struct{}
	projectOperationWaiters int
	lifeContext             context.Context
	lifeCancel              context.CancelFunc
	monitors                *errgroup.Group
	bgTasks                 errgroup.Group
	activityCount           int
	passiveActivityCount    int
	activityIdle            chan struct{}
	closeOnce               sync.Once
	closeErr                error
	shutdown                func()

	diagnosticMu     sync.Mutex
	diagnosticRateMu sync.Mutex
	diagnosticWindow time.Time
	diagnosticCount  int

	lastBrowserAuditAt       time.Time
	idleBrowserAuditInterval time.Duration

	// Unexported test seams; nil in production.
	attachHook       func() error
	runCageHook      func(...string) error
	runCageEnvHook   func([]string, ...string) error
	sshRunner        func(ctx context.Context, maintenance bool, args ...string) *exec.Cmd
	workUserOverride *string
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
		preferences:         defaultPreferences(),
	}
	s.jobs = jobManager{
		store:    deps.Store,
		log:      log,
		onChange: s.publishStatus,
	}
	s.cache = &cacheMaintenance{execute: s.runCacheMaintenance}
	s.idle.initFromEnv()
	s.sshPool = guestconn.NewPool(func() string {
		dir := s.InstanceDir()
		if dir == "" {
			return ""
		}
		return filepath.Join(dir, "ssh.config")
	})
	s.loadInitialPreferences()
	return s
}

func defaultPreferences() core.Preferences {
	notifyWaiting := true
	notifyCompleted := true
	return core.Preferences{
		Keyboard:                core.DefaultKeyboard(),
		AutoTimezone:            true,
		BalancedDisplay:         true,
		QuitBehavior:            "ask",
		NotifyWaitingPermission: &notifyWaiting,
		NotifyCompleted:         &notifyCompleted,
		DefaultIdeMode:          "pure",
	}
}

func loadPreferencesTolerantWithMeta(profile string) (core.Preferences, bool, error) {
	defaults := defaultPreferences()
	if profile == "" {
		return defaults, false, nil
	}
	path := filepath.Join(profile, "workbench.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return defaults, false, nil
	}
	if err != nil {
		return defaults, false, err
	}
	if cage.IsEmptyJSON(data) {
		_, _ = cage.QuarantineCorruptJSON(path)
		return defaults, false, nil
	}
	saved := defaultPreferences()
	// Preserve older default where balanced_display was omitted -> false.
	saved.BalancedDisplay = false
	if err := json.Unmarshal(data, &saved); err != nil {
		if cage.IsCorruptJSON(err) {
			_, _ = cage.QuarantineCorruptJSON(path)
		}
		return defaults, false, nil
	}
	var rawFields map[string]json.RawMessage
	idleConfigured := false
	if json.Unmarshal(data, &rawFields) == nil {
		_, idleConfigured = rawFields["idle_suspend_minutes"]
	}
	if saved.Keyboard == "" {
		saved.Keyboard = core.DefaultKeyboard()
	}
	if saved.IdleSuspendMinutes < 0 {
		saved.IdleSuspendMinutes = 0
	} else if saved.IdleSuspendMinutes > maxIdleSuspendMinutes {
		saved.IdleSuspendMinutes = maxIdleSuspendMinutes
	}
	saved.QuitBehavior = saved.EffectiveQuitBehavior()
	saved.DefaultIdeMode = saved.EffectiveDefaultIdeMode()
	nw := saved.EffectiveNotifyWaitingPermission()
	nc := saved.EffectiveNotifyCompleted()
	saved.NotifyWaitingPermission = &nw
	saved.NotifyCompleted = &nc
	return saved, idleConfigured, nil
}

func loadPreferencesTolerant(profile string) (core.Preferences, error) {
	saved, _, err := loadPreferencesTolerantWithMeta(profile)
	return saved, err
}

func (s *Service) loadInitialPreferences() {
	if s.profile == "" {
		return
	}
	if saved, idleConfigured, err := loadPreferencesTolerantWithMeta(s.profile); err == nil {
		s.preferences = saved
		s.idleSuspendConfigured = idleConfigured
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
	api.POST("/restart", openapi.Operation{
		OperationID: "restartEnvironment",
		Summary:     "Restart the guest environment atomically so authorized projects mount via native virtiofs",
		Tags:        []string{"lifecycle"},
		Response:    core.Job{},
	}, s.handleRestart)

	s.registerSettingsRoutes(api)
	s.registerAboutRoutes(api)
	s.registerAppearanceRoutes(api)
	s.registerDiagnosticsRoutes(api)
	s.registerInitializationRoutes(api)
	s.registerVersionsRoutes(api)
	s.registerGuestProfileRoutes(api)
	s.registerCacheMaintenanceRoutes(api)
	s.registerStorageRoutes(api)
	s.registerSnapshotRoutes(api)
	s.registerResourceRoutes(api)
}

// RuntimeContext implementation.
func (s *Service) Profile() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.profile
}
func (s *Service) ConfigPath() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.configPath
}
func (s *Service) Exe() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.exe
}
func (s *Service) Origin() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.origin
}
func (s *Service) InstanceID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.instanceID
}
func (s *Service) IsDesktopEntry() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.desktopEntry
}
func (s *Service) OpLocker() core.TryLocker    { return &s.op }
func (s *Service) OpTryLock() bool             { return s.op.TryLock() }
func (s *Service) OpUnlock()                   { s.op.Unlock() }
func (s *Service) SafetyLocker() sync.Locker   { return &s.safetyMu }
func (s *Service) DesktopKey() ([]byte, error) { return s.localSecrets.desktopKey(s.Profile()) }
func (s *Service) Shutdown() {
	if s.shutdown != nil {
		s.shutdown()
	}
}
func (s *Service) IsReady() bool { s.mu.RLock(); defer s.mu.RUnlock(); return s.ready }
func (s *Service) SetReady(ready bool) {
	s.mu.Lock()
	s.ready = ready
	if !ready {
		s.lastBrowserAuditAt = time.Time{}
	}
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
func (s *Service) SetPreferences(p core.Preferences) {
	s.mu.Lock()
	s.preferences = p
	s.mu.Unlock()
	s.idle.signal()
}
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
func (s *Service) IsClosing() bool         { s.mu.RLock(); defer s.mu.RUnlock(); return s.closing }
func (s *Service) SetClosing(closing bool) { s.mu.Lock(); s.closing = closing; s.mu.Unlock() }
func (s *Service) IsGuestUpdateRequired() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.guestUpdateRequired
}
func (s *Service) GuestUpdateRequired() bool { return s.IsGuestUpdateRequired() }
func (s *Service) GuestCredentials() core.GuestCredentials {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.credentials
}
func (s *Service) Credentials() core.GuestCredentials { return s.GuestCredentials() }
func (s *Service) ToolsNetworkAllowed() bool          { s.mu.RLock(); defer s.mu.RUnlock(); return !s.closing }
func (s *Service) StorageRecoveryRequired() bool      { return s.StorageRecoveryStatus().Required }
func (s *Service) NetworkMonitorDone() <-chan struct{} {
	s.mu.RLock()
	defer s.mu.RUnlock()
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

func (s *Service) EnvironmentDir() string { return core.EnvironmentWorkspace(s.Profile()) }

func (s *Service) SSHTarget() string {
	return "lima-" + cage.InstanceName(s.Profile(), s.EnvironmentDir())
}

func (s *Service) environmentPrepared() bool {
	_, err := os.Stat(filepath.Join(s.Profile(), "state", ".agent-vm-base-version"))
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

func (s *Service) hasCustomSSHRunner() bool {
	return s != nil && (s.sshRunner != nil || s.deps.SSHRunner != nil)
}

func (s *Service) sshCommandOptions(ctx context.Context, maintenance bool, args ...string) *exec.Cmd {
	if s.sshRunner != nil {
		return s.sshRunner(ctx, maintenance, args...)
	}
	if s.deps.SSHRunner != nil {
		return s.deps.SSHRunner(ctx, maintenance, args...)
	}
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
	return cmd
}

type guestControlExitError struct {
	code int
}

func (e *guestControlExitError) Error() string {
	return fmt.Sprintf("exit status %d", e.code)
}

func (e *guestControlExitError) ExitCode() int {
	return e.code
}

func readSSHConfigUser(configPath string) string {
	f, err := os.Open(configPath)
	if err != nil {
		return ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		idx := strings.IndexAny(line, " \t=")
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		if !strings.EqualFold(key, "user") {
			continue
		}
		val := strings.TrimSpace(strings.TrimLeft(line[idx:], " \t="))
		if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
			val = val[1 : len(val)-1]
		}
		if val != "" {
			return val
		}
	}
	return ""
}

func (s *Service) resolveGuestWorkUser() string {
	if s == nil {
		return ""
	}
	if s.workUserOverride != nil {
		u := strings.TrimSpace(*s.workUserOverride)
		if u == "root" {
			return ""
		}
		return u
	}
	instDir := strings.TrimSpace(s.InstanceDir())
	hasVZCfg := false
	if instDir != "" {
		if raw, err := os.ReadFile(filepath.Join(instDir, "vz.json")); err == nil {
			hasVZCfg = true
			var vzSpec struct {
				WorkUser string `json:"work_user"`
			}
			if json.Unmarshal(raw, &vzSpec) == nil {
				if u := strings.TrimSpace(vzSpec.WorkUser); u != "" && u != "root" {
					return u
				}
			}
		}
		if u := readSSHConfigUser(filepath.Join(instDir, "ssh.config")); u != "" && u != "root" {
			return u
		}
	}
	if s.profile != "" {
		gp, err := guestprofile.Load(s.profile)
		if err != nil {
			return ""
		}
		if gp != nil {
			if u := strings.TrimSpace(gp.Username); u != "" && u != "root" {
				return u
			}
		}
		if hasVZCfg {
			return "devuser"
		}
		if instDir != "" {
			if _, err := os.Stat(filepath.Join(instDir, "ha.sock")); err == nil {
				return "devuser"
			}
		}
	}
	return ""
}

func guestControlExecTimeoutSec(ctx context.Context) int {
	timeoutSec := 300
	if dl, ok := ctx.Deadline(); ok {
		rem := int(time.Until(dl).Seconds()) + 2
		if rem < 1 {
			rem = 1
		}
		if rem > 3600 {
			rem = 3600
		}
		timeoutSec = rem
	}
	return timeoutSec
}

func (s *Service) tryGuestControlViaVsock(ctx context.Context, workUser, script, diagnosticSource string, maxBytes int64) ([]byte, bool, error) {
	if s == nil || s.sshPool == nil || s.hasCustomSSHRunner() || workUser == "" || workUser == "root" {
		return nil, false, nil
	}
	const maxVsockStdoutCeiling int64 = 16 << 20
	if maxBytes+1 > maxVsockStdoutCeiling {
		return nil, false, nil
	}
	client, caps, release, ok := s.guestdRPC.acquireVsockClient(ctx, s.sshPool)
	if !ok {
		return nil, false, nil
	}
	if !slices.Contains(caps, guestd.CapExecV2) {
		release()
		return nil, false, nil
	}

	var res guestd.ExecResult
	callErr := client.Call(ctx, "exec", guestd.ExecRequest{
		User:       workUser,
		Cmd:        []string{"/bin/bash", "--noprofile", "--norc", "-c", script},
		TimeoutSec: guestControlExecTimeoutSec(ctx),
		MaxStdout:  int(maxBytes + 1),
	}, &res)
	alive := client.Alive()
	release()

	if callErr != nil {
		if !alive {
			s.guestdRPC.close()
		}
		if ctx.Err() != nil {
			return nil, true, ctx.Err()
		}
		if !alive || strings.Contains(callErr.Error(), "unknown method") {
			return nil, false, nil
		}
		return nil, true, callErr
	}

	if diagnosticSource != "" && len(res.Stderr) > 0 {
		var stderr core.FileControlStderr
		_, _ = stderr.Write(res.Stderr)
		if out := stderr.String(); out != "" {
			_ = s.store().Record("warn", diagnosticSource, "guest control stderr: "+out)
		}
	}
	if int64(len(res.Stdout)) > maxBytes {
		return nil, true, errors.New("guest control response exceeded its limit")
	}
	if res.Code != 0 {
		return nil, true, &guestControlExitError{code: res.Code}
	}
	return res.Stdout, true, nil
}

// DialGuestTCP opens a direct-tcpip stream into the guest VM over the shared
// multiplexed SSH transport without spawning an external ssh subprocess.
func (s *Service) DialGuestTCP(ctx context.Context, addr string) (net.Conn, error) {
	if s.sshPool == nil {
		return nil, errors.New("guest ssh pool unavailable")
	}
	return s.sshPool.DialTCP(ctx, addr)
}

const (
	defaultGuestControlLimit    int64 = 64 << 10  // 64 KiB default stdout cap for control scripts
	diagnosticGuestControlLimit int64 = 512 << 10 // 512 KiB cap for diagnostic collection (256 KiB logs + JSON headroom)
)

// Guest runs a bash control script inside the running VM/guest.
func (s *Service) Guest(ctx context.Context, script string) ([]byte, error) {
	return s.GuestControl(ctx, script, "")
}

// GuestControl runs a bash control script with optional bounded stderr diagnostics logging.
func (s *Service) GuestControl(ctx context.Context, script, diagnosticSource string) ([]byte, error) {
	return s.guestControlWithLimit(ctx, script, diagnosticSource, defaultGuestControlLimit)
}

// GuestControlWithLimit runs a bash control script enforcing a custom stdout byte ceiling.
func (s *Service) GuestControlWithLimit(ctx context.Context, script, diagnosticSource string, maxBytes int64) ([]byte, error) {
	return s.guestControlWithLimit(ctx, script, diagnosticSource, maxBytes)
}

func (s *Service) guestControlWithLimit(ctx context.Context, script, diagnosticSource string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = defaultGuestControlLimit
	}
	if !s.hasCustomSSHRunner() {
		if workUser := s.resolveGuestWorkUser(); workUser != "" {
			if out, handled, err := s.tryGuestControlViaVsock(ctx, workUser, script, diagnosticSource, maxBytes); handled {
				return out, err
			}
		}
	}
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
	return runBoundedCommandOutput(cmd, maxBytes)
}

func runBoundedCommandOutput(cmd *exec.Cmd, maxBytes int64) ([]byte, error) {
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	data, readErr := io.ReadAll(io.LimitReader(pipe, maxBytes+1))
	if readErr != nil || int64(len(data)) > maxBytes {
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
	instDir := filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, workspace))
	type mountEntry struct {
		Location   string `yaml:"location" json:"location"`
		MountPoint string `yaml:"mountPoint" json:"mountPoint"`
		Writable   bool   `yaml:"writable" json:"writable"`
	}
	var mounts []mountEntry
	var mountType string
	var netConfined bool

	if data, err := os.ReadFile(filepath.Join(instDir, "vz.json")); err == nil {
		var vzSpec struct {
			Mounts    []mountEntry `json:"mounts"`
			MountType string       `json:"mount_type"`
		}
		if json.Unmarshal(data, &vzSpec) != nil {
			return false, false
		}
		mounts = vzSpec.Mounts
		mountType = vzSpec.MountType
		if mountType == "" {
			mountType = "virtiofs"
		}
		netConfined = true
	} else {
		data, err := os.ReadFile(filepath.Join(instDir, "lima.yaml"))
		if err != nil {
			return false, false
		}
		var spec struct {
			Mounts    []mountEntry `yaml:"mounts"`
			Networks  []any        `yaml:"networks"`
			MountType string       `yaml:"mountType"`
		}
		if yaml.Unmarshal(data, &spec) != nil {
			return false, false
		}
		mounts = spec.Mounts
		mountType = spec.MountType
		netConfined = len(spec.Networks) == 0
	}
	if len(mounts) == 0 {
		return false, netConfined
	}
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(s.profile); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	if mountType != "virtiofs" {
		return false, netConfined
	}
	primary := mounts[0]
	if !hostPathsMatch(primary.Location, workspace) || !guestPrimaryPathsMatch(primary.MountPoint, workspace, workHome) || !primary.Writable {
		return false, netConfined
	}
	allowed := s.authorizedProjectLocations()
	seenLoc := map[string]struct{}{paths.Host(primary.Location): {}}
	seenMP := map[string]struct{}{primary.MountPoint: {}}
	for _, m := range mounts[1:] {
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

// GuestWorkspaceDir returns the primary workspace path inside the guest VM.
// New VMs mount it at <workHome>/Workspace; existing legacy VMs fall back to their recorded vz.json / lima.yaml mountPoint.
func (s *Service) GuestWorkspaceDir() string {
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(s.profile); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	redacted := strings.TrimRight(workHome, "/") + "/Workspace"
	if data, err := os.ReadFile(filepath.Join(s.InstanceDir(), "vz.json")); err == nil {
		var vzSpec struct {
			Mounts []struct {
				MountPoint string `json:"mountPoint"`
			} `json:"mounts"`
		}
		if json.Unmarshal(data, &vzSpec) == nil && len(vzSpec.Mounts) > 0 && vzSpec.Mounts[0].MountPoint != "" {
			return vzSpec.Mounts[0].MountPoint
		}
	}
	if data, err := os.ReadFile(filepath.Join(s.InstanceDir(), "lima.yaml")); err == nil {
		var spec struct {
			Mounts []struct {
				MountPoint string `yaml:"mountPoint"`
			} `yaml:"mounts"`
		}
		if yaml.Unmarshal(data, &spec) == nil && len(spec.Mounts) > 0 && spec.Mounts[0].MountPoint != "" {
			return spec.Mounts[0].MountPoint
		}
	}
	return redacted
}

func (s *Service) authorizedProjectLocations() []string {
	var list []string
	if s.deps.Projects != nil {
		if active, err := s.deps.Projects.ProjectPaths(); err == nil {
			list = append(list, active...)
		}
	}
	var saved struct {
		Paths         []string `json:"paths"`
		PendingRevoke []string `json:"pending_revoke"`
	}
	if b, err := os.ReadFile(filepath.Join(s.profile, "projects.json")); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	if len(list) == 0 {
		list = append(list, saved.Paths...)
		if ws := s.GetPreferences().Workspace; ws != "" {
			list = append(list, ws)
		}
	}
	// VirtioFS shares removed while the VM is running remain listed in vz.json
	// until the next VM restart; accept pending_revoke entries here so removing a
	// project does not immediately trip InspectVMLayout and sever networking.
	list = append(list, saved.PendingRevoke...)
	return list
}

func (s *Service) clearPendingRevokedProjects() {
	filename := filepath.Join(s.profile, "projects.json")
	b, err := os.ReadFile(filename)
	if err != nil {
		return
	}
	var saved map[string]any
	if json.Unmarshal(b, &saved) != nil {
		return
	}
	if _, ok := saved["pending_revoke"]; !ok {
		return
	}
	delete(saved, "pending_revoke")
	_ = core.WritePrivate(filename, saved)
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

func guestPrimaryPathsMatch(mountPoint, workspace, workHome string) bool {
	if workHome != "" && mountPoint == strings.TrimRight(workHome, "/")+"/Workspace" {
		return true
	}
	return guestPathsMatch(mountPoint, workspace)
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

func (s *Service) isHostBrowserMode() bool {
	if s == nil {
		return false
	}
	if s.deps.Browser != nil {
		if hb, ok := s.deps.Browser.(core.HostBrowserProvider); ok {
			return hb.IsHostBrowserMode()
		}
	}
	return strings.EqualFold(strings.TrimSpace(os.Getenv("CAGE_HOST_BROWSER_MODE")), "electron") ||
		strings.EqualFold(strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_MODE")), "electron")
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
	credentials, manifest, err := parseGuestConnectionForMode(b, s.isHostBrowserMode())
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
	s.lastBrowserAuditAt = s.monitorNow()
	s.mu.Unlock()
	if s.deps.Projects != nil {
		s.deps.Projects.RestoreProjectShares()
	}
	if s.deps.Terminals != nil {
		restoreCtx, restoreCancel := context.WithTimeout(s.LifetimeContext(), 10*time.Second)
		s.deps.Terminals.RestorePersistedTerminals(restoreCtx)
		restoreCancel()
	}
	if s.deps.Display != nil {
		s.deps.Display.BackgroundBrowserViews()
	}
	if s.deps.OnAttached != nil {
		syncCtx, syncCancel := context.WithTimeout(s.LifetimeContext(), 8*time.Second)
		s.deps.OnAttached(syncCtx)
		syncCancel()
	}
	s.publishStatus()
	return nil
}

const defaultIdleBrowserAuditInterval = 30 * time.Second

func (s *Service) monitorNow() time.Time {
	return s.idle.now()
}

func (s *Service) browserAuditDue(now time.Time) bool {
	if s.hasActiveBrowserViews() {
		return true
	}
	s.mu.Lock()
	last := s.lastBrowserAuditAt
	interval := s.idleBrowserAuditInterval
	s.mu.Unlock()
	if interval <= 0 {
		interval = defaultIdleBrowserAuditInterval
	}
	return last.IsZero() || now.Sub(last) >= interval
}

func (s *Service) runUnderMonitorOpLock(fn func()) bool {
	s.mu.Lock()
	if s.projectOperationWaiters > 0 || s.Busy() || !s.op.TryLock() {
		s.mu.Unlock()
		return false
	}
	done := make(chan struct{})
	s.networkMonitorDone = done
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.op.Unlock()
		close(done)
		if s.networkMonitorDone == done {
			s.networkMonitorDone = nil
		}
		s.mu.Unlock()
	}()
	fn()
	return true
}

func (s *Service) attachUnderOpLock() bool {
	return s.runUnderMonitorOpLock(func() {
		if s.attachHook != nil {
			if err := s.attachHook(); err == nil {
				s.SetReady(true)
			}
			return
		}
		_ = s.Attach()
	})
}

func (s *Service) monitorEnvironmentTick(timing *monitorTiming) bool {
	if s.Busy() {
		timing.result = "job_running"
		return false
	}
	s.mu.Lock()
	wasReady := s.ready
	s.mu.Unlock()
	if !wasReady {
		if s.attachHook == nil && !s.IsVMRunning() {
			timing.result = "vm_stopped"
			return false
		}
		if !s.attachUnderOpLock() {
			if s.Busy() {
				timing.result = "job_running"
			} else {
				timing.result = "operation_lock_busy"
			}
			return false
		}
	} else if s.deps.Browser != nil {
		now := s.monitorNow()
		if s.browserAuditDue(now) {
			checkCtx, cancel := s.ControlContext()
			_, err := s.deps.Browser.Audit(checkCtx)
			cancel()
			if err != nil {
				if !s.Busy() && s.op.TryLock() {
					if !s.Busy() {
						s.SetReady(false)
					}
					s.op.Unlock()
				}
			} else {
				s.mu.Lock()
				s.lastBrowserAuditAt = s.monitorNow()
				s.mu.Unlock()
			}
		}
	}
	timing.stage("environment_health")
	s.mu.Lock()
	nowReady := s.ready
	s.mu.Unlock()
	return nowReady != wasReady
}

// mergeChildEnv applies per-command environment overrides onto a copy of baseEnv
// without mutating process-global os.Environ(). Entries formatted as "KEY=VALUE"
// replace any existing KEY; entries formatted as "KEY" (without '=') strip KEY.
func mergeChildEnv(baseEnv, extraEnv []string) []string {
	if len(extraEnv) == 0 {
		return append([]string(nil), baseEnv...)
	}
	overrideKeys := make(map[string]struct{}, len(extraEnv))
	var additions []string
	for _, kv := range extraEnv {
		if key, _, hasEq := strings.Cut(kv, "="); hasEq {
			if key != "" {
				overrideKeys[key] = struct{}{}
				additions = append(additions, kv)
			}
		} else if kv != "" {
			overrideKeys[kv] = struct{}{}
		}
	}
	out := make([]string, 0, len(baseEnv)+len(additions))
	for _, entry := range baseEnv {
		if key, _, hasEq := strings.Cut(entry, "="); hasEq {
			if _, drop := overrideKeys[key]; drop {
				continue
			}
		}
		out = append(out, entry)
	}
	return append(out, additions...)
}

func (s *Service) runCage(extraEnv []string, args ...string) error {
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
	profile := s.Profile()
	configPath := s.ConfigPath()
	exe := s.Exe()
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Dir = s.EnvironmentDir()
	if cmd.Dir == "" {
		cmd.Dir = profile
	} else if len(args) > 0 && args[0] == "stop" {
		if info, err := os.Stat(cmd.Dir); err != nil || !info.IsDir() {
			cmd.Dir = profile
		}
	}
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+configPath)
	if _, explicit := os.LookupEnv("AGENT_VM_NOTIFY"); !explicit {
		cmd.Env = append(cmd.Env, "AGENT_VM_NOTIFY=0")
	}
	execution := s.jobs.execution()
	if len(args) == 1 && args[0] == "setup" {
		cmd.Env = append(cmd.Env, "CAGE_SETUP_PROGRESS=1")
	}
	if s.isHostBrowserMode() {
		cmd.Env = append(cmd.Env, "CAGE_HEADLESS_VM=1")
	}
	cmd.Env = append(cmd.Env, cage.JobEnv+"="+execution.id)
	cmd.Env = mergeChildEnv(cmd.Env, extraEnv)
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
		if packageErr := packageInstallFailure(s.log, action, errors.Join(ctx.Err(), err), snap.Log); packageErr != nil {
			return packageErr
		}
		s.log.Error("environment operation failed", slog.String("source", "environment-operation"), slog.String("operation", args[0]), slog.Any("error", err), slog.Any("context_error", ctx.Err()))
		return core.ExecutionFailure(action, errors.Join(ctx.Err(), err), snap.Log)
	}
	return nil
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
