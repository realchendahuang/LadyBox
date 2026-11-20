package claudedesktop

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os/exec"
	"sync"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// Deps supplies all external host, guest, UI, and event dependencies required by claudedesktop.
type Deps struct {
	Runtime      core.RuntimeContext
	Prefs        core.PreferencesProvider
	Guest        core.GuestExecutor
	Jobs         core.JobLauncher
	DisplayViews core.DisplayViewController
	Safety       core.SafetyController
	Browser      core.BrowserController
	NativeBridge core.NativeGuestBridge
	Events       core.EventPublisher
	Logger       *slog.Logger

	// Optional file-transfer hooks wired from files/browser domain in root facade.
	PasteMacOSDesktopImage   func(ctx context.Context, data []byte, window core.MacOSWindowRequest) (map[string]any, error)
	ValidMacOSAttachmentPath func(value, name string) bool
	WindowsSaveAttachment    func(ctx context.Context, name string, body io.Reader) (map[string]any, error)
	GuestDesktopDownloads    func(ctx context.Context, action, id string) ([]core.BrowserDownloadInfo, error)
}

// Service owns Claude Desktop status, actions, VNC/RFB streaming, and macOS window relays.
type Service struct {
	deps        Deps
	logger      *slog.Logger
	statusCache desktopStatusCache
	mu          sync.Mutex
	activeConn  core.NativeWindowConnection
}

var _ core.DesktopController = (*Service)(nil)

// New constructs a claudedesktop domain Service with redacted domain logging.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "claudedesktop")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// Close releases any active native window connections held by claudedesktop.
func (s *Service) Close() error {
	s.mu.Lock()
	conn := s.activeConn
	s.activeConn = nil
	s.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
	return nil
}

// InvalidateDesktopStatus discards cached Claude Desktop status observations.
func (s *Service) InvalidateDesktopStatus() {
	s.statusCache.invalidate()
}

// TransientWindowFrame reports whether a Windows window RPC error code allows brief retry.
func (s *Service) TransientWindowFrame(code string) bool {
	return core.TransientWindowFrame(code)
}

// WindowsGuestKeysym remaps macOS Command keysyms to guest Ctrl when configured.
func (s *Service) WindowsGuestKeysym(key uint32, keyboard string) uint32 {
	return windowsGuestKeysym(key, keyboard)
}

// WindowsDesktopQuick runs a short Windows desktop probe, delegating to NativeBridge when configured.
func (s *Service) WindowsDesktopQuick(ctx context.Context, action string, input, output any) error {
	if s.deps.NativeBridge != nil {
		return s.deps.NativeBridge.WindowsDesktopQuick(ctx, action, input, output)
	}
	return s.WindowsDesktopRequest(ctx, action, input, output)
}

// MacOSWindowQuick runs a short macOS window probe, delegating to NativeBridge when configured.
func (s *Service) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	if s.deps.NativeBridge != nil {
		return s.deps.NativeBridge.MacOSWindowQuick(ctx, input)
	}
	return s.MacOSWindowCall(ctx, input)
}

// MacOSDesktopFileCall forwards macOS file-picker RPCs to NativeBridge.
func (s *Service) MacOSDesktopFileCall(ctx context.Context, input core.MacOSWindowRequest) (map[string]any, error) {
	if s.deps.NativeBridge == nil {
		return nil, errors.New("native bridge unavailable")
	}
	return s.deps.NativeBridge.MacOSDesktopFileCall(ctx, input)
}

// StartWindowConnection wraps an active Windows relay child command into a NativeWindowConnection.
func (s *Service) StartWindowConnection(cmd *exec.Cmd, cancel context.CancelFunc) (core.NativeWindowConnection, error) {
	return startWindowConnection(cmd, cancel)
}

// ServeWindowRFB streams a Windows window RFB session over stream.
func (s *Service) ServeWindowRFB(stream io.ReadWriter, initial core.WindowsWindowFrame, request func(map[string]any, any) error) error {
	return serveWindowsWindowRFB(stream, initial, request)
}

// MacOSPasteDesktopImage pastes a PNG into the macOS guest desktop window when wired.
func (s *Service) MacOSPasteDesktopImage(ctx context.Context, data []byte, window core.MacOSWindowRequest) (map[string]any, error) {
	if s.deps.PasteMacOSDesktopImage == nil {
		return nil, errors.New("macOS desktop image paste unavailable")
	}
	return s.deps.PasteMacOSDesktopImage(ctx, data, window)
}

// ValidMacOSAttachmentPath validates a host attachment path reported by the macOS guest.
func (s *Service) ValidMacOSAttachmentPath(value, name string) bool {
	if s.deps.ValidMacOSAttachmentPath == nil {
		return false
	}
	return s.deps.ValidMacOSAttachmentPath(value, name)
}

// WindowsSaveAttachment streams a desktop attachment upload to the Windows guest.
func (s *Service) WindowsSaveAttachment(ctx context.Context, name string, body io.Reader) (map[string]any, error) {
	if s.deps.WindowsSaveAttachment == nil {
		return nil, errors.New("Windows attachment upload unavailable")
	}
	return s.deps.WindowsSaveAttachment(ctx, name, body)
}

// GuestDesktopDownloads queries or acknowledges guest desktop downloads.
func (s *Service) GuestDesktopDownloads(ctx context.Context, action, id string) ([]core.BrowserDownloadInfo, error) {
	if s.deps.GuestDesktopDownloads == nil {
		return nil, errors.New("guest desktop downloads unavailable")
	}
	return s.deps.GuestDesktopDownloads(ctx, action, id)
}

func (s *Service) publishDesktopStatus(state core.DesktopStatusSummary) {
	if s.deps.Events == nil {
		return
	}
	s.deps.Events.Publish(string(controlws.EventDesktopStatus), controlws.DesktopStatusPayload{
		Installed:         state.Installed,
		Version:           state.Version,
		Running:           state.Running,
		Failed:            state.Failed,
		Managed:           state.Managed,
		NativeUserSession: state.NativeUserSession,
		DisplayScale:      state.DisplayScale,
		FailureReason:     state.FailureReason,
	})
}

func (s *Service) publishDesktopStatusBytes(data []byte) {
	if s.deps.Events == nil {
		return
	}
	var state core.DesktopStatusSummary
	if json.Unmarshal(data, &state) == nil {
		s.publishDesktopStatus(state)
	}
}

type desktopResizeRequest struct {
	Width  int     `json:"width" binding:"required" description:"Target display width (320-8192)"`
	Height int     `json:"height" binding:"required" description:"Target display height (240-8192)"`
	Scale  float64 `json:"scale,omitempty" description:"Requested display scale (0 or 0.75-4)"`
}

type desktopResizeResponse struct {
	OK    bool     `json:"ok"`
	Scale *float64 `json:"scale,omitempty"`
}

type vncCredentialsResponse struct {
	Password     string  `json:"password"`
	DisplayScale float64 `json:"display_scale"`
	DynamicScale *bool   `json:"dynamic_scale,omitempty"`
}

// RegisterRoutes attaches all Claude Desktop, VNC, and native window RPC endpoints to reg.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	reg.GET("/api/claude-desktop", openapi.Operation{
		OperationID: "getClaudeDesktopStatus",
		Summary:     "Read Claude Desktop installation and running status",
		Tags:        []string{"desktop"},
		Response:    core.DesktopStatusSummary{},
	}, s.claudeDesktopStatus)

	reg.GET("/api/claude-desktop/vnc-credentials", openapi.Operation{
		OperationID: "getClaudeDesktopVNCCredentials",
		Summary:     "Read Claude Desktop VNC password and display density",
		Tags:        []string{"desktop"},
		Response:    vncCredentialsResponse{},
	}, s.claudeDesktopCredentials)

	reg.GET("/api/claude-desktop/vnc", openapi.Operation{
		OperationID: "streamClaudeDesktopVNC",
		Summary:     "WebSocket RFB stream for Claude Desktop",
		Tags:        []string{"desktop"},
		WebSocket:   true,
	}, s.claudeDesktopVNC)

	reg.POST("/api/claude-desktop/resize", openapi.Operation{
		OperationID: "resizeClaudeDesktop",
		Summary:     "Resize Claude Desktop virtual display",
		Tags:        []string{"desktop"},
		Request:     desktopResizeRequest{},
		Response:    desktopResizeResponse{},
	}, s.claudeDesktopResize)

	reg.POST("/api/claude-desktop/{action}", openapi.Operation{
		OperationID: "runClaudeDesktopAction",
		Summary:     "Install, update, start, or stop Claude Desktop",
		Tags:        []string{"desktop"},
		Request:     struct{}{},
		Response:    core.Job{},
		Errors:      []int{400, 404, 409, 501},
	}, s.claudeDesktopAction)

	reg.POST("/api/macos/claude/window", openapi.Operation{
		OperationID: "callMacOSClaudeWindow",
		Summary:     "Send a single macOS Claude Desktop native window RPC",
		Tags:        []string{"desktop", "macos"},
		Request:     core.MacOSWindowRequest{},
		Response:    map[string]any{},
	}, s.macOSClaudeWindow)

	reg.GET("/api/macos/claude/connection", openapi.Operation{
		OperationID: "connectMacOSClaudeWindow",
		Summary:     "Ordered WebSocket channel for macOS Claude Desktop window input",
		Tags:        []string{"desktop", "macos"},
		WebSocket:   true,
	}, s.macOSWindowConnection)

	reg.GET("/api/macos/claude/frames", openapi.Operation{
		OperationID: "streamMacOSClaudeFrames",
		Summary:     "Binary frame WebSocket stream for macOS Claude Desktop",
		Tags:        []string{"desktop", "macos"},
		WebSocket:   true,
	}, s.macOSWindowFrames)

	reg.POST("/api/macos-browser/window", openapi.Operation{
		OperationID: "callMacOSBrowserWindow",
		Summary:     "Send a single macOS browser native window RPC",
		Tags:        []string{"desktop", "macos", "browser"},
		Request:     core.MacOSWindowRequest{},
		Response:    map[string]any{},
	}, s.macOSClaudeWindow)

	reg.GET("/api/macos-browser/connection", openapi.Operation{
		OperationID: "connectMacOSBrowserWindow",
		Summary:     "Ordered WebSocket channel for macOS browser window input",
		Tags:        []string{"desktop", "macos", "browser"},
		WebSocket:   true,
	}, s.macOSWindowConnection)

	reg.GET("/api/macos-browser/frames", openapi.Operation{
		OperationID: "streamMacOSBrowserFrames",
		Summary:     "Binary frame WebSocket stream for macOS browser window",
		Tags:        []string{"desktop", "macos", "browser"},
		WebSocket:   true,
	}, s.macOSWindowFrames)
}
