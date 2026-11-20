package workbench

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guard"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/accounts"
	"github.com/sylvinus/agent-vm/internal/workbench/agent"
	"github.com/sylvinus/agent-vm/internal/workbench/browser"
	"github.com/sylvinus/agent-vm/internal/workbench/claudedesktop"
	"github.com/sylvinus/agent-vm/internal/workbench/clipboard"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/display"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
	"github.com/sylvinus/agent-vm/internal/workbench/files"
	"github.com/sylvinus/agent-vm/internal/workbench/mobile"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"github.com/sylvinus/agent-vm/internal/workbench/projects"
	"github.com/sylvinus/agent-vm/internal/workbench/proxy"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
	"github.com/sylvinus/agent-vm/internal/workbench/safety"
	"github.com/sylvinus/agent-vm/internal/workbench/tailnet"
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
	instanceID          string
	token               string
	session             string
	clientOnly          bool
	desktopEntry        bool
	windowsGuest        *guestos.WindowsProfile
	macosGuest          *guestos.MacOSProfile
	identity            core.ControllerIdentity
	store               *diagnostics.Store
	logger              *slog.Logger

	auth *serverAuth
	hub  *controlws.Hub

	envSvc           *env.Service
	proxySvc         *proxy.Service
	tailnetSvc       *tailnet.Service
	safetySvc        *safety.Service
	displaySvc       *display.Service
	browserSvc       *browser.Service
	filesSvc         *files.Service
	clipboardSvc     *clipboard.Service
	claudedesktopSvc *claudedesktop.Service
	terminalSvc      *terminal.Service
	accountsSvc      *accounts.Service
	mobileSvc        *mobile.Service
	remoteSvc        *remote.Service
	projectsSvc      *projects.Service
	agentSvc         *agent.Service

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
	instanceID          string
	token               string
	session             string
	clientOnly          bool
	desktopEntry        bool
	controlPublished    bool
	windowsGuest        *guestos.WindowsProfile
	macosGuest          *guestos.MacOSProfile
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
		instanceID:          opts.instanceID,
		token:               opts.token,
		session:             opts.session,
		clientOnly:          opts.clientOnly,
		desktopEntry:        opts.desktopEntry,
		windowsGuest:        opts.windowsGuest,
		macosGuest:          opts.macosGuest,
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
		ClientOnly:          opts.clientOnly,
		DesktopEntry:        opts.desktopEntry,
		ControlPublished:    opts.controlPublished,
		Identity:            opts.identity,
		WindowsGuest:        opts.windowsGuest,
		MacOSGuest:          opts.macosGuest,
		Store:               opts.store,
		Logger:              domainLogger("env"),
		Assets:              assets,
		Events:              s.hub,
		Safety:              &safetyBridge{s},
		Proxy:               &proxyBridge{s},
		Tailnet:             &tailnetBridge{s},
		Browser:             &browserBridge{s},
		Display:             &displayBridge{s},
		Projects:            &projectBridge{s},
		Desktop:             &desktopBridge{s},
		Terminals:           &terminalBridge{s},
		Mobile:              &mobileBridge{s},
		Auth:                s.auth,
		Shutdown:            s.triggerShutdown,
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
	})
	s.tailnetSvc = tailnet.New(tailnet.Deps{
		Runtime:  s.envSvc,
		Jobs:     s.envSvc,
		Guest:    s.envSvc,
		GuestAPI: &browserBridge{s},
		Logger:   domainLogger("tailnet"),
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
		Desktop:  &desktopBridge{s},
		Accounts: &accountBridge{s},
		Terminal: &terminalBridge{s},
		Tailnet:  s.tailnetSvc,
		Auth:     s.auth,
		Events:   s.hub,
		Assets:   assets,
		Logger:   domainLogger("safety"),
	})
	s.displaySvc = display.New(display.Deps{
		Runtime:  s.envSvc,
		Guest:    s.envSvc,
		GuestAPI: &browserBridge{s},
		Assets:   assets,
		Logger:   domainLogger("display"),
		NativeBrowserVNC: func(c *gin.Context) {
			s.browserSvc.NativeBrowserVNC(c)
		},
	})
	s.browserSvc = browser.New(browser.Deps{
		Runtime:     s.envSvc,
		Preferences: s.envSvc,
		Guest:       s.envSvc,
		Projects:    &projectBridge{s},
		Files:       &filesBridge{s},
		Display:     s.displaySvc,
		Desktop:     &desktopBridge{s},
		Events:      s.hub,
		Logger:      domainLogger("browser"),
	})
	s.filesSvc = files.New(files.Deps{
		Runtime:                s.envSvc,
		Guest:                  s.envSvc,
		GuestAPI:               s.browserSvc,
		Projects:               &projectBridge{s},
		Desktop:                &desktopBridge{s},
		Clipboard:              &clipboardBridge{s},
		Terminals:              &terminalBridge{s},
		Events:                 s.hub,
		Jobs:                   s.envSvc,
		Logger:                 domainLogger("files"),
		SanitizeUpload:         core.MaybeSanitizeUpload,
		LinuxBrowserFile:       s.browserSvc.ProxyLinuxBrowserFile,
		NativeBrowserFile:      s.browserSvc.NativeBrowserFile,
		NativeBrowserDownload:  s.browserSvc.DownloadNativeBrowserFile,
		OpenNativeFileDownload: core.OpenNativeFileDownload,
	})
	s.clipboardSvc = clipboard.New(clipboard.Deps{
		Runtime:                s.envSvc,
		Guest:                  s.envSvc,
		GuestAPI:               s.browserSvc,
		Files:                  s.filesSvc,
		Browser:                s.browserSvc,
		Desktop:                &desktopBridge{s},
		Terminals:              &terminalBridge{s},
		Logger:                 domainLogger("clipboard"),
		NativeBrowserRequest:   s.browserSvc.NativeBrowserRequest,
		NativeBrowserPasteData: s.browserSvc.NativeBrowserPasteData,
		MacOSPasteDesktopImage: s.filesSvc.MacOSPasteDesktopImage,
		ValidMacOSAttachment:   s.filesSvc.ValidMacOSAttachmentPath,
		WindowsSaveAttachment:  s.filesSvc.WindowsSaveAttachment,
	})
	s.claudedesktopSvc = claudedesktop.New(claudedesktop.Deps{
		Runtime:                  s.envSvc,
		Prefs:                    s.envSvc,
		Guest:                    s.envSvc,
		Jobs:                     s.envSvc,
		DisplayViews:             s.displaySvc,
		Safety:                   s.safetySvc,
		Browser:                  s.browserSvc,
		NativeBridge:             &claudedesktopNativeBridge{s},
		Events:                   s.hub,
		Logger:                   domainLogger("claudedesktop"),
		PasteMacOSDesktopImage:   s.filesSvc.MacOSPasteDesktopImage,
		ValidMacOSAttachmentPath: s.filesSvc.ValidMacOSAttachmentPath,
		WindowsSaveAttachment:    s.filesSvc.WindowsSaveAttachment,
	})
	s.terminalSvc = terminal.New(terminal.Deps{
		Runtime:  s.envSvc,
		Prefs:    s.envSvc,
		Jobs:     s.envSvc,
		Guest:    s.envSvc,
		GuestAPI: s.browserSvc,
		Projects: &projectBridge{s},
		Accounts: &accountBridge{s},
		Mobile:   &mobileBridge{s},
		Logger:   domainLogger("terminal"),
	})
	s.accountsSvc = accounts.New(accounts.Deps{
		Runtime:   s.envSvc,
		Prefs:     s.envSvc,
		Guest:     s.envSvc,
		Jobs:      s.envSvc,
		Safety:    s.safetySvc,
		Terminals: s.terminalSvc,
		Mobile:    &mobileBridge{s},
		Events:    s.hub,
		Assets:    assets,
		Logger:    domainLogger("accounts"),
	})
	s.mobileSvc = mobile.New(mobile.Deps{
		Runtime:      s.envSvc,
		Prefs:        s.envSvc,
		Guest:        s.envSvc,
		Jobs:         s.envSvc,
		DisplayViews: s.displaySvc,
		Safety:       s.safetySvc,
		Browser:      s.browserSvc,
		Desktop:      s.claudedesktopSvc,
		Projects:     &projectBridge{s},
		Terminals:    s.terminalSvc,
		Accounts:     s.accountsSvc,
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
		Local:                          opts.localDesktop,
		DiagnosticMu:                   s.envSvc.OpLocker(),
		MergeDesktopDiagnosticResponse: s.envSvc.AddDesktopDiagnosticResponse,
		HandoffLocked:                  s.envSvc.HandoffLocked,
		DrainClientShares:              func() { s.projectsSvc.DrainClientShares() },
		ClientProjectShares:            func(c *gin.Context) { s.projectsSvc.ClientProjectSharesHandler(c) },
		Logger:                         domainLogger("remote"),
	})
	s.projectsSvc = projects.New(projects.Deps{
		Runtime:  s.envSvc,
		Prefs:    s.envSvc,
		Auth:     s.auth,
		Jobs:     s.envSvc,
		Guest:    s.envSvc,
		Proxy:    s.proxySvc,
		Browser:  s.browserSvc,
		Desktop:  s.claudedesktopSvc,
		Terminal: s.terminalSvc,
		Mobile:   s.mobileSvc,
		Remote:   s.remoteSvc,
		Assets:   assets,
		Logger:   domainLogger("projects"),
	})
	s.agentSvc = agent.New(agent.Deps{
		Runtime: s.envSvc,
		Jobs:    s.envSvc,
		Prefs:   s.envSvc,
		Env:     s.envSvc,
		Browser: s.browserSvc,
		Auth:    s.auth,
		Remote:  s.remoteSvc,
		Logger:  domainLogger("agent"),
	})
	return s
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
}

// Close shuts down background push loops, Control WS hub, and all 15 domain services.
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
		if s.claudedesktopSvc != nil {
			errs = append(errs, s.claudedesktopSvc.Close())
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
		if s.tailnetSvc != nil {
			errs = append(errs, s.tailnetSvc.Close())
		}
		if s.terminalSvc != nil {
			errs = append(errs, s.terminalSvc.Close())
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
}

func (s *Server) setIdentity(id core.ControllerIdentity) {
	s.identity = id
	if s.envSvc != nil {
		s.envSvc.SetIdentity(id)
	}
	if s.remoteSvc != nil {
		s.remoteSvc.SetIdentity(id)
	}
}

func (s *Server) setWindowsGuest(p *guestos.WindowsProfile) {
	s.windowsGuest = p
	if s.envSvc != nil {
		s.envSvc.SetWindowsProfile(p)
	}
}

func (s *Server) setMacOSGuest(p *guestos.MacOSProfile) {
	s.macosGuest = p
	if s.envSvc != nil {
		s.envSvc.SetMacOSProfile(p)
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
			ClientOnly:     s.clientOnly,
			DesktopGateway: s.desktopEntry,
			URL:            s.origin + "/?launch=" + core.RandomToken()[:8] + "#" + s.auth.IssueTicket(),
			Controller:     s.identity,
		})
	})
	if s.desktopEntry || s.clientOnly {
		reg.POST("/api/handoff", openapi.Operation{
			OperationID: "handoffWorkbench",
			Summary:     "Gracefully hand off and shut down desktop or client controller",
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
			core.AbortError(c, http.StatusUnauthorized, "访问凭证无效，请从 Cage 应用重新打开。")
			return
		}
		c.SetSameSite(http.SameSiteStrictMode)
		c.SetCookie(s.auth.CookieName(), s.session, 86400*30, "/", "", false, true)
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})

	// Domain subpackages.
	s.agentSvc.RegisterRoutes(reg)
	s.envSvc.RegisterRoutes(reg)
	s.proxySvc.RegisterRoutes(reg)
	s.safetySvc.RegisterRoutes(reg)
	s.tailnetSvc.RegisterRoutes(reg)
	s.displaySvc.RegisterRoutes(reg)
	s.browserSvc.RegisterRoutes(reg)
	s.filesSvc.RegisterRoutes(reg)
	s.clipboardSvc.RegisterRoutes(reg)
	s.claudedesktopSvc.RegisterRoutes(reg)
	s.terminalSvc.RegisterRoutes(reg)
	s.accountsSvc.RegisterRoutes(reg)
	s.mobileSvc.RegisterRoutes(reg)
	s.projectsSvc.RegisterRoutes(reg)
	s.remoteSvc.RegisterRoutes(reg)

	return reg
}

func (s *Server) handler() http.Handler {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(
		core.HostCheck(s.origin),
		core.SecurityHeaders(s.origin),
		core.OriginCheck(s.origin),
		core.SlogRecovery(s.logger),
		core.SlogLogger(s.logger, func(status int, method, route, path string) {
			if s.store != nil {
				_ = s.store.Record("warn", "http", fmt.Sprintf("%s %s returned %d", method, route, status))
			}
		}),
		func(c *gin.Context) {
			path := c.Request.URL.Path
			if (strings.HasPrefix(path, "/api/desktop-local/") && (s.desktopEntry || s.clientOnly)) ||
				(path == "/api/desktop-owner" && !s.desktopEntry) ||
				(path == "/api/remote/manifest" && (s.desktopEntry || s.clientOnly)) {
				core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
				return
			}
			c.Next()
		},
		core.SessionAuth(s.auth.CookieName(), s.session),
		core.PlatformGuard(core.PlatformGuardConfig{
			ClientOnly:      s.clientOnly,
			DesktopEntry:    s.desktopEntry,
			HasWindowsGuest: s.windowsGuest != nil,
			WindowsRemote:   s.windowsGuest != nil && s.windowsGuest.Remote(),
			HasMacOSGuest:   s.macosGuest != nil,
			MacSetupPending: func() bool { return s.envSvc != nil && s.envSvc.MacSetupPending() },
			HasPendingMacOS: func() (bool, error) {
				pending, err := guestos.LoadInstallation(s.profile)
				if err != nil {
					return false, err
				}
				return pending != nil && pending.System == guestos.MacOS, nil
			},
			CheckStorage: func() error {
				if s.envSvc == nil {
					return nil
				}
				return s.envSvc.RequireStorageReady()
			},
			HandleRemote: func(c *gin.Context) bool {
				return s.remoteSvc != nil && s.remoteSvc.RouteRemote(c)
			},
			BeginActivity: func(ctx context.Context) (context.Context, func(), error) {
				if s.envSvc == nil {
					return ctx, func() {}, nil
				}
				return s.envSvc.BeginActivity(ctx)
			},
			HasTrustedView:   s.auth.HasTrustedView,
			HasRemoteWinView: s.auth.HasRemoteWindowsView,
			PairedPhoneRoom: func(c *gin.Context) context.Context {
				if s.mobileSvc == nil {
					return nil
				}
				return s.mobileSvc.PairedPhoneRoom(c)
			},
			HasPhoneHeader: func(c *gin.Context) bool {
				return c.GetHeader(mobilelink.PhoneRoomHeader) != ""
			},
			OnWindowsBlocked: func(c *gin.Context) {
				core.AbortErrorCode(c, http.StatusNotImplemented, "windows_unavailable", "Windows 客机尚未接通此功能")
			},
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
// including macOS-specific routes, suitable for writing ui/openapi.json.
func BuildOpenAPISpec() *openapi.Spec {
	s := newServer(serverOptions{
		origin:     "http://localhost:17777",
		macosGuest: &guestos.MacOSProfile{Instance: "openapi", User: "dev"},
	})
	defer func() { _ = s.Close() }()
	return s.registry().Spec()
}

// ExportOpenAPISpec writes the complete OpenAPI 3.1.0 specification to destination.
func ExportOpenAPISpec(destination string) error {
	s := newServer(serverOptions{
		origin:     "http://localhost:17777",
		macosGuest: &guestos.MacOSProfile{Instance: "openapi", User: "dev"},
	})
	defer func() { _ = s.Close() }()
	return s.registry().WriteSpec(destination)
}

// Serve runs the local workbench HTTP controller for configPath.
func Serve(configPath string) error { return serve(configPath, false, "") }

// ServeClient runs the lightweight SSH-client-only workbench HTTP controller.
func ServeClient(configPath string) error { return serve(configPath, true, "") }

// ServeDesktop is the desktop window's connection gateway. Its control lock and
// logs live separately from the workload it may later attach to.
func ServeDesktop(fullConfigPath string) error {
	return serve(core.DesktopConfigPath(fullConfigPath), false, fullConfigPath)
}

func serve(configPath string, clientOnly bool, fullConfigPath string) (returned error) {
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
	if reversesshfs.Guard == nil {
		if g, err := guard.Load(filepath.Join(profile, "state"), filepath.Base(profile)); err == nil {
			reversesshfs.Guard = g.Allow
		}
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

	desktopEntry := fullConfigPath != ""
	appUpdateConfigPath := configPath
	if fullConfigPath != "" {
		appUpdateConfigPath = fullConfigPath
	}
	workload := !desktopEntry && !clientOnly

	var (
		macosGuest   *guestos.MacOSProfile
		windowsGuest *guestos.WindowsProfile
		instanceID   string
		localDesktop remote.DesktopLocalController
		initStorage  error
	)
	if desktopEntry {
		if err = remote.ImportDesktopConnections(filepath.Dir(fullConfigPath), profile); err != nil {
			return err
		}
		localDesktop = remote.NewDesktopLocalController(fullConfigPath, exe)
	}
	if workload {
		if err = guestos.RecoverWindowsStorage(context.Background(), profile); err != nil {
			initStorage = err
		}
		macosGuest, err = guestos.LoadMacOSProfile(profile)
		if err != nil {
			return err
		}
		windowsGuest, err = guestos.LoadWindowsProfile(profile)
		if err != nil {
			return err
		}
		if macosGuest != nil && windowsGuest != nil {
			return errors.New("一个配置只能绑定一个客机系统")
		}
		if windowsGuest != nil {
			pending, err := guestos.WindowsCloneCleanupPending(profile)
			if err != nil {
				return err
			}
			if pending {
				windowsGuest = nil
			}
		}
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
		instanceID:          instanceID,
		token:               core.RandomToken(),
		session:             core.RandomToken(),
		clientOnly:          clientOnly,
		desktopEntry:        desktopEntry,
		controlPublished:    workload,
		windowsGuest:        windowsGuest,
		macosGuest:          macosGuest,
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

	if !desktopEntry {
		s.remoteSvc.SetRemote(false)
	}

	if workload {
		if initStorage != nil {
			_ = s.envSvc.FailStorageRecovery(initStorage)
		}
		if !s.envSvc.StorageRecoveryStatus().Required {
			if err = s.envSvc.PrepareEnvironment(); err != nil {
				if s.windowsGuest == nil {
					return err
				}
				_ = s.envSvc.FailStorageRecovery(err)
			}
		}
		_ = s.safetySvc.RestoreNetworkIntent()
		if _, e := os.Stat(configPath); os.IsNotExist(e) {
			if err = core.WritePrivate(configPath, core.DefaultConfig()); err != nil {
				return err
			}
		}
		if s.macosGuest != nil {
			_ = s.proxySvc.CloseProxyGate("控制服务已重新连接，外网等待重新检查")
		} else if cfg, e := core.LoadConfig(configPath); s.windowsGuest == nil && (e != nil || cfg.RequireManagedProxy(profile) != nil) {
			_ = s.proxySvc.CloseProxyGate("尚未配置有效节点，外网保持关闭")
		}
		if s.safetySvc.NetworkPaused() && s.windowsGuest == nil {
			_ = s.proxySvc.CloseProxyGate("网络保持暂停，请手动恢复后再联网")
		}
		s.envSvc.StartMonitors()
		s.startControlPushLoops()
		if err = s.mobileSvc.RestorePhone(); err != nil {
			logger.Warn("phone pairing restore failed", slog.Any("error", err))
		}
		defer s.mobileSvc.StopPhone()
	}

	if err = core.WritePrivate(filepath.Join(profile, "control.json"), core.ControlFile{
		Port:       port,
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

	err = httpSrv.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		<-shutdownDone
		return nil
	}
	return err
}
