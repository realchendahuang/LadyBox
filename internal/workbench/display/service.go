package display

import (
	"log/slog"
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// Compile-time check ensuring Service satisfies core.DisplayViewController.
var _ core.DisplayViewController = (*Service)(nil)

// VNCCredentialsResponse describes VNC viewer authentication and scaling settings.
type VNCCredentialsResponse struct {
	Password     string  `json:"password"`
	DisplayScale float64 `json:"display_scale"`
	DynamicScale bool    `json:"dynamic_scale"`
	PixelWheel   bool    `json:"pixel_wheel"`
}

// AudioFormatResponse describes the raw PCM format emitted over the audio stream.
type AudioFormatResponse struct {
	Format     string `json:"format"`
	SampleRate int    `json:"sample_rate"`
	Channels   int    `json:"channels"`
}

// Deps supplies external dependencies required by the display domain service.
type Deps struct {
	Runtime          core.RuntimeContext
	Guest            core.GuestExecutor
	GuestAPI         core.GuestAPIExecutor
	Assets           core.EmbeddedAssets
	Logger           *slog.Logger
	NativeBrowserVNC func(*gin.Context)
	// DesktopVisibilityHook optionally overrides guest desktop visibility updates in tests.
	DesktopVisibilityHook func(bool) error
}

// Service owns display demand leasing, VNC streaming, and guest audio capture.
type Service struct {
	deps   Deps
	logger *slog.Logger

	mu           sync.Mutex
	audioClients int

	desktopViews displayViewDemand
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

// RegisterRoutes registers all display HTTP and WebSocket endpoints on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.GET("/api/vnc-credentials", openapi.Operation{
		OperationID: "getVNCCredentials",
		Summary:     "Get VNC display credentials and scaling configuration",
		Tags:        []string{"display"},
		Response:    VNCCredentialsResponse{},
		Errors:      []int{http.StatusConflict},
	}, s.vncCredentials)
	registry.HandleRaw(http.MethodGet, "/api/vnc", s.vnc)
	registry.HandleRaw(http.MethodGet, "/api/audio", s.audio)
}

func (s *Service) origin() string {
	if s.deps.Runtime == nil {
		return ""
	}
	return s.deps.Runtime.Origin()
}
