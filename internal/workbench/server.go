package workbench

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/accounts"
	"github.com/sylvinus/agent-vm/internal/workbench/browser"
	"github.com/sylvinus/agent-vm/internal/workbench/clipboard"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/display"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
	"github.com/sylvinus/agent-vm/internal/workbench/files"
	"github.com/sylvinus/agent-vm/internal/workbench/ide"
	"github.com/sylvinus/agent-vm/internal/workbench/mobile"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"github.com/sylvinus/agent-vm/internal/workbench/projects"
	"github.com/sylvinus/agent-vm/internal/workbench/providers"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
	"github.com/sylvinus/agent-vm/internal/workbench/safety"
	"github.com/sylvinus/agent-vm/internal/workbench/terminal"
	"golang.org/x/sync/errgroup"
)

// Server is the top-level workbench HTTP/WebSocket facade composing all domain
// subpackages, OpenAPI 3.1 registry, Control WS hub, and Gin middleware stack.
type Server struct {
	profile             string
	configPath          string
	appUpdateConfigPath string
	exe                 string
	origin              string
	idePort             int
	ideOrigin           string
	instanceID          string
	token               string
	session             string
	desktopEntry        bool
	identity            core.ControllerIdentity
	store               *diagnostics.Store
	logger              *slog.Logger

	auth *serverAuth
	hub  *controlws.Hub

	envSvc       *env.Service
	proxySvc     *proxy.Service
	safetySvc    *safety.Service
	displaySvc   *display.Service
	browserSvc   *browser.Service
	filesSvc     *files.Service
	clipboardSvc *clipboard.Service
	terminalSvc  *terminal.Service
	accountsSvc  *accounts.Service
	mobileSvc    *mobile.Service
	remoteSvc    *remote.Service
	projectsSvc  *projects.Service
	ideSvc       *ide.Service
	providersSvc *providers.Service

	bgCancel context.CancelFunc
	bgGroup  errgroup.Group

	shutdownMu sync.Mutex
	shutdownFn func()
	closeOnce  sync.Once
	closeErr   error
}

type serverOptions struct {
	profile             string
	configPath          string
	appUpdateConfigPath string
	exe                 string
	origin              string
	idePort             int
	ideOrigin           string
	instanceID          string
	token               string
	session             string
	desktopEntry        bool
	controlPublished    bool
	identity            core.ControllerIdentity
	store               *diagnostics.Store
	localDesktop        remote.DesktopLocalController
}

func newServer(opts serverOptions) *Server {
	if opts.token == "" {
		opts.token = core.RandomToken()
	}
	if opts.session == "" {
		opts.session = core.RandomToken()
	}
	logger := core.NewDomainLogger(opts.store, "workbench")
	assets := embeddedAssets()

	s := &Server{
		profile:             opts.profile,
		configPath:          opts.configPath,
		appUpdateConfigPath: opts.appUpdateConfigPath,
		exe:                 opts.exe,
		origin:              opts.origin,
		idePort:             opts.idePort,
		ideOrigin:           opts.ideOrigin,
		instanceID:          opts.instanceID,
		token:               opts.token,
		session:             opts.session,
		desktopEntry:        opts.desktopEntry,
		identity:            opts.identity,
		store:               opts.store,
		logger:              logger,
		auth: &serverAuth{
			origin:  opts.origin,
			token:   opts.token,
			session: opts.session,
		},
		hub: controlws.NewHub(controlws.Config{
			Origin: opts.origin,
			Logger: core.NewDomainLogger(opts.store, "controlws"),
		}),
	}

	domainLogger := func(domain string) *slog.Logger {
		return core.NewDomainLogger(opts.store, domain)
	}

	// Construct envSvc first so RuntimeContext / PreferencesProvider / GuestExecutor / JobLauncher are active.
	s.envSvc = env.New(env.Deps{
		Profile:             opts.profile,
		ConfigPath:          opts.configPath,
		AppUpdateConfigPath: opts.appUpdateConfigPath,
		Exe:                 opts.exe,
		Origin:              opts.origin,
		InstanceID:          opts.instanceID,
		Token:               opts.token,
		DesktopEntry:        opts.desktopEntry,
		ControlPublished:    opts.controlPublished,
		Identity:            opts.identity,
		Store:               opts.store,
		Logger:              domainLogger("env"),
		Assets:              assets,
		Events:              s.hub,
		Safety:              &safetyBridge{s},
		Proxy:               &proxyBridge{s},
		Browser:             &browserBridge{s},
		Display:             &displayBridge{s},
		Projects:            &projectBridge{s},
		Terminals:           &terminalBridge{s},
		Mobile:              &mobileBridge{s},
		Auth:                s.auth,
		OnBeforeStop: func() {
			if s.browserSvc != nil && s.browserSvc.IsHostBrowserMode() {
				s.browserSvc.ClearGuestOpenReverseBridge(context.Background())
				s.browserSvc.CloseActiveProxyConnections()
				pushCtx, pushCancel := context.WithTimeout(context.Background(), 3*time.Second)
				_ = s.browserSvc.PushRuntimePolicy(pushCtx)
				pushCancel()
			}
			if s.providersSvc != nil {
				s.providersSvc.StopBridgeAndResetSync()
			}
			if s.ideSvc != nil {
				s.ideSvc.ResetRuntimeCache()
			}
		},
		OnAttached: func(ctx context.Context) {
			if s.accountsSvc != nil {
				_, _ = s.accountsSvc.SyncConcurrentAccountExits(ctx)
			}
			if s.browserSvc != nil && s.browserSvc.IsHostBrowserMode() {
				_ = s.browserSvc.SyncGuestOpenReverseBridge(ctx)
				_ = s.browserSvc.PushRuntimePolicy(ctx)
			}
			if s.providersSvc != nil {
				provCtx, provCancel := context.WithTimeout(ctx, 10*time.Second)
				_ = s.providersSvc.EnsureActiveBridge(provCtx)
				provCancel()
			}
		},
		OnAppearanceSaved: func(ctx context.Context, variant, colorTheme string, colors map[string]string) {
			if s.ideSvc != nil {
				s.ideSvc.SyncAppearanceTheme(ctx, variant, colorTheme, colors)
			}
		},
		HasActiveIDESessions: func() bool {
			return s.ideSvc != nil && s.ideSvc.HasActiveSessions()
		},
		DiagnosticRuntimeExtras: func() map[string]any {
			extras := map[string]any{}
			if s.providersSvc != nil && s.providersSvc.Bridge() != nil {
				running, lastErr := s.providersSvc.Bridge().Status()
				extras["provider_bridge_running"] = running
				if lastErr != "" {
					extras["provider_bridge_error"] = diagnostics.Redact(lastErr)
				}
			}
			return extras
		},
		Shutdown: s.triggerShutdown,
	})

	s.proxySvc = proxy.New(proxy.Deps{
		Runtime: s.envSvc,
		Jobs:    s.envSvc,
		Prefs:   s.envSvc,
		Guest:   s.envSvc,
		Env:     s.envSvc,
		Safety:  &safetyBridge{s},
		Logger:  domainLogger("proxy"),
		OnNetworkLost: func(lost bool) {
			if s.safetySvc != nil {
				s.safetySvc.SetProxyNetworkLost(lost)
			}
		},
		OnExitNodeChanged: func(ctx context.Context, prevNode, nextNode string) {
			if s.providersSvc != nil {
				s.providersSvc.CloseIdleConnections()
			}
			s.quiesceMismatchedAccountSessions(ctx, prevNode, nextNode)
		},
	})
	s.safetySvc = safety.New(safety.Deps{
		Runtime:  s.envSvc,
		Jobs:     s.envSvc,
		Prefs:    s.envSvc,
		Guest:    s.envSvc,
		GuestAPI: &browserBridge{s},
		Env:      s.envSvc,
		Proxy:    s.proxySvc,
		Browser:  &browserBridge{s},
		Projects: &projectBridge{s},
		Accounts: &accountBridge{s},
		Terminal: &terminalBridge{s},
		Auth:     s.auth,
		Events:   s.hub,
		Assets:   assets,
		Logger:   domainLogger("safety"),
		OnGatePublished: func(state cage.GateStatus) {
			if s.providersSvc != nil {
				s.providersSvc.CloseIdleConnections()
			}
			if s.browserSvc != nil {
				if state.Mode == cage.GateClosed {
					s.browserSvc.CloseActiveProxyConnections()
				}
				if s.browserSvc.IsHostBrowserMode() {
					pushCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					_ = s.browserSvc.PushRuntimePolicy(pushCtx)
					cancel()
				}
			}
		},
	})
	s.displaySvc = display.New(display.Deps{
		Runtime:  s.envSvc,
		Guest:    s.envSvc,
		GuestAPI: &browserBridge{s},
		Assets:   assets,
		Logger:   domainLogger("display"),
	})
	s.browserSvc = browser.New(browser.Deps{
		Runtime:     s.envSvc,
		Preferences: s.envSvc,
		Guest:       s.envSvc,
		Projects:    &projectBridge{s},
		Files:       &filesBridge{s},
		Display:     s.displaySvc,
		Safety:      &safetyBridge{s},
		Events:      s.hub,
		IDEPort:     opts.idePort,
		ResolveHostEgressAccount: func(accountID string) string {
			if s.accountsSvc == nil {
				return accountID
			}
			return s.accountsSvc.ResolveHostBrowserEgressAccount(accountID)
		},
		Logger: domainLogger("browser"),
	})
	s.filesSvc = files.New(files.Deps{
		Runtime:          s.envSvc,
		Guest:            s.envSvc,
		GuestAPI:         s.browserSvc,
		Projects:         &projectBridge{s},
		Terminals:        &terminalBridge{s},
		Events:           s.hub,
		Jobs:             s.envSvc,
		Logger:           domainLogger("files"),
		SanitizeUpload:   core.MaybeSanitizeUpload,
		LinuxBrowserFile: s.browserSvc.ProxyLinuxBrowserFile,
	})
	s.clipboardSvc = clipboard.New(clipboard.Deps{
		Runtime:   s.envSvc,
		Guest:     s.envSvc,
		GuestAPI:  s.browserSvc,
		Files:     s.filesSvc,
		Browser:   s.browserSvc,
		Terminals: &terminalBridge{s},
		Logger:    domainLogger("clipboard"),
	})
	s.terminalSvc = terminal.New(terminal.Deps{
		Runtime:   s.envSvc,
		Prefs:     s.envSvc,
		Jobs:      s.envSvc,
		Guest:     s.envSvc,
		GuestAPI:  s.browserSvc,
		Projects:  &projectBridge{s},
		Accounts:  &accountBridge{s},
		Providers: &providerBridge{s},
		Mobile:    &mobileBridge{s},
		Logger:    domainLogger("terminal"),
	})
	s.accountsSvc = accounts.New(accounts.Deps{
		Runtime:                     s.envSvc,
		Prefs:                       s.envSvc,
		Guest:                       s.envSvc,
		Jobs:                        s.envSvc,
		Safety:                      s.safetySvc,
		Browser:                     s.browserSvc,
		Terminals:                   s.terminalSvc,
		Mobile:                      &mobileBridge{s},
		Events:                      s.hub,
		Assets:                      assets,
		ExitSwitcher:                s.proxySvc.SelectExitNode,
		ExitSwitcherWithBeforeCheck: s.proxySvc.SelectExitNodeWithBeforeCheck,
		SyncDedicatedListeners:      s.proxySvc.SyncDedicatedListeners,
		IDEAccountSwitcher: func(ctx context.Context, accountID string) error {
			if s.ideSvc == nil {
				return nil
			}
			return s.ideSvc.SwitchAccount(ctx, accountID)
		},
		Logger: domainLogger("accounts"),
	})
	s.mobileSvc = mobile.New(mobile.Deps{
		Runtime:      s.envSvc,
		Prefs:        s.envSvc,
		Guest:        s.envSvc,
		Jobs:         s.envSvc,
		DisplayViews: s.displaySvc,
		Safety:       s.safetySvc,
		Browser:      s.browserSvc,
		Projects:     &projectBridge{s},
		Terminals:    s.terminalSvc,
		Accounts:     s.accountsSvc,
		Providers:    &providerBridge{s},
		Auth:         s.auth,
		Events:       s.hub,
		Assets:       assets,
		Logger:       domainLogger("mobile"),
	})
	s.remoteSvc = remote.New(remote.Deps{
		Runtime:                        s.envSvc,
		Auth:                           s.auth,
		Jobs:                           s.envSvc,
		Safety:                         s.safetySvc,
		Env:                            s.envSvc,
		Terminal:                       s.terminalSvc,
		Mobile:                         s.mobileSvc,
		Identity:                       opts.identity,
		InstanceID:                     opts.instanceID,
		IDEPort:                        opts.idePort,
		IDEOrigin:                      opts.ideOrigin,
		HandleIDEGateway:               s.handleIDEGateway,
		Local:                          opts.localDesktop,
		DiagnosticMu:                   s.envSvc.OpLocker(),
		MergeDesktopDiagnosticResponse: s.envSvc.AddDesktopDiagnosticResponse,
		HandoffLocked:                  s.envSvc.HandoffLocked,
		OnHostBrowserRegistered: func(rawURL, token, mode string) error {
			if s.browserSvc == nil {
				return errors.New("浏览器控制服务未就绪")
			}
			if err := s.browserSvc.SetHostBrowser(rawURL, token, mode); err != nil {
				return err
			}
			if s.envSvc != nil {
				s.envSvc.PublishStatus()
			}
			return nil
		},
		OnSelectionChanged: func() {
			if s.ideSvc != nil {
				s.ideSvc.ResetRelaySessions()
			}
		},
		Logger: domainLogger("remote"),
	})
	s.projectsSvc = projects.New(projects.Deps{
		Runtime:  s.envSvc,
		Prefs:    s.envSvc,
		Auth:     s.auth,
		Jobs:     s.envSvc,
		Guest:    s.envSvc,
		Proxy:    s.proxySvc,
		Browser:  s.browserSvc,
		Terminal: s.terminalSvc,
		Mobile:   s.mobileSvc,
		Assets:   assets,
		Logger:   domainLogger("projects"),
		OnProjectsChanged: func(removed []string) {
			if s.ideSvc != nil {
				s.ideSvc.HandleProjectsChanged(removed)
			}
			if s.envSvc != nil {
				s.envSvc.PublishStatus()
			}
		},
	})
	s.ideSvc = ide.New(ide.Deps{
		Runtime:         s.envSvc,
		Guest:           s.envSvc,
		Projects:        &projectBridge{s},
		Accounts:        &accountBridge{s},
		Providers:       &providerBridge{s},
		Events:          s.hub,
		Logger:          domainLogger("ide"),
		IDEPort:         opts.idePort,
		IDEOrigin:       opts.ideOrigin,
		WorkbenchOrigin: opts.origin,
		DesktopEntry:    opts.desktopEntry,
	})
	s.providersSvc = providers.New(providers.Deps{
		Runtime:         s.envSvc,
		Guest:           s.envSvc,
		IDE:             &ideProviderBridge{s},
		Events:          s.hub,
		Logger:          domainLogger("providers"),
		WorkbenchOrigin: opts.origin,
		IDEOrigin:       opts.ideOrigin,
		NetworkPaused: func() bool {
			return s.safetySvc != nil && s.safetySvc.NetworkPaused()
		},
		EgressGateCheck: func(ctx context.Context) error {
			if s.safetySvc == nil {
				return errors.New("外网安全服务未就绪")
			}
			if s.safetySvc.NetworkPaused() {
				return errors.New("当前外网已暂停")
			}
			client, err := s.safetySvc.GateClient()
			if err != nil {
				if snap := s.safetySvc.SafetySnapshot(); snap.Gate != nil && snap.Gate.Mode != cage.GateOpen {
					if reason := strings.TrimSpace(snap.Gate.Reason); reason != "" {
						return fmt.Errorf("外网安全门控未放行（%s）", reason)
					}
					return errors.New("外网安全门控未放行，请先完成安全检查")
				}
				return errors.New("外网安全门控未就绪，请先启动隔离环境并完成安全检查")
			}
			checkCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
			defer cancel()
			state, err := client.Status(checkCtx)
			if err != nil {
				return errors.New("无法验证外网安全门控状态，已拒绝代理连接")
			}
			if state.Mode != cage.GateOpen || state.Fault {
				if reason := strings.TrimSpace(state.Reason); reason != "" {
					return fmt.Errorf("外网安全门控未放行（%s）", reason)
				}
				return errors.New("外网安全门控未放行，请先完成安全检查")
			}
			if !state.Until.IsZero() && !time.Now().Before(state.Until) {
				return errors.New("外网安全门控授权已到期，请重新完成安全检查")
			}
			return nil
		},
		OnProviderSessionSwitch: func(activeMode, activeProviderID string) {
			if s.terminalSvc != nil {
				s.terminalSvc.CloseMismatchedProviderTerminals(activeMode, activeProviderID)
			}
		},
	})
	return s
}

type providerBridge struct{ s *Server }

func (b *providerBridge) ActiveProvider() core.ActiveProviderInfo {
	if b.s.providersSvc == nil {
		return core.ActiveProviderInfo{}
	}
	return b.s.providersSvc.ActiveProvider()
}

func (b *providerBridge) EnsureActiveBridge(ctx context.Context) error {
	if b.s.providersSvc == nil {
		return nil
	}
	return b.s.providersSvc.EnsureActiveBridge(ctx)
}

func (b *providerBridge) DeactivateForAccountSwitch(ctx context.Context) error {
	if b.s.providersSvc == nil {
		return nil
	}
	return b.s.providersSvc.DeactivateForAccountSwitch(ctx)
}

type ideProviderBridge struct{ s *Server }

func (b *ideProviderBridge) PublishStatus(ctx context.Context) {
	if b.s.ideSvc != nil {
		b.s.ideSvc.PublishStatus(ctx)
	}
}

func (b *ideProviderBridge) ActiveAccountID() string {
	if b.s.ideSvc == nil {
		return "default"
	}
	return b.s.ideSvc.ActiveAccountID()
}

func (b *ideProviderBridge) RestoreAccountEnv(ctx context.Context) error {
	if b.s.ideSvc == nil {
		return nil
	}
	return b.s.ideSvc.RestoreAccountEnv(ctx)
}

func (b *ideProviderBridge) InvalidateStateAfterProviderChange(ctx context.Context) {
	if b.s.ideSvc != nil {
		b.s.ideSvc.InvalidateStateAfterProviderChange(ctx)
	}
}

func (b *ideProviderBridge) WaitForHealthz(ctx context.Context, timeout time.Duration) bool {
	if b.s.ideSvc == nil {
		return false
	}
	return b.s.ideSvc.WaitForHealthz(ctx, timeout)
}

func (s *Server) handleIDEGateway(c *gin.Context, session *remote.Session) bool {
	return s.ideSvc != nil && session != nil && s.ideSvc.HandleGatewayRoute(c, session.Origin, session.Client)
}

const quiesceBrowserRestartAndWaitScript = "if sudo -n systemctl is-active --quiet ws-browser; then " +
	"sudo -n systemctl restart ws-browser >/dev/null 2>&1 && " +
	"for _ in $(seq 1 30); do if (echo >/dev/tcp/127.0.0.1/18500) 2>/dev/null; then break; fi; sleep 0.1; done && " +
	"printf restarted; fi"

func quiesceBrowserOnExitSwitch(ctx context.Context, prepared bool, execFn func(context.Context, string) ([]byte, error)) bool {
	if execFn == nil {
		return false
	}
	_, _ = execFn(ctx, "sudo -n resolvectl flush-caches 2>/dev/null || true")
	if prepared {
		return false
	}
	if out, err := execFn(ctx, quiesceBrowserRestartAndWaitScript); err == nil && strings.Contains(string(out), "restarted") {
		return true
	}
	return false
}

// quiesceMismatchedAccountSessions closes live Claude terminals, managed shells,
// ws-ide, and refreshes the isolated browser + guest DNS cache whenever the exit
// node changes, preventing cross-account IP correlation once the egress gate reopens.
func (s *Server) quiesceMismatchedAccountSessions(ctx context.Context, prevNode, nextNode string) {
	if s.accountsSvc == nil {
		return
	}
	stoppedTerms := 0
	if s.terminalSvc != nil {
		for _, snap := range s.terminalSvc.TerminalSnapshots() {
			if closed, _ := snap["closed"].(bool); closed {
				continue
			}
			termID, _ := snap["id"].(string)
			if termID == "" {
				continue
			}
			accountID, _ := snap["claude_account_id"].(string)
			source, _ := snap["claude_account_source"].(string)
			ws, _ := snap["workspace"].(string)
			var mismatch error
			if accountID != "" {
				mismatch = s.accountsSvc.ClaudeExitBindingErrorByID(accountID)
			} else if source == "default" {
				mismatch = s.accountsSvc.DefaultAccountBindingError()
			} else if ws != "" {
				if shellSel := s.accountsSvc.DefaultManagedShellAccount(ws); shellSel.ID != "" {
					mismatch = s.accountsSvc.ClaudeExitBindingErrorByID(shellSel.ID)
				} else if shellSel.GuestID == "default" {
					mismatch = s.accountsSvc.DefaultAccountBindingError()
				}
			}
			if mismatch != nil {
				s.terminalSvc.Remove(termID)
				stoppedTerms++
			}
		}
	}
	stoppedIDE := false
	if s.ideSvc != nil {
		stoppedIDE = s.ideSvc.StopIfAccountMismatched(ctx)
	}
	quiescedBrowser := false
	if s.browserSvc != nil && s.browserSvc.IsHostBrowserMode() {
		qCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		if s.envSvc != nil && s.envSvc.IsReady() {
			_, _ = s.envSvc.GuestQuick(qCtx, "sudo -n resolvectl flush-caches 2>/dev/null || true")
		}
		s.browserSvc.CloseActiveProxyConnections()
		_ = s.browserSvc.PushRuntimePolicy(qCtx)
		cancel()
		quiescedBrowser = true
	} else if s.envSvc != nil && s.envSvc.IsReady() {
		qCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		// Flush guest systemd-resolved cache and recycle ws-browser only when it is
		// currently active and not already freshly restarted for the target account by
		// an in-flight atomic account switch, then wait for 127.0.0.1:18500 so the
		// subsequent safety /audit probe never hits a transient 503.
		quiescedBrowser = quiesceBrowserOnExitSwitch(qCtx, s.accountsSvc.BrowserPreparedForExitSwitch(), s.envSvc.GuestQuick)
		cancel()
	}
	if stoppedTerms > 0 || stoppedIDE || quiescedBrowser {
		s.logger.Info("quiesced exit-mismatched Claude sessions on proxy node switch",
			slog.String("source", "anti-ban"),
			slog.String("prev_node", prevNode),
			slog.String("next_node", nextNode),
			slog.Int("stopped_terminals", stoppedTerms),
			slog.Bool("stopped_ide", stoppedIDE),
			slog.Bool("quiesced_browser", quiescedBrowser),
		)
	}
}

func (s *Server) triggerShutdown() {
	s.shutdownMu.Lock()
	fn := s.shutdownFn
	s.shutdownMu.Unlock()
	if fn != nil {
		fn()
		return
	}
	if s.envSvc != nil {
		s.envSvc.BeginClose()
	}
}

func (s *Server) setShutdownFn(fn func()) {
	s.shutdownMu.Lock()
	s.shutdownFn = fn
	s.shutdownMu.Unlock()
}

func (s *Server) startControlPushLoops() {
	base := context.Background()
	if s.envSvc != nil {
		base = s.envSvc.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(base)
	s.bgCancel = cancel
	s.bgGroup.Go(func() error {
		_ = s.browserSvc.RunEventLoop(ctx)
		return nil
	})
	s.bgGroup.Go(func() error {
		_ = s.filesSvc.RunDesktopPollLoop(ctx)
		return nil
	})
	if s.ideSvc != nil {
		s.bgGroup.Go(func() error {
			_ = s.ideSvc.RunSessionPollLoop(ctx)
			return nil
		})
	}
	if s.providersSvc != nil {
		s.bgGroup.Go(func() error {
			_ = s.providersSvc.RunBridgeMonitorLoop(ctx)
			return nil
		})
	}
}

// Close shuts down background push loops, Control WS hub, and all domain services.
func (s *Server) Close() error {
	s.closeOnce.Do(func() {
		if s.bgCancel != nil {
			s.bgCancel()
		}
		_ = s.bgGroup.Wait()
		if s.hub != nil {
			s.hub.Close()
		}
		var errs []error
		if s.envSvc != nil {
			errs = append(errs, s.envSvc.Close())
		}
		if s.remoteSvc != nil {
			errs = append(errs, s.remoteSvc.Close())
		}
		if s.mobileSvc != nil {
			errs = append(errs, s.mobileSvc.Close())
		}
		if s.accountsSvc != nil {
			errs = append(errs, s.accountsSvc.Close())
		}
		if s.filesSvc != nil {
			errs = append(errs, s.filesSvc.Close())
		}
		if s.clipboardSvc != nil {
			s.clipboardSvc.Close()
		}
		if s.browserSvc != nil {
			s.browserSvc.Close()
		}
		if s.proxySvc != nil {
			errs = append(errs, s.proxySvc.Close())
		}
		if s.safetySvc != nil {
			errs = append(errs, s.safetySvc.Close())
		}
		if s.projectsSvc != nil {
			errs = append(errs, s.projectsSvc.Close())
		}
		if s.terminalSvc != nil {
			errs = append(errs, s.terminalSvc.Close())
		}
		if s.ideSvc != nil {
			errs = append(errs, s.ideSvc.Close())
		}
		if s.providersSvc != nil {
			errs = append(errs, s.providersSvc.Close())
		}
		s.closeErr = errors.Join(errs...)
	})
	return s.closeErr
}

func (s *Server) cookieName() string  { return s.auth.CookieName() }
func (s *Server) issueTicket() string { return s.auth.IssueTicket() }

func (s *Server) setOrigin(origin string) {
	s.origin = origin
	if s.auth != nil {
		s.auth.origin = origin
	}
	if s.hub != nil {
		s.hub.SetOrigin(origin)
	}
	if s.envSvc != nil {
		s.envSvc.SetOrigin(origin)
	}
	if s.ideSvc != nil {
		s.ideSvc.SetOrigin(origin)
	}
	if s.providersSvc != nil {
		s.providersSvc.SetWorkbenchOrigin(origin)
	}
}

func (s *Server) setProfilePaths(profile, configPath, exe string) {
	s.profile = profile
	s.configPath = configPath
	s.exe = exe
	if s.envSvc != nil {
		s.envSvc.SetProfilePaths(profile, configPath, exe)
	}
}

// HealthResponse is returned by GET /healthz.
type HealthResponse struct {
	Ready bool `json:"ready"`
}

// SessionTokenRequest authenticates POST /api/session, /api/launch, and /api/handoff.
type SessionTokenRequest struct {
	Token string `json:"token" binding:"required"`
}

// OKResponse acknowledges session cookie establishment.
type OKResponse struct {
	OK bool `json:"ok"`
}

func (s *Server) registry() *openapi.Registry {
	reg := openapi.NewRegistry("LadyBox Workbench API", version.Version)
	reg.RegisterBuiltinEndpoints()
	s.hub.RegisterRoutes(reg)
	reg.RegisterSchema("ControlWsIdeStatusPayload", ide.IDEStatusEventPayload{})

	// Root bootstrap and health endpoints (single-owner across desktop, client-only, and workload).
	reg.GET("/healthz", openapi.Operation{
		OperationID: "healthz",
		Summary:     "Check whether the workbench HTTP server is ready",
		Tags:        []string{"health"},
		Response:    HealthResponse{},
	}, func(c *gin.Context) {
		c.JSON(http.StatusOK, HealthResponse{Ready: true})
	})
	reg.POST("/api/launch", openapi.Operation{
		OperationID: "launchWorkbench",
		Summary:     "Exchange controller launcher token for an ephemeral session URL ticket",
		Tags:        []string{"session"},
		Request:     SessionTokenRequest{},
		Response:    core.LaunchResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnauthorized},
	}, func(c *gin.Context) {
		if !s.envSvc.LauncherAuthenticated(c) {
			return
		}
		c.JSON(http.StatusOK, core.LaunchResponse{
			ConfigPath:     s.configPath,
			DesktopGateway: s.desktopEntry,
			URL:            s.origin + "/?launch=" + core.RandomToken()[:8] + "#" + s.auth.IssueTicket(),
			IDEPort:        s.idePort,
			IDEOrigin:      s.ideOrigin,
			Controller:     s.identity,
		})
	})
	if s.desktopEntry {
		reg.POST("/api/handoff", openapi.Operation{
			OperationID: "handoffWorkbench",
			Summary:     "Gracefully hand off and shut down desktop controller",
			Tags:        []string{"session"},
			Request:     SessionTokenRequest{},
			Response:    remote.HandoffStoppingResponse{},
			Errors:      []int{http.StatusBadRequest, http.StatusUnauthorized},
		}, s.remoteSvc.HandoffEntry)
	} else {
		reg.POST("/api/handoff", openapi.Operation{
			OperationID: "handoffWorkbench",
			Summary:     "Gracefully hand off and shut down local workload controller",
			Tags:        []string{"session"},
			Request:     SessionTokenRequest{},
			Response:    remote.HandoffStoppingResponse{},
			Errors:      []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusConflict},
		}, s.envSvc.Handoff)
	}
	reg.POST("/api/session", openapi.Operation{
		OperationID: "createSession",
		Summary:     "Exchange launch ticket for HttpOnly localhost session cookie",
		Tags:        []string{"session"},
		Request:     SessionTokenRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnauthorized},
	}, func(c *gin.Context) {
		var v SessionTokenRequest
		if !core.ReadJSON(c, &v) {
			return
		}
		if !s.auth.ConsumeTicket(v.Token) {
			core.AbortError(c, http.StatusUnauthorized, "访问凭证无效，请从 LadyBox 应用重新打开。")
			return
		}
		c.SetSameSite(http.SameSiteStrictMode)
		c.SetCookie(s.auth.CookieName(), s.session, 86400*30, "/", "", false, true)
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})

	// Domain subpackages.
	s.envSvc.RegisterRoutes(reg)
	s.proxySvc.RegisterRoutes(reg)
	s.safetySvc.RegisterRoutes(reg)
	s.displaySvc.RegisterRoutes(reg)
	s.browserSvc.RegisterRoutes(reg)
	s.filesSvc.RegisterRoutes(reg)
	s.clipboardSvc.RegisterRoutes(reg)
	s.terminalSvc.RegisterRoutes(reg)
	s.accountsSvc.RegisterRoutes(reg)
	s.mobileSvc.RegisterRoutes(reg)
	s.projectsSvc.RegisterRoutes(reg)
	s.remoteSvc.RegisterRoutes(reg)
	if s.ideSvc != nil {
		s.ideSvc.RegisterRoutes(reg)
	}
	if s.providersSvc != nil {
		s.providersSvc.RegisterRoutes(reg)
	}

	return reg
}

func (s *Server) handler() http.Handler {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(
		core.HostCheck(s.origin),
		core.SecurityHeaders(s.origin, s.ideOrigin),
		core.OriginCheck(s.origin),
		core.SlogRecovery(s.logger),
		core.SlogLogger(s.logger, func(status int, method, route, path string) {
			if s.store != nil {
				_ = s.store.Record("warn", "http", fmt.Sprintf("%s %s returned %d", method, route, status))
			}
		}),
		func(c *gin.Context) {
			path := c.Request.URL.Path
			if (strings.HasPrefix(path, "/api/desktop-local/") && s.desktopEntry) ||
				(path == "/api/desktop-owner" && !s.desktopEntry) ||
				(path == "/api/remote/manifest" && s.desktopEntry) {
				core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
				return
			}
			c.Next()
		},
		core.SessionAuth(s.auth.CookieName(), s.session),
		core.InterruptOnCancel(),
		core.PlatformGuard(core.PlatformGuardConfig{
			DesktopEntry: s.desktopEntry,
			CheckStorage: func() error {
				if s.envSvc == nil {
					return nil
				}
				return s.envSvc.RequireStorageReady()
			},
			HandleRemote: func(c *gin.Context) bool {
				if s.remoteSvc == nil {
					return false
				}
				if s.desktopEntry && s.envSvc != nil {
					orig := c.Request
					ctx, cancel := context.WithCancel(orig.Context())
					lifetimeDone := make(chan struct{})
					stopLifetime := context.AfterFunc(s.envSvc.LifetimeContext(), func() {
						defer close(lifetimeDone)
						cancel()
						controller := http.NewResponseController(c.Writer)
						_ = controller.SetReadDeadline(time.Now())
						_ = controller.SetWriteDeadline(time.Now())
						if orig.Body != nil {
							_ = orig.Body.Close()
						}
					})
					c.Request = orig.WithContext(ctx)
					handled := s.remoteSvc.RouteRemote(c)
					if !stopLifetime() {
						<-lifetimeDone
					}
					cancel()
					if !handled {
						c.Request = orig
					}
					return handled
				}
				return s.remoteSvc.RouteRemote(c)
			},
			BeginActivity: func(ctx context.Context) (context.Context, func(), error) {
				if s.envSvc == nil {
					return ctx, func() {}, nil
				}
				return s.envSvc.BeginActivity(ctx)
			},
			HasTrustedView: s.auth.HasTrustedView,
		}),
		core.InterruptOnCancel(),
	)

	reg := s.registry()
	reg.Mount(r)

	webFS, _ := fs.Sub(assets, "web")
	fileServer := http.FileServer(http.FS(webFS))
	r.NoRoute(func(c *gin.Context) {
		if !strings.HasPrefix(c.Request.URL.Path, "/api/") &&
			(c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead) {
			fileServer.ServeHTTP(c.Writer, c.Request)
			return
		}
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
	})
	return r
}

// BuildOpenAPISpec returns the complete OpenAPI 3.1.0 specification covering all workbench routes,
// suitable for writing ui/openapi.json.
func BuildOpenAPISpec() *openapi.Spec {
	s := newServer(serverOptions{
		origin: "http://localhost:17777",
	})
	defer func() { _ = s.Close() }()
	return s.registry().Spec()
}

// ExportOpenAPISpec writes the complete OpenAPI 3.1.0 specification to destination.
func ExportOpenAPISpec(destination string) error {
	s := newServer(serverOptions{
		origin: "http://localhost:17777",
	})
	defer func() { _ = s.Close() }()
	return s.registry().WriteSpec(destination)
}

// Serve runs the local workbench HTTP controller for configPath.
func Serve(configPath string) error { return serve(configPath, "") }

// ServeDesktop is the desktop window's connection gateway. Its control lock and
// logs live separately from the workload it may later attach to.
func ServeDesktop(fullConfigPath string) error {
	return serve(core.DesktopConfigPath(fullConfigPath), fullConfigPath)
}

func serve(configPath string, fullConfigPath string) (returned error) {
	store := diagnostics.New(filepath.Dir(configPath))
	diagnostics.SetDefault(store)
	if err := store.Clean(); err != nil {
		return err
	}

	logger := core.NewDomainLogger(store, "controller")
	logger.Info("service starting")
	defer logger.Info("service stopped")

	profile := filepath.Dir(configPath)
	if err := host.EnsurePrivateDir(profile); err != nil {
		return err
	}
	if _, explicit := os.LookupEnv("AGENT_VM_NOTIFY"); !explicit {
		_ = os.Setenv("AGENT_VM_NOTIFY", "0")
	}
	lock, err := core.OpenControllerLock(profile, os.O_CREATE|os.O_RDWR)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = core.LockControllerForStart(lock); err != nil {
		if core.ControllerLockContended(err) {
			return errors.New("此配置已有工作台服务正在运行")
		}
		return fmt.Errorf("无法锁定工作台控制文件: %w", err)
	}
	if err := host.ProtectFile(lock.Name()); err != nil {
		return err
	}
	if err := store.ImportLegacy(filepath.Dir(configPath)); err != nil {
		logger.Warn("legacy log import failed", slog.Any("error", err))
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	listener, port, err := env.ListenController(profile)
	if err != nil {
		logger.Error("listen failed", slog.Any("error", err))
		return err
	}
	defer listener.Close()

	ideListener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		logger.Error("ide listen failed", slog.Any("error", err))
		return err
	}
	defer ideListener.Close()
	idePort := ideListener.Addr().(*net.TCPAddr).Port
	ideOrigin := fmt.Sprintf("http://localhost:%d", idePort)

	desktopEntry := fullConfigPath != ""
	appUpdateConfigPath := configPath
	if fullConfigPath != "" {
		appUpdateConfigPath = fullConfigPath
	}
	workload := !desktopEntry

	var (
		instanceID   string
		localDesktop remote.DesktopLocalController
	)
	if desktopEntry {
		localDesktop = remote.NewDesktopLocalController(fullConfigPath, exe)
	}
	if workload {
		instanceID, err = remote.EnsureRemoteInstance(profile)
		if err != nil {
			return err
		}
	}

	identity, err := core.CurrentController()
	if err != nil {
		return err
	}
	origin := fmt.Sprintf("http://localhost:%d", port)
	s := newServer(serverOptions{
		profile:             profile,
		configPath:          configPath,
		appUpdateConfigPath: appUpdateConfigPath,
		exe:                 exe,
		origin:              origin,
		idePort:             idePort,
		ideOrigin:           ideOrigin,
		instanceID:          instanceID,
		token:               core.RandomToken(),
		session:             core.RandomToken(),
		desktopEntry:        desktopEntry,
		controlPublished:    workload,
		identity:            identity,
		store:               store,
		localDesktop:        localDesktop,
	})
	defer func() {
		if workload {
			returned = errors.Join(returned, s.Close())
		} else {
			_ = s.Close()
		}
	}()

	if workload {
		if err = s.envSvc.PrepareEnvironment(); err != nil {
			_ = s.envSvc.FailStorageRecovery(err)
		}
		_ = s.safetySvc.RestoreNetworkIntent()
		if _, e := os.Stat(configPath); os.IsNotExist(e) {
			if err = core.WritePrivate(configPath, core.DefaultConfig()); err != nil {
				return err
			}
		} else if _, e := core.LoadConfig(configPath); cage.IsCorruptJSON(e) {
			if _, qErr := cage.QuarantineCorruptJSON(configPath); qErr != nil {
				return qErr
			}
			if err = core.WritePrivate(configPath, core.DefaultConfig()); err != nil {
				return err
			}
		}
		if cfg, e := core.LoadConfig(configPath); e != nil {
			_ = s.proxySvc.CloseProxyGate("尚未配置有效节点，外网保持关闭")
		} else if cfg.RequireManagedProxy(profile) != nil {
			_ = s.proxySvc.CloseProxyGate("未配置代理，隔离环境当前以离线模式运行；需要联网或登录账号时请先配置代理")
		}
		if s.safetySvc.NetworkPaused() {
			_ = s.proxySvc.CloseProxyGate("网络保持暂停，请手动恢复后再联网")
		}
		if s.projectsSvc != nil {
			_, _ = s.projectsSvc.ProjectGroups()
		}
		s.envSvc.StartMonitors()
		s.startControlPushLoops()
	}

	if err = core.WritePrivate(filepath.Join(profile, "control.json"), core.ControlFile{
		Port:       port,
		IDEPort:    idePort,
		IDEOrigin:  ideOrigin,
		Token:      s.token,
		PID:        os.Getpid(),
		Controller: s.identity,
	}); err != nil {
		return err
	}
	if !workload {
		defer func() { _ = os.Remove(filepath.Join(profile, "control.json")) }()
	}

	serverErrors := store.Stream("http", "error")
	defer serverErrors.Close()
	httpSrv := &http.Server{
		ErrorLog:          slog.NewLogLogger(slog.NewTextHandler(serverErrors, nil), slog.LevelError),
		Handler:           s.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	defer httpSrv.Close()

	ideErrors := store.Stream("ide-http", "error")
	defer ideErrors.Close()
	ideHTTPSrv := &http.Server{
		ErrorLog:          slog.NewLogLogger(slog.NewTextHandler(ideErrors, nil), slog.LevelError),
		Handler:           s.ideSvc.ProxyHandler(),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
	defer ideHTTPSrv.Close()

	shutdownDone := make(chan struct{})
	var shutdownOnce sync.Once
	s.setShutdownFn(func() {
		shutdownOnce.Do(func() {
			defer close(shutdownDone)
			s.envSvc.BeginClose()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = httpSrv.Shutdown(ctx)
			_ = httpSrv.Close()
			_ = ideHTTPSrv.Shutdown(ctx)
			_ = ideHTTPSrv.Close()
		})
	})

	signals, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	serveDone := make(chan struct{})
	defer close(serveDone)
	go func() {
		select {
		case <-signals.Done():
			s.triggerShutdown()
		case <-serveDone:
		}
	}()

	go func() {
		if ideErr := ideHTTPSrv.Serve(ideListener); ideErr != nil && !errors.Is(ideErr, http.ErrServerClosed) {
			logger.Error("ide http server exited unexpectedly", slog.Any("error", ideErr))
		}
	}()

	err = httpSrv.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		<-shutdownDone
		return nil
	}
	return err
}
