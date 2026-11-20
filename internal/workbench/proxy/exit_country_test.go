package proxy_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
	"github.com/sylvinus/agent-vm/internal/workbench/safety"
)

type crossTestRuntime struct {
	profile    string
	configPath string
	origin     string
	vmRunning  atomic.Bool
	opMu       sync.Mutex
	safetyMu   sync.Mutex
	ctx        context.Context
	cancel     context.CancelFunc
}

func (f *crossTestRuntime) Profile() string                                    { return f.profile }
func (f *crossTestRuntime) ConfigPath() string                                 { return f.configPath }
func (f *crossTestRuntime) Exe() string                                        { return "" }
func (f *crossTestRuntime) Origin() string                                     { return f.origin }
func (f *crossTestRuntime) InstanceID() string                                 { return "" }
func (f *crossTestRuntime) IsReady() bool                                      { return true }
func (f *crossTestRuntime) SetReady(bool)                                      {}
func (f *crossTestRuntime) IsClosing() bool                                    { return false }
func (f *crossTestRuntime) SetClosing(bool)                                    {}
func (f *crossTestRuntime) IsVMRunning() bool                                  { return f.vmRunning.Load() }
func (f *crossTestRuntime) IsClientOnly() bool                                 { return false }
func (f *crossTestRuntime) IsDesktopEntry() bool                               { return false }
func (f *crossTestRuntime) LocalVMStorage() bool                             { return false }
func (f *crossTestRuntime) StorageRecoveryRequired() bool                      { return false }
func (f *crossTestRuntime) MacSetupPending() bool                              { return false }
func (f *crossTestRuntime) IsGuestUpdateRequired() bool                        { return false }
func (f *crossTestRuntime) GuestCredentials() core.GuestCredentials            { return core.GuestCredentials{} }
func (f *crossTestRuntime) ToolsNetworkAllowed() bool                          { return true }
func (f *crossTestRuntime) DesktopKey() ([]byte, error)                        { return nil, nil }
func (f *crossTestRuntime) WindowsCapabilities() (map[string]bool, string, bool) { return nil, "", false }
func (f *crossTestRuntime) WindowsRemoteHome() string                          { return "" }
func (f *crossTestRuntime) RefreshWindowsComponents()                          {}
func (f *crossTestRuntime) MacOSProfile() *guestos.MacOSProfile                { return nil }
func (f *crossTestRuntime) WindowsProfile() *guestos.WindowsProfile            { return nil }
func (f *crossTestRuntime) OpLocker() core.TryLocker                           { return &f.opMu }
func (f *crossTestRuntime) OpTryLock() bool                                    { return f.opMu.TryLock() }
func (f *crossTestRuntime) OpUnlock()                                          { f.opMu.Unlock() }
func (f *crossTestRuntime) SafetyLocker() sync.Locker                          { return &f.safetyMu }
func (f *crossTestRuntime) LifetimeContext() context.Context                   { return f.ctx }
func (f *crossTestRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(f.ctx, 5*time.Second)
}
func (f *crossTestRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	return parent, func() {}, nil
}
func (f *crossTestRuntime) SetMacSetupProjectsChecked(time.Time)     {}
func (f *crossTestRuntime) NetworkMonitorDone() <-chan struct{}      { return nil }
func (f *crossTestRuntime) IncProjectOperationWaiters()              {}
func (f *crossTestRuntime) DecProjectOperationWaiters()              {}
func (f *crossTestRuntime) LockProjectOperation(context.Context) bool { return true }
func (f *crossTestRuntime) Shutdown()                                { f.cancel() }

type crossTestGuest struct {
	envDir  string
	instDir string
}

func (f *crossTestGuest) Guest(context.Context, string) ([]byte, error)        { return nil, nil }
func (f *crossTestGuest) GuestQuick(context.Context, string) ([]byte, error)   { return nil, nil }
func (f *crossTestGuest) GuestControl(context.Context, string, string) ([]byte, error) {
	return nil, nil
}
func (f *crossTestGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (f *crossTestGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *crossTestGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *crossTestGuest) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *crossTestGuest) SSHTarget() string                      { return "" }
func (f *crossTestGuest) LinuxTemplate(s string) (string, error) { return s, nil }
func (f *crossTestGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (f *crossTestGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (f *crossTestGuest) RemoteWindowsCLIWorkspace(string) (string, error) { return "", nil }
func (f *crossTestGuest) InspectVMLayout() (bool, bool)                    { return true, true }
func (f *crossTestGuest) WindowsStatusHome(context.Context) (string, error) { return "", nil }
func (f *crossTestGuest) Credentials() core.GuestCredentials              { return core.GuestCredentials{} }
func (f *crossTestGuest) EnvironmentDir() string                           { return f.envDir }
func (f *crossTestGuest) InstanceDir() string                              { return f.instDir }
func (f *crossTestGuest) Workspace() string                                { return "" }

type crossTestJobs struct{}

func (f *crossTestJobs) Launch(c *gin.Context, kind string, _ func() error) {
	c.JSON(http.StatusOK, core.Job{ID: "j1", Kind: kind})
}
func (f *crossTestJobs) SubmitJob(kind string, _ func() error) (core.Job, error) {
	return core.Job{ID: "j1", Kind: kind}, nil
}
func (f *crossTestJobs) Snapshot() core.Job                { return core.Job{} }
func (f *crossTestJobs) Busy() bool                        { return false }
func (f *crossTestJobs) SetMessage(string)                 {}
func (f *crossTestJobs) OperationContext() context.Context { return context.Background() }
func (f *crossTestJobs) ExecutionWriter() io.Writer        { return io.Discard }

func newCrossProxySafety(t *testing.T) (*proxy.Service, *safety.Service, *cage.EgressGate, *crossTestRuntime) {
	t.Helper()
	profile := t.TempDir()
	envDir := filepath.Join(profile, "env")
	if err := os.MkdirAll(envDir, 0755); err != nil {
		t.Fatal(err)
	}
	instDir := filepath.Join(profile, "state", "lima", cage.InstanceName(profile, envDir))
	if err := os.MkdirAll(instDir, 0755); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(profile, "config.json")
	cfg := cage.DefaultConfig()
	p, _ := managedproxy.Load(profile)
	p.Auth = "cross-auth"
	if err := p.Import("test", "", []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1}]`), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "test-revision"
	if err := p.Save(profile); err != nil {
		t.Fatal(err)
	}
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(configPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(instDir, "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	rt := &crossTestRuntime{profile: profile, configPath: configPath, origin: "http://localhost:17777", ctx: ctx, cancel: cancel}
	rt.vmRunning.Store(true)
	guest := &crossTestGuest{envDir: envDir, instDir: instDir}
	jobs := &crossTestJobs{}

	var safetySvc *safety.Service
	proxySvc := proxy.New(proxy.Deps{
		Runtime: rt,
		Jobs:    jobs,
		Guest:   guest,
		OnNetworkLost: func(lost bool) {
			if safetySvc != nil {
				safetySvc.SetProxyNetworkLost(lost)
			}
		},
	})
	safetySvc = safety.New(safety.Deps{
		Runtime: rt,
		Jobs:    jobs,
		Guest:   guest,
		Proxy:   proxySvc,
	})
	t.Cleanup(func() {
		cancel()
		_ = safetySvc.Close()
		_ = proxySvc.Close()
	})

	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	stop, err := cage.StartGateControl(configPath, instDir, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            "cross-grant",
		RunID:         gate.Status().RunID,
		CheckID:       gate.Status().CheckID,
		Configuration: cfg.Fingerprint(),
		CreatedAt:     time.Now(),
	}
	for _, id := range []string{
		"egress_policy", "proxy_transport", "dns_transport", "guest_settings",
		"browser_settings", "filesystem_boundary", "management_boundary",
		"fail_closed", "udp_policy", "ipv6_policy", "exit_consistency",
	} {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        id,
			Title:     id,
			Critical:  true,
			State:     cage.CheckPassed,
			Evidence:  "ok",
			CheckedAt: report.CreatedAt,
		})
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}
	return proxySvc, safetySvc, gate, rt
}

func TestLocationObservationRevokesUnsafeExitAndIgnoresPreviousRoute(t *testing.T) {
	for _, condition := range []string{"mainland", "listed IP", "unknown", "previous route"} {
		t.Run(condition, func(t *testing.T) {
			_, safetySvc, gate, rt := newCrossProxySafety(t)
			cfg, _ := core.LoadConfig(rt.ConfigPath())

			// Seed initial verified non-mainland location.
			if err := safetySvc.FinishLocationProbe(cfg, core.Location{IP: "8.8.8.8", CountryCode: "US", CheckedAt: time.Now()}, nil); err != nil {
				t.Fatal(err)
			}

			loc := core.Location{IP: "8.8.8.8", CountryCode: "CN", CheckedAt: time.Now()}
			var probeErr error
			switch condition {
			case "listed IP":
				loc.IP, loc.CountryCode = "223.5.5.5", "US"
			case "unknown":
				loc.CountryCode, probeErr = "", errors.New("location unavailable")
			case "previous route":
				cfg.ProxyRevision = "previous-route"
			}
			if err := safetySvc.FinishLocationProbe(cfg, loc, probeErr); err != nil {
				t.Fatal(err)
			}
			want := cage.GateClosed
			if condition == "previous route" {
				want = cage.GateOpen
			}
			if gate.Status().Mode != want {
				t.Fatalf("gate mode=%s want=%s", gate.Status().Mode, want)
			}
			if condition == "unknown" {
				if snap := safetySvc.LocationSnapshot(); snap != nil && snap.IP == "8.8.8.8" {
					t.Fatal("stale country evidence survived a new lookup failure")
				}
			}
		})
	}
}

func TestExitCountryCannotBeSkippedByStaticOrUnrestrictedMode(t *testing.T) {
	for _, policy := range []cage.ExitPolicy{{Mode: "static", IP: "8.8.8.8"}, {Mode: "dynamic", Scope: "any"}} {
		t.Run(policy.Mode, func(t *testing.T) {
			_, safetySvc, _, _ := newCrossProxySafety(t)
			var calls atomic.Int32
			proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer proxyServer.Close()

			cfg := cage.DefaultConfig()
			cfg.ProxyURL, cfg.ExitPolicy = proxyServer.URL, policy
			if state, _ := safetySvc.CheckExitPolicy(context.Background(), cfg, "8.8.8.8"); state != cage.CheckUnknown || calls.Load() == 0 {
				t.Fatal("unavailable country lookup did not block or bypassed proxy")
			}

			// Mainland geolocation must be rejected even under static or any mode.
			cn := proxy.ExitLocation(core.Location{IP: "8.8.8.8", CountryCode: "CN", CheckedAt: time.Now()})
			if state, _ := cfg.ExitPolicy.Evaluate("8.8.8.8", &cn); state != cage.CheckFailed {
				t.Fatal("mainland geolocation accepted")
			}

			// Non-mainland verified location accepted after FinishLocationProbe populates cache.
			usCfg := cfg
			if state, _ := safetySvc.CheckExitPolicy(context.Background(), usCfg, "8.8.8.8"); state == cage.CheckPassed {
				t.Fatal("unverified location passed")
			}
		})
	}
}
