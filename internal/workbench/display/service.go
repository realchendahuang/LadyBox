package display

import (
	"log/slog"
	"net/http"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// Compile-time check ensuring Service satisfies core.DisplayViewController.
var _ core.DisplayViewController = (*Service)(nil)

// VNCCredentialsResponse describes VNC viewer authentication and scaling settings.
type VNCCredentialsResponse struct {
	Password               string  `json:"password"`
	DisplayScale           float64 `json:"display_scale"`
	DynamicScale           bool    `json:"dynamic_scale"`
	PixelWheel             bool    `json:"pixel_wheel"`
	LockStandardResolution bool    `json:"lock_standard_resolution,omitempty"`
}

// Deps supplies external dependencies required by the display domain service.
type Deps struct {
	Runtime  core.RuntimeContext
	Guest    core.GuestExecutor
	GuestAPI core.GuestAPIExecutor
	Assets   core.EmbeddedAssets
	Logger   *slog.Logger
}

// Service owns display demand leasing and VNC streaming.
type Service struct {
	deps   Deps
	logger *slog.Logger

	browserViews displayViewDemand
}

// New constructs a display domain Service with the given dependencies.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// VNCCredentialsQuery defines optional query parameters for GET /api/vnc-credentials.
type VNCCredentialsQuery struct {
	Mode string `query:"mode" enum:"secure-login" description:"Optional viewer mode; set to secure-login for the in-VM clean Firefox login pod (disables pixel_wheel and dynamic_scale)"`
}

// RegisterRoutes registers all display HTTP and WebSocket endpoints on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.GET("/api/vnc-credentials", openapi.Operation{
		OperationID: "getVNCCredentials",
		Summary:     "Get VNC display credentials and scaling configuration",
		Tags:        []string{"display"},
		Query:       VNCCredentialsQuery{},
		Response:    VNCCredentialsResponse{},
		Errors:      []int{http.StatusConflict, http.StatusServiceUnavailable},
	}, s.vncCredentials)
	registry.HandleRaw(http.MethodGet, "/api/vnc", s.vnc)
}

func (s *Service) origin() string {
	if s.deps.Runtime == nil {
		return ""
	}
	return s.deps.Runtime.Origin()
}
