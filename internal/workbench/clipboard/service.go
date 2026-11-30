package clipboard

import (
	"context"
	"log/slog"
	"net/http"
	"sync"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// OKResponse is the standard boolean acknowledgment DTO.
type OKResponse struct {
	OK bool `json:"ok"`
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
	Terminals core.TerminalInspector
	Logger    *slog.Logger
}

const maxConcurrentImageInputs = 2

// Service owns bidirectional clipboard streaming, file archive exchange, and image/text paste.
type Service struct {
	deps   Deps
	logger *slog.Logger

	mu                    sync.Mutex
	clipboardCancel       context.CancelFunc
	clipboardGuestSession string
	clipboardRelease      func([]string)
	clipboardFiles        map[string]clipboardFileSelection
	imageSem              chan struct{}
}

// New constructs a clipboard domain Service.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		deps:     deps,
		logger:   logger,
		imageSem: make(chan struct{}, maxConcurrentImageInputs),
	}
}

func (s *Service) imageInputSem() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.imageSem == nil {
		s.imageSem = make(chan struct{}, maxConcurrentImageInputs)
	}
	return s.imageSem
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
