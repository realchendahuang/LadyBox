package remote

import (
	"context"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.RemoteRouter = (*Service)(nil)

// OKResponse acknowledges a mutating client action.
type OKResponse struct {
	OK bool `json:"ok"`
}

// Deps supplies external dependencies required by the desktop gateway domain service.
type Deps struct {
	Runtime                        core.RuntimeContext
	Auth                           core.AuthProvider
	Jobs                           core.JobLauncher
	Safety                         core.SafetyController
	Env                            core.EnvLifecycle
	Terminal                       core.TerminalInspector
	Mobile                         core.MobileCoordinator
	Identity                       core.ControllerIdentity
	Profile                        string
	Origin                         string
	IDEPort                        int
	IDEOrigin                      string
	HandleIDEGateway               func(*gin.Context, *Session) bool
	OnSelectionChanged             func()
	InstanceID                     string
	Local                          DesktopLocalController
	DiagnosticMu                   core.TryLocker
	MergeDesktopDiagnosticResponse func(*http.Response) error
	HandoffLocked                  func(*gin.Context)
	OnHostBrowserRegistered        func(rawURL, token, mode string) error
	Logger                         *slog.Logger
}

// Service owns desktop gateway switching, desktop-owner lifecycle tracking,
// loopback reverse proxying, and local controller release control.
type Service struct {
	deps         Deps
	logger       *slog.Logger
	ctx          context.Context
	cancel       context.CancelFunc
	eg           errgroup.Group
	mu           sync.Mutex
	identity     core.ControllerIdentity
	desktop      *DesktopGateway
	localDiagMu  sync.Mutex
	ownerMu      sync.Mutex
	windowOwners map[int]bool
	proxyOnce    sync.Once
	reverseProxy *httputil.ReverseProxy
}

// New constructs a desktop Service and starts background desktop-owner watchers via errgroup when active.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "remote")
	}
	parentCtx := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		parentCtx = deps.Runtime.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	var desktop *DesktopGateway
	local := deps.Local
	if local == nil && deps.Runtime != nil && deps.Runtime.IsDesktopEntry() {
		local = NewDesktopLocalController(deps.Runtime.ConfigPath(), deps.Runtime.Exe())
	}
	if local != nil {
		desktop = newDesktopGateway(local, deps.OnSelectionChanged, logger)
	}
	s := &Service{
		deps:     deps,
		logger:   logger,
		ctx:      ctx,
		cancel:   cancel,
		identity: deps.Identity,
		desktop:  desktop,
	}
	_ = s.getReverseProxy()
	if deps.Runtime != nil && deps.Runtime.IsDesktopEntry() {
		s.eg.Go(func() error {
			return s.watchDesktopOwners(ctx)
		})
	}
	return s
}

// SetIdentity updates the reported controller identity (used primarily by tests).
func (s *Service) SetIdentity(id core.ControllerIdentity) {
	s.mu.Lock()
	s.identity = id
	s.mu.Unlock()
}

// SetIDEOrigin updates the desktop gateway's secondary IDE listener port and origin.
func (s *Service) SetIDEOrigin(port int, origin string) {
	s.mu.Lock()
	s.deps.IDEPort = port
	s.deps.IDEOrigin = origin
	s.mu.Unlock()
}

func (s *Service) currentIdentity() core.ControllerIdentity {
	s.mu.Lock()
	id := s.identity
	s.mu.Unlock()
	return id
}

func (s *Service) profile() string {
	if s.deps.Profile != "" {
		return s.deps.Profile
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) origin() string {
	if s.deps.Origin != "" {
		return s.deps.Origin
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Origin()
	}
	return ""
}

func (s *Service) instanceID() string {
	if s.deps.InstanceID != "" {
		return s.deps.InstanceID
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.InstanceID()
	}
	return ""
}

func (s *Service) isClosing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) launcherToken() string {
	if s.deps.Auth != nil {
		return s.deps.Auth.LauncherToken()
	}
	return ""
}

func (s *Service) diagnosticLock() core.TryLocker {
	if s.deps.DiagnosticMu != nil {
		return s.deps.DiagnosticMu
	}
	return &s.localDiagMu
}

// Gateway returns the desktop gateway state machine when running in desktop-entry mode.
func (s *Service) Gateway() *DesktopGateway { return s.desktop }

// Close cancels watchers and shuts down the desktop gateway.
func (s *Service) Close() error {
	s.cancel()
	_ = s.eg.Wait()
	if s.desktop != nil {
		s.desktop.close()
	}
	return nil
}

// ConnectionID returns the active connection generation identifier.
func (s *Service) ConnectionID() string {
	return s.Context().ConnectionID
}

// Context builds the current ClientContext describing local connection state and active desktop candidate.
func (s *Service) Context() core.ClientContext {
	var ctx core.ClientContext
	if s.desktop != nil {
		ctx = s.desktop.Context()
	} else {
		ctx = core.ClientContext{
			Mode:           "local",
			ConnectionID:   "local",
			ClientPlatform: "darwin",
			ServerPlatform: "darwin",
			State:          core.ConnectionState{State: "disconnected"},
		}
	}
	s.mu.Lock()
	ctx.IDEPort = s.deps.IDEPort
	ctx.IDEOrigin = s.deps.IDEOrigin
	s.mu.Unlock()
	return ctx
}

// RegisterRoutes mounts desktop-gateway, desktop-owner, manifest, and desktop-local endpoints onto OpenAPI/Gin.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	r.GET("/api/remote/manifest", openapi.Operation{
		OperationID: "getRemoteManifest",
		Summary:     "Describe local server runtime and workbench capabilities",
		Tags:        []string{"remote"},
		Response:    RemoteEntry{},
		Errors:      []int{http.StatusNotFound},
	}, s.RemoteManifest)

	r.POST("/api/desktop-owner", openapi.Operation{
		OperationID: "registerDesktopOwner",
		Summary:     "Register desktop shell PID keeping the gateway process alive",
		Tags:        []string{"remote"},
		Request:     DesktopOwnerRequest{},
		Response:    DesktopOwnerResponse{},
		Errors:      []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusConflict, http.StatusNotFound},
	}, s.RegisterDesktopOwner)

	r.POST("/api/desktop-local/:action", openapi.Operation{
		OperationID: "controlDesktopLocal",
		Summary:     "Query or release a local controller on behalf of the desktop gateway launcher",
		Tags:        []string{"remote"},
		Request:     DesktopLocalRequest{},
		Response:    DesktopLocalReply{},
		Errors:      []int{http.StatusUnauthorized, http.StatusConflict, http.StatusNotFound, http.StatusBadRequest},
	}, s.DesktopLocalControl)

	client := r.Group("/api/client")
	client.GET("/context", openapi.Operation{
		OperationID: "getClientContext",
		Summary:     "Get current desktop connection context and candidate state",
		Tags:        []string{"remote"},
		Response:    core.ClientContext{},
	}, s.handleContext)
	client.POST("/disconnect", openapi.Operation{
		OperationID: "disconnectClient",
		Summary:     "Disconnect the active desktop gateway connection",
		Tags:        []string{"remote"},
		Request:     SwitchRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusNotFound, http.StatusConflict, http.StatusBadRequest},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.switchActionHandler("disconnect")(c)
	}))
	client.GET("/local-status", openapi.Operation{
		OperationID: "getDesktopLocalStatus",
		Summary:     "Probe local controller lock and workload status for the desktop selector",
		Tags:        []string{"remote"},
		Response:    DesktopLocalStatus{},
		Errors:      []int{http.StatusNotFound, http.StatusServiceUnavailable},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.localStatusHandler(c)
	}))
	client.POST("/candidate", openapi.Operation{
		OperationID: "prepareDesktopCandidate",
		Summary:     "Start connecting to a local candidate workbench without switching the live view",
		Tags:        []string{"remote"},
		Request:     SwitchRequest{},
		Response:    core.DesktopCandidate{},
		StatusCode:  http.StatusAccepted,
		Errors:      []int{http.StatusNotFound, http.StatusConflict, http.StatusBadRequest},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.switchActionHandler("candidate")(c)
	}))
	client.POST("/commit", openapi.Operation{
		OperationID: "commitDesktopCandidate",
		Summary:     "Promote the prepared candidate connection to become active",
		Tags:        []string{"remote"},
		Request:     SwitchRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusNotFound, http.StatusConflict, http.StatusBadRequest},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.switchActionHandler("commit")(c)
	}))
	client.POST("/cancel", openapi.Operation{
		OperationID: "cancelDesktopCandidate",
		Summary:     "Cancel the pending candidate connection",
		Tags:        []string{"remote"},
		Request:     SwitchRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusNotFound, http.StatusConflict, http.StatusBadRequest},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.switchActionHandler("cancel")(c)
	}))
	client.POST("/local-stop", openapi.Operation{
		OperationID: "stopDesktopLocalCard",
		Summary:     "Stop the local controller from the desktop selector card",
		Tags:        []string{"remote"},
		Request:     SwitchRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusNotFound, http.StatusConflict, http.StatusBadRequest},
	}, s.requireGateway(func(c *gin.Context) {
		s.desktop.switchActionHandler("local-stop")(c)
	}))
}

func (s *Service) requireGateway(fn gin.HandlerFunc) gin.HandlerFunc {
	return func(c *gin.Context) {
		if s.desktop == nil {
			core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
			return
		}
		fn(c)
	}
}

type remoteProxyRouteKey struct{}

type remoteProxyRoute struct {
	target    *url.URL
	transport http.RoundTripper
}

type remoteDispatchTransport struct{}

func (remoteDispatchTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	route, _ := req.Context().Value(remoteProxyRouteKey{}).(remoteProxyRoute)
	if route.transport == nil {
		return nil, errors.New("missing remote session transport")
	}
	return route.transport.RoundTrip(req)
}

func (s *Service) getReverseProxy() *httputil.ReverseProxy {
	s.proxyOnce.Do(func() {
		s.reverseProxy = &httputil.ReverseProxy{
			Transport:     remoteDispatchTransport{},
			FlushInterval: -1,
			BufferPool:    core.ProxyBufferPool(),
			Rewrite: func(p *httputil.ProxyRequest) {
				route, _ := p.In.Context().Value(remoteProxyRouteKey{}).(remoteProxyRoute)
				if route.target != nil {
					p.SetURL(route.target)
					p.Out.Host = route.target.Host
				}
				p.Out.Header.Del(core.ConnectionHeader)
				query := p.Out.URL.Query()
				query.Del("connection")
				p.Out.URL.RawQuery = query.Encode()
			},
			ModifyResponse: func(response *http.Response) error {
				response.Header.Del("Set-Cookie")
				response.Header.Del("Content-Security-Policy")
				response.Header.Del("Access-Control-Allow-Origin")
				response.Header.Set("X-Content-Type-Options", "nosniff")
				if response.StatusCode == http.StatusOK && response.Request.URL.Path == "/api/diagnostics/export" && strings.HasPrefix(response.Header.Get("Content-Type"), "application/zip") {
					if s.deps.MergeDesktopDiagnosticResponse != nil {
						return s.deps.MergeDesktopDiagnosticResponse(response)
					}
				}
				if response.StatusCode >= 300 && response.StatusCode < 400 {
					return errors.New("upstream redirects are refused")
				}
				if downloadID := strings.TrimSuffix(strings.TrimPrefix(response.Request.URL.Path, "/api/browser/files/downloads/"), "/content"); strings.HasSuffix(response.Request.URL.Path, "/content") && core.IsValidBrowserFileID(downloadID) {
					name := "download"
					_, parameters, err := mime.ParseMediaType(response.Header.Get("Content-Disposition"))
					if err == nil && core.BrowserDownloadName(parameters["filename"]) {
						name = parameters["filename"]
					}
					response.Header.Set("Content-Type", "application/octet-stream")
					response.Header.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
					return nil
				}
				if response.StatusCode != http.StatusSwitchingProtocols && response.StatusCode != http.StatusNoContent {
					contentType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
					if err != nil {
						return errors.New("upstream response has no supported content type")
					}
					switch contentType {
					case "application/json", "text/plain", "text/event-stream", "application/octet-stream", "application/zip", "image/png", "image/jpeg", "image/webp":
					default:
						return errors.New("upstream active content is refused")
					}
				}
				return nil
			},
			ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
				http.Error(w, "本机工作台连接已中断；已提交的操作请重连后核对", http.StatusBadGateway)
			},
		}
	})
	return s.reverseProxy
}

func (s *Service) handleContext(c *gin.Context) {
	c.JSON(http.StatusOK, s.Context())
}

// RouteRemote proxies API calls from a desktop-entry gateway process to its active local controller.
func (s *Service) RouteRemote(c *gin.Context) bool {
	r := c.Request
	path := r.URL.Path
	if !strings.HasPrefix(path, "/api/") {
		return false
	}
	if strings.HasPrefix(path, "/api/client/") {
		return false
	}
	switch path {
	case "/api/session", "/api/launch", "/api/handoff", "/api/desktop-owner", "/api/diagnostics/events":
		return false
	case "/api/remote/manifest":
		if s.desktop != nil {
			core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
			return true
		}
		return false
	}
	if strings.HasPrefix(path, "/api/desktop-local/") {
		return false
	}
	if s.desktop == nil {
		if id := core.RequestConnection(r); id != "" && id != "local" {
			core.AbortError(c, http.StatusConflict, "连接已经切换，请重新打开当前工作台")
			return true
		}
		return false
	}
	session, err := s.desktop.acquire(core.RequestConnection(r))
	if err != nil {
		core.AbortError(c, http.StatusConflict, "连接不可用或已切换，请重新选择工作环境")
		return true
	}
	if strings.HasPrefix(path, "/api/ide/") && s.deps.HandleIDEGateway != nil {
		if s.deps.HandleIDEGateway(c, session) {
			return true
		}
	}
	if path == "/api/diagnostics/export" {
		mu := s.diagnosticLock()
		if !mu.TryLock() {
			core.AbortError(c, http.StatusConflict, "正在导出另一份诊断包，请稍候")
			return true
		}
		defer mu.Unlock()
	}
	target, err := url.Parse(session.Origin)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "本机入口无效")
		return true
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(session.Context, cancel)
	defer func() { stop(); cancel() }()
	proxyCtx := context.WithValue(ctx, remoteProxyRouteKey{}, remoteProxyRoute{
		target:    target,
		transport: session.Transport,
	})
	s.getReverseProxy().ServeHTTP(c.Writer, r.WithContext(proxyCtx))
	return true
}
