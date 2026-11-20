package clipboard

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"sync"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// Compile-time check ensuring Service satisfies core.ClipboardBridge.
var _ core.ClipboardBridge = (*Service)(nil)

// OKResponse is the standard boolean acknowledgment DTO.
type OKResponse struct {
	OK bool `json:"ok"`
}

// ClipboardCopyRequest describes a two-phase explicit macOS guest copy operation.
type ClipboardCopyRequest struct {
	Phase    string `json:"phase"`
	Session  string `json:"session"`
	Revision *int   `json:"revision"`
}

// ClipboardCopyResponse returns copied text and macOS pasteboard session metadata.
type ClipboardCopyResponse struct {
	Text     *string `json:"text,omitempty"`
	Session  string  `json:"session"`
	Revision int     `json:"revision"`
	Error    string  `json:"error,omitempty"`
}

// ClipboardFilesResponse returns the opaque token referencing staged clipboard files.
type ClipboardFilesResponse struct {
	Files string `json:"files"`
}

// ImageInputRequest describes image/text paste and paste-target binding payloads.
type ImageInputRequest struct {
	PNG      string  `json:"png"`
	Text     *string `json:"text,omitempty"`
	Surface  string  `json:"surface,omitempty"`
	Target   string  `json:"target"`
	ID       string  `json:"id"`
	Transfer string  `json:"transfer,omitempty"`
	Context  string  `json:"context,omitempty"`
	Window   uint32  `json:"window,omitempty"`
	PID      int32   `json:"pid,omitempty"`
}

// PasteStartResponse describes an active paste binding token or context.
type PasteStartResponse struct {
	Available bool   `json:"available"`
	Transfer  string `json:"transfer,omitempty"`
	Context   string `json:"context,omitempty"`
}

// Deps supplies external dependencies required by the clipboard domain service.
type Deps struct {
	Runtime   core.RuntimeContext
	Guest     core.GuestExecutor
	GuestAPI  core.GuestAPIExecutor
	Files     core.FilesBridge
	Browser   core.BrowserController
	Desktop   core.NativeGuestBridge
	Terminals core.TerminalInspector
	Logger    *slog.Logger

	// Native/sibling hooks wired at facade assembly to preserve domain boundaries.
	NativeBrowserRequest   func(ctx context.Context, method, path string, input any) ([]byte, error)
	NativeBrowserPasteData func(ctx context.Context, id string, data []byte, transfer, mime string) ([]byte, error)
	MacOSPasteDesktopImage func(ctx context.Context, data []byte, window core.MacOSWindowRequest) (map[string]any, error)
	ValidMacOSAttachment   func(value, name string) bool
	WindowsSaveAttachment  func(ctx context.Context, name string, body io.Reader) (map[string]any, error)
}

// Service owns bidirectional clipboard streaming, file archive exchange, and image/text paste.
type Service struct {
	deps   Deps
	logger *slog.Logger

	mu                    sync.Mutex
	clipboardCancel       context.CancelFunc
	clipboardGuestSession string
	clipboardRelease      func([]string)
	clipboardFiles        map[string]clipboardFileSelection
}

// New constructs a clipboard domain Service.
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

// Close terminates any active shared clipboard stream and clears tracked selections.
func (s *Service) Close() {
	s.mu.Lock()
	cancel := s.clipboardCancel
	s.clipboardCancel = nil
	s.clipboardRelease = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.clearClipboardFiles()
}

// RegisterRoutes registers all clipboard and input paste endpoints on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.HandleRaw(http.MethodGet, "/api/clipboard", s.sharedClipboard)
	registry.POST("/api/clipboard/copy", openapi.Operation{
		OperationID: "copyClipboard",
		Summary:     "Copy selected text from macOS guest clipboard",
		Tags:        []string{"clipboard"},
		Request:     ClipboardCopyRequest{},
		Response:    ClipboardCopyResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusBadGateway},
	}, s.clipboardCopy)
	registry.HandleRaw(http.MethodPost, "/api/clipboard/files", s.importClipboardFiles)
	registry.HandleRaw(http.MethodGet, "/api/clipboard/files/:id", s.exportClipboardFiles)
	registry.DELETE("/api/clipboard/files/:id", openapi.Operation{
		OperationID: "releaseClipboardFiles",
		Summary:     "Release cached clipboard file selection",
		Tags:        []string{"clipboard"},
		Response:    OKResponse{},
	}, s.deleteClipboardFiles)

	registry.POST("/api/input/image", openapi.Operation{
		OperationID: "pasteInputImage",
		Summary:     "Paste a PNG image into browser, desktop, or terminal",
		Tags:        []string{"clipboard", "input"},
		Request:     ImageInputRequest{},
		Response:    map[string]any{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusBadGateway},
	}, s.imageInput)
	registry.POST("/api/input/text", openapi.Operation{
		OperationID: "pasteInputText",
		Summary:     "Paste plain text into a browser input",
		Tags:        []string{"clipboard", "input"},
		Request:     ImageInputRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.textInput)
	registry.POST("/api/input/paste/start", openapi.Operation{
		OperationID: "startPasteInput",
		Summary:     "Bind a focused input target before pasting text or images",
		Tags:        []string{"clipboard", "input"},
		Request:     ImageInputRequest{},
		Response:    PasteStartResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.pasteInputStart)
	registry.POST("/api/input/paste/cancel", openapi.Operation{
		OperationID: "cancelPasteInput",
		Summary:     "Cancel an active paste binding",
		Tags:        []string{"clipboard", "input"},
		Request:     ImageInputRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.pasteInputCancel)
}
