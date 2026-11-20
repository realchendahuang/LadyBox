package remote

import (
	"context"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.RemoteRouter = (*Service)(nil)

// HostsResponse wraps stored remote host profiles returned by GET /api/client/hosts.
type HostsResponse struct {
	Hosts []remotehost.HostProfile `json:"hosts"`
}

// ConnectRequest initiates an asynchronous SSH tunnel connection to a stored remote host.
type ConnectRequest struct {
	HostID     string `json:"host_id"`
	Deploy     bool   `json:"deploy,omitempty"`
	Passphrase string `json:"passphrase,omitempty"`
}

// DisconnectRequest identifies the remote connection generation to tear down.
type DisconnectRequest struct {
	ConnectionID string `json:"connection_id"`
}

// OKResponse acknowledges a mutating client action.
type OKResponse struct {
	OK bool `json:"ok"`
}

// Deps supplies external dependencies required by the remote/desktop gateway domain service.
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
	InstanceID                     string
	Local                          DesktopLocalController
	DiagnosticMu                   core.TryLocker
	MergeDesktopDiagnosticResponse func(*http.Response) error
	HandoffLocked                  func(*gin.Context)
	DrainClientShares              func()
	ClientProjectShares            gin.HandlerFunc
	Logger                         *slog.Logger
}

// Service owns desktop gateway switching, remote host stores, SSH reverse proxying,
// desktop-owner lifecycle tracking, and local controller release control.
type Service struct {
	deps         Deps
	logger       *slog.Logger
	ctx          context.Context
	cancel       context.CancelFunc
	eg           errgroup.Group
	mu           sync.Mutex
	identity     core.ControllerIdentity
	remote       bool
	store        *remotehost.Store
	manager      *remotehost.Manager
	desktop      *DesktopGateway
	localDiagMu  sync.Mutex
	ownerMu      sync.Mutex
	windowOwners map[int]bool
}

// New constructs a remote/desktop Service and starts background desktop-owner watchers via errgroup when active.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "remote")
	}
	profile := deps.Profile
	if profile == "" && deps.Runtime != nil {
		profile = deps.Runtime.Profile()
	}
	parentCtx := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		parentCtx = deps.Runtime.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	store := remotehost.NewStore(profile)
	var desktop *DesktopGateway
	local := deps.Local
	if local == nil && deps.Runtime != nil && deps.Runtime.IsDesktopEntry() {
		local = NewDesktopLocalController(deps.Runtime.ConfigPath(), deps.Runtime.Exe())
	}
	if local != nil {
		desktop = newDesktopGateway(store, local, logger)
	}
	s := &Service{
		deps:     deps,
		logger:   logger,
		ctx:      ctx,
		cancel:   cancel,
		identity: deps.Identity,
		store:    store,
		manager:  remotehost.NewManager(store),
		desktop:  desktop,
	}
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

func (s *Service) isClientOnly() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClientOnly()
}

func (s *Service) launcherToken() string {
	if s.deps.Auth != nil {
		return s.deps.Auth.LauncherToken()
	}
	return ""
}

func (s *Service) windowsProfile() *guestos.WindowsProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.WindowsProfile()
	}
	return nil
}

func (s *Service) macosProfile() *guestos.MacOSProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.MacOSProfile()
	}
	return nil
}

func (s *Service) diagnosticLock() core.TryLocker {
	if s.deps.DiagnosticMu != nil {
		return s.deps.DiagnosticMu
	}
	return &s.localDiagMu
}

func (s *Service) drainClientShares() {
	if s.deps.DrainClientShares != nil {
		s.deps.DrainClientShares()
	}
}

// Store returns the remote host profile store owned by the gateway.
func (s *Service) Store() *remotehost.Store { return s.store }

// Manager returns the SSH connection manager used outside desktop-gateway mode.
func (s *Service) Manager() *remotehost.Manager { return s.manager }

// Gateway returns the desktop gateway state machine when running in desktop-entry mode.
func (s *Service) Gateway() *DesktopGateway { return s.desktop }

// Close cancels watchers, shuts down the desktop gateway, closes active SSH connections, and drains client project shares.
func (s *Service) Close() error {
	s.cancel()
	_ = s.eg.Wait()
	if s.desktop != nil {
		s.desktop.close()
	}
	err := s.manager.Close()
	s.drainClientShares()
	return err
}

// IsRemote reports whether non-gateway client mode currently targets a remote workbench.
func (s *Service) IsRemote() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.remote
}

// SetRemote sets non-gateway remote mode state.
func (s *Service) SetRemote(remote bool) {
	s.mu.Lock()
	s.remote = remote
	s.mu.Unlock()
}

// ConnectionID returns the active connection generation identifier.
func (s *Service) ConnectionID() string {
	return s.Context().ConnectionID
}

// ClientShareSession resolves the active remote SSH session matching connection id for client project shares.
func (s *Service) ClientShareSession(id string) (*remotehost.Session, error) {
	if s.desktop != nil {
		session, remote, err := s.desktop.acquire(id)
		if err != nil || !remote {
			return nil, ErrViewChanged
		}
		return session, nil
	}
	if !s.IsRemote() {
		return nil, ErrViewChanged
	}
	return s.manager.Acquire(id)
}

// Context builds the current ClientContext describing local vs remote state and active desktop candidate.
func (s *Service) Context() core.ClientContext {
	if s.desktop != nil {
		return s.desktop.Context()
	}
	result := core.ClientContext{
		Mode:           "local",
		ConnectionID:   "local",
		ClientPlatform: runtime.GOOS,
		ServerPlatform: runtime.GOOS,
		ClientOnly:     s.isClientOnly(),
		State:          s.manager.Snapshot(),
	}
	if !s.IsRemote() {
		return result
	}
	result.Mode, result.ConnectionID = "remote", result.State.ConnectionID
	result.HostID, result.InstanceID = result.State.HostID, result.State.InstanceID
	result.ServerPlatform = "linux"
	if hosts, err := s.store.List(); err == nil {
		for _, host := range hosts {
			if host.ID == result.HostID {
				result.Name = host.Name
				result.ServerPlatform = host.Platform
				if host.HostKey != nil {
					result.HostFingerprint = host.HostKey.Fingerprint
				}
				break
			}
		}
	}
	if result.State.Manifest != nil {
		result.ServerPlatform = result.State.Manifest.Platform
	}
	return result
}

func (s *Service) hostInUse(id string) bool {
	c := s.Context()
	inUse := func(state remotehost.ConnectionState) bool {
		return state.HostID == id && (state.State == "connecting" || state.State == "connected")
	}
	return inUse(c.State) || (c.Candidate != nil && inUse(c.Candidate.Connection))
}

// RegisterRoutes mounts all remote, desktop-gateway, desktop-owner, and desktop-local endpoints onto OpenAPI/Gin.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	r.GET("/api/remote/manifest", openapi.Operation{
		OperationID: "getRemoteManifest",
		Summary:     "Describe server runtime and remote workbench capabilities",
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
		Summary:     "Get current desktop/remote connection context and candidate state",
		Tags:        []string{"remote"},
		Response:    core.ClientContext{},
	}, s.handleContext)
	client.GET("/connection", openapi.Operation{
		OperationID: "getClientConnection",
		Summary:     "Get active SSH remote connection state",
		Tags:        []string{"remote"},
		Response:    remotehost.ConnectionState{},
	}, s.handleConnection)
	client.GET("/hosts", openapi.Operation{
		OperationID: "listRemoteHosts",
		Summary:     "List configured SSH remote host profiles",
		Tags:        []string{"remote"},
		Response:    HostsResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.handleListHosts)
	client.POST("/hosts", openapi.Operation{
		OperationID: "createRemoteHost",
		Summary:     "Create a new SSH remote host profile",
		Tags:        []string{"remote"},
		Request:     remotehost.HostProfile{},
		Response:    remotehost.HostProfile{},
		Errors:      []int{http.StatusBadRequest},
	}, s.handleUpsertHost(false))
	client.PUT("/hosts/:id", openapi.Operation{
		OperationID: "updateRemoteHost",
		Summary:     "Update an existing SSH remote host profile",
		Tags:        []string{"remote"},
		Request:     remotehost.HostProfile{},
		Response:    remotehost.HostProfile{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.handleUpsertHost(true))
	client.DELETE("/hosts/:id", openapi.Operation{
		OperationID: "deleteRemoteHost",
		Summary:     "Delete an unused SSH remote host profile",
		Tags:        []string{"remote"},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.handleDeleteHost)
	client.POST("/connect", openapi.Operation{
		OperationID: "connectRemoteHost",
		Summary:     "Connect directly to a remote SSH host profile",
		Tags:        []string{"remote"},
		Request:     ConnectRequest{},
		Response:    remotehost.ConnectionState{},
		StatusCode:  http.StatusAccepted,
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.handleConnect)
	client.POST("/disconnect", openapi.Operation{
		OperationID: "disconnectRemoteHost",
		Summary:     "Disconnect the active remote SSH session",
		Tags:        []string{"remote"},
		Request:     DisconnectRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.handleDisconnectOrLocal(false))
	client.POST("/local", openapi.Operation{
		OperationID: "switchClientLocal",
		Summary:     "Disconnect remote SSH session and return to the local workbench",
		Tags:        []string{"remote"},
		Request:     DisconnectRequest{},
		Response:    core.ClientContext{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.handleDisconnectOrLocal(true))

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
		Summary:     "Start connecting to a local or remote candidate workbench without switching the live view",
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
		defer s.drainClientShares()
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

func (s *Service) handleContext(c *gin.Context) {
	c.JSON(http.StatusOK, s.Context())
}

func (s *Service) handleConnection(c *gin.Context) {
	c.JSON(http.StatusOK, s.Context().State)
}

func (s *Service) handleListHosts(c *gin.Context) {
	hosts, err := s.store.List()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, HostsResponse{Hosts: hosts})
}

func (s *Service) handleUpsertHost(update bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		var host remotehost.HostProfile
		if !core.ReadJSON(c, &host) {
			return
		}
		if update {
			host.ID = c.Param("id")
		} else {
			host.ID = ""
		}
		if s.desktop != nil {
			s.desktop.change.Lock()
			defer s.desktop.change.Unlock()
		}
		if host.ID != "" && s.hostInUse(host.ID) {
			core.AbortError(c, http.StatusConflict, "请先断开这台主机，再修改连接配置")
			return
		}
		saved, err := s.store.Upsert(host)
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		c.JSON(http.StatusOK, saved)
	}
}

func (s *Service) handleDeleteHost(c *gin.Context) {
	id := c.Param("id")
	if s.desktop != nil {
		s.desktop.change.Lock()
		defer s.desktop.change.Unlock()
	}
	if s.hostInUse(id) {
		core.AbortError(c, http.StatusConflict, "请先断开这台主机，再删除本机连接配置")
		return
	}
	if err := s.store.Delete(id); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) handleConnect(c *gin.Context) {
	if s.desktop != nil {
		core.AbortError(c, http.StatusConflict, "请通过候选连接选择工作环境")
		return
	}
	var input ConnectRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	secret := []byte(input.Passphrase)
	input.Passphrase = ""
	state, err := s.manager.Connect(input.HostID, remotehost.ConnectSecrets{Passphrase: secret, Deploy: input.Deploy})
	clear(secret)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	s.SetRemote(true)
	c.JSON(http.StatusAccepted, state)
}

func (s *Service) handleDisconnectOrLocal(toLocal bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		defer s.drainClientShares()
		if s.desktop != nil {
			if toLocal {
				core.AbortError(c, http.StatusConflict, "请通过候选连接选择工作环境")
				return
			}
			s.desktop.switchActionHandler("disconnect")(c)
			return
		}
		if toLocal && s.isClientOnly() {
			core.AbortError(c, http.StatusConflict, "轻量客户端仅连接远程环境")
			return
		}
		var input DisconnectRequest
		if !core.ReadJSON(c, &input) {
			return
		}
		if err := s.manager.Disconnect(input.ConnectionID); err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		if toLocal {
			s.SetRemote(false)
		}
		c.JSON(http.StatusOK, s.Context())
	}
}

// RouteRemote runs after local Host/Origin/session authentication and before the local account gate.
// Only business API requests cross SSH: neither the remote server's scripts nor its bootstrap/update routes enter the client.
func (s *Service) RouteRemote(c *gin.Context) bool {
	r := c.Request
	path := r.URL.Path
	if !strings.HasPrefix(path, "/api/") {
		return false
	}
	if strings.HasPrefix(path, "/api/client/") {
		if (path == "/api/client/project-shares" || strings.HasPrefix(path, "/api/client/project-shares/")) && s.deps.ClientProjectShares != nil {
			s.deps.ClientProjectShares(c)
			return true
		}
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
	var session *remotehost.Session
	remote := true
	var err error
	if s.desktop != nil {
		session, remote, err = s.desktop.acquire(core.RequestConnection(r))
	} else if !s.IsRemote() {
		if s.isClientOnly() {
			core.AbortError(c, http.StatusConflict, "请先连接远程主机")
			return true
		}
		if id := core.RequestConnection(r); id != "" && id != "local" {
			core.AbortError(c, http.StatusConflict, "连接已经切换，请重新打开当前工作台")
			return true
		}
		return false
	} else {
		session, err = s.manager.Acquire(core.RequestConnection(r))
	}
	if remote && path == "/api/projects/client-share" {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return true
	}
	if remote && (path == "/api/environment/storage" || path == "/api/environment/storage/recover") {
		core.AbortError(c, http.StatusForbidden, "请在虚拟机所在电脑上调整环境存储")
		return true
	}
	if err != nil {
		core.AbortError(c, http.StatusConflict, "连接不可用或已切换，请重新选择工作环境")
		return true
	}
	if path == "/api/diagnostics/export" {
		mu := s.diagnosticLock()
		if !mu.TryLock() {
			core.AbortError(c, http.StatusConflict, "正在导出另一份诊断包，请稍候")
			return true
		}
		defer mu.Unlock()
	}
	if remote && strings.HasPrefix(path, "/api/mobile/") {
		core.AbortError(c, http.StatusForbidden, "手机只连接当前电脑的 Cage 环境")
		return true
	}
	if remote && (path == "/api/mobile-pair" || strings.HasPrefix(path, "/api/mobile-pair/")) {
		core.AbortError(c, http.StatusForbidden, "请切换到这台电脑的本机环境，再管理手机配对")
		return true
	}
	if remote && r.Method == http.MethodGet && path == "/api/browser/files/saved" {
		profile, err := core.ClientDownloadProfile(s.profile(), core.ClientContext{Mode: "remote", InstanceID: session.Ref.InstanceID})
		if err != nil {
			core.RequestError(c, s.logger, err)
			return true
		}
		serveSavedDownloads(c, profile)
		return true
	}
	target, err := url.Parse(session.Origin)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "远程入口无效")
		return true
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(session.Context, cancel)
	defer func() { stop(); cancel() }()
	proxy := &httputil.ReverseProxy{
		Transport:     session.Transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Host = target.Host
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
				return errors.New("remote redirects are refused")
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
					return errors.New("remote response has no supported content type")
				}
				switch contentType {
				case "application/json", "text/plain", "text/event-stream", "application/octet-stream", "application/zip", "image/png", "image/jpeg", "image/webp":
				default:
					return errors.New("remote active content is refused")
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "远程连接已中断；已提交的操作请重连后核对", http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(c.Writer, r.WithContext(ctx))
	return true
}
