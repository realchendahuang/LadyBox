package tailnet

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var errTailnetNativeInstall = errors.New("请在设置中更新环境组件，Tailscale 随客机组件一同安装")

// Deps supplies narrow core dependencies required by the tailnet domain service.
type Deps struct {
	Runtime  core.RuntimeContext
	Jobs     core.JobLauncher
	Guest    core.GuestExecutor
	GuestAPI core.GuestAPIExecutor
	Logger   *slog.Logger
}

// Service manages guest Tailscale status, SSH key registration, port forwarding, and installation.
type Service struct {
	deps   Deps
	logger *slog.Logger
}

var _ core.TailnetController = (*Service)(nil)

// New constructs a tailnet Service with a structured domain logger.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "tailnet")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// Close releases tailnet service resources.
func (s *Service) Close() error {
	return nil
}

// InstallRequest is the empty JSON payload accepted by POST /api/tailscale/install.
type InstallRequest struct{}

// ActionRequest captures optional SSH key and service-forwarding inputs for Tailscale actions.
type ActionRequest struct {
	Key  string `json:"key,omitempty"`
	Host string `json:"host,omitempty"`
	Port int    `json:"port,omitempty"`
}

// Peer describes a Tailscale peer device visible to the guest.
type Peer struct {
	ID       string `json:"id,omitempty"`
	Hostname string `json:"hostname,omitempty"`
	Name     string `json:"name,omitempty"`
	IP       string `json:"ip,omitempty"`
	OS       string `json:"os,omitempty"`
	Online   bool   `json:"online,omitempty"`
}

// Forward describes an active guest-local forward into a Tailscale peer port.
type Forward struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Address string `json:"address"`
}

// StatusResponse represents the guest Tailscale status and configuration snapshot.
type StatusResponse struct {
	Installed bool      `json:"installed"`
	Enabled   bool      `json:"enabled,omitempty"`
	Backend   string    `json:"backend,omitempty"`
	Tailnet   string    `json:"tailnet,omitempty"`
	Account   string    `json:"account,omitempty"`
	AuthURL   string    `json:"auth_url,omitempty"`
	Hostname  string    `json:"hostname,omitempty"`
	Name      string    `json:"name,omitempty"`
	OS        string    `json:"os,omitempty"`
	IPs       []string  `json:"ips,omitempty"`
	User      string    `json:"user,omitempty"`
	Keys      []string  `json:"keys,omitempty"`
	Forwards  []Forward `json:"forwards,omitempty"`
	Peers     []Peer    `json:"peers,omitempty"`
	Health    []string  `json:"health,omitempty"`
	ProxyURL  string    `json:"proxy_url,omitempty"`
}

// RegisterRoutes mounts Tailscale HTTP endpoints onto the OpenAPI registry.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	reg.GET("/api/tailscale", openapi.Operation{
		OperationID: "getTailscaleStatus",
		Summary:     "Read guest Tailscale private-network status",
		Tags:        []string{"tailscale"},
		Response:    StatusResponse{},
		Errors:      []int{http.StatusConflict, http.StatusBadGateway},
	}, s.handleStatus)

	reg.POST("/api/tailscale/install", openapi.Operation{
		OperationID: "installTailscale",
		Summary:     "Install or update the Tailscale guest component",
		Tags:        []string{"tailscale"},
		Request:     InstallRequest{},
		Response:    core.Job{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnsupportedMediaType, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.handleInstall)

	reg.POST("/api/tailscale/:action", openapi.Operation{
		OperationID: "mutateTailscale",
		Summary:     "Run a Tailscale management action inside the guest",
		Tags:        []string{"tailscale"},
		Request:     ActionRequest{},
		Response:    StatusResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusUnsupportedMediaType, http.StatusConflict, http.StatusBadGateway},
	}, s.handleAction)
}

func validTailnetAuthURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil &&
		u.Scheme == "https" &&
		u.Host == "login.tailscale.com" &&
		u.User == nil &&
		u.Fragment == "" &&
		len(u.Path) > 3 &&
		(u.Path[:3] == "/a/" || u.Path[:3] == "/c/")
}

func (s *Service) handleStatus(c *gin.Context) {
	s.handleTailnet(c, "status", ActionRequest{})
}

func (s *Service) handleInstall(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	var input InstallRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if s.deps.Jobs == nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_unavailable", "任务调度服务尚未就绪")
		return
	}
	s.deps.Jobs.Launch(c, "tailscale-install", s.InstallTailnet)
}

func (s *Service) handleAction(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	action := c.Param("action")
	switch action {
	case "status", "connect", "login", "disconnect", "logout", "add-key", "remove-key", "open-service":
	default:
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	var input ActionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	s.handleTailnet(c, action, input)
}

func (s *Service) handleTailnet(c *gin.Context, action string, input ActionRequest) {
	c.Header("Cache-Control", "no-store")
	if len(input.Key) > 8192 {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_ssh_key", "SSH 公钥过长")
		return
	}
	if action == "open-service" && (len(input.Host) == 0 || len(input.Host) > 253 || input.Port < 1 || input.Port > 65535) {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_service_port", "请选择私网设备并填写 1–65535 之间的端口")
		return
	}
	ready := s.deps.Runtime != nil && s.deps.Runtime.IsReady()
	busy := s.deps.Jobs != nil && s.deps.Jobs.Busy()
	if !ready || busy {
		core.AbortErrorCode(c, http.StatusConflict, "environment_not_ready", "请先启动 Cage 环境，并等待当前操作完成")
		return
	}
	if s.deps.GuestAPI == nil {
		core.AbortErrorCode(c, http.StatusBadGateway, "guest_api_unavailable", "Tailscale 操作未完成。请更新环境组件后重试；原设备身份和 SSH 公钥会保留。")
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	body, err := json.Marshal(struct {
		Action string `json:"action"`
		Key    string `json:"key,omitempty"`
		Host   string `json:"host,omitempty"`
		Port   int    `json:"port,omitempty"`
	}{action, input.Key, input.Host, input.Port})
	if err != nil {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_request", "请求编码失败")
		return
	}

	data, err := s.deps.GuestAPI.GuestAPI(ctx, http.MethodPost, "/tailnet", body)
	if err != nil {
		s.logger.Warn("tailnet guest request failed",
			slog.String("action", action),
			slog.Any("err", err),
		)
		core.AbortErrorCode(c, http.StatusBadGateway, "tailscale_request_failed", "Tailscale 操作未完成。请更新环境组件后重试；原设备身份和 SSH 公钥会保留。")
		return
	}

	var result map[string]json.RawMessage
	if json.Unmarshal(data, &result) != nil {
		s.logger.Warn("tailnet guest returned invalid json", slog.String("action", action))
		core.AbortErrorCode(c, http.StatusBadGateway, "invalid_tailscale_response", "Tailscale 组件返回了无效状态")
		return
	}
	if b := result["tailnet_error"]; len(b) > 0 {
		var reason string
		_ = json.Unmarshal(b, &reason)
		if reason != "" {
			core.AbortErrorCode(c, http.StatusBadGateway, "tailscale_error", reason)
			return
		}
	}
	var authURL string
	_ = json.Unmarshal(result["auth_url"], &authURL)
	if authURL != "" && !validTailnetAuthURL(authURL) {
		s.logger.Warn("tailnet guest returned untrusted auth_url", slog.String("action", action))
		core.AbortErrorCode(c, http.StatusBadGateway, "invalid_tailscale_auth_url", "Tailscale 登录地址无效，请重新发起登录")
		return
	}

	c.Data(http.StatusOK, "application/json; charset=utf-8", data)
}
