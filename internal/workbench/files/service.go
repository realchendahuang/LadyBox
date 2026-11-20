package files

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

// Compile-time check ensuring Service satisfies core.FilesBridge.
var _ core.FilesBridge = (*Service)(nil)

// OKResponse is the standard boolean acknowledgment DTO.
type OKResponse struct {
	OK bool `json:"ok"`
	ID string `json:"id,omitempty"`
}

// FileInputActionRequest describes `/api/input/files/:action` commands.
type FileInputActionRequest struct {
	Target    string  `json:"target"`
	ID        string  `json:"id"`
	Kind      string  `json:"kind"`
	X         float64 `json:"x"`
	Y         float64 `json:"y"`
	Surface   string  `json:"surface,omitempty"`
	Workspace string  `json:"workspace"`
	Window    uint32  `json:"window,omitempty"`
	PID       int32   `json:"pid,omitempty"`
}

// DesktopFileRequestsResponse describes pending desktop file chooser, download, and open items.
type DesktopFileRequestsResponse struct {
	Available   bool             `json:"available"`
	DownloadAck bool             `json:"downloadAck,omitempty"`
	Uploads     []map[string]any `json:"uploads"`
	Downloads   []map[string]any `json:"downloads"`
	Opens       []map[string]any `json:"opens"`
}

// DesktopFileOpenActionRequest describes a two-stage claim/complete desktop open action.
type DesktopFileOpenActionRequest struct {
	ID    string `json:"id"`
	Stage string `json:"stage"`
	Error string `json:"error,omitempty"`
}

// DesktopFileOpenResponse is returned when claiming a pending host file open/reveal request.
type DesktopFileOpenResponse struct {
	ID      string `json:"id,omitempty"`
	Path    string `json:"path,omitempty"`
	Action  string `json:"action,omitempty"`
	Handled bool   `json:"handled,omitempty"`
}

// Deps supplies external dependencies required by the files domain service.
type Deps struct {
	Runtime   core.RuntimeContext
	Guest     core.GuestExecutor
	GuestAPI  core.GuestAPIExecutor
	Projects  core.ProjectResolver
	Desktop   core.DesktopController
	Clipboard core.ClipboardBridge
	Terminals core.TerminalInspector
	Events    core.EventPublisher
	Jobs      core.JobLauncher
	Logger    *slog.Logger

	// Sibling/native hooks wired at Phase 3 assembly to preserve domain isolation.
	SanitizeUpload         func(name string, body io.Reader, contentLength int64) (io.Reader, int64, error)
	LinuxBrowserFile       func(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error)
	NativeBrowserFile      func(c *gin.Context, method, path string, body io.Reader)
	NativeBrowserDownload  func(ctx context.Context, id string) (io.ReadCloser, int64, string, error)
	OpenNativeFileDownload func(ctx context.Context, id string, request func(context.Context, string, string, any) ([]byte, error)) (io.ReadCloser, int64, string, error)
}

type nativeDownload struct {
	item core.BrowserDownloadInfo
	done chan struct{}
	err  error
}

// Service owns browser/desktop upload/download routing, host staging, and download progress tracking.
type Service struct {
	deps   Deps
	logger *slog.Logger

	bgCtx    context.Context
	bgCancel context.CancelFunc
	transfers errgroup.Group

	mu                     sync.Mutex
	nativeDownloads        map[string]*nativeDownload
	nativeDownloadSlots    chan struct{}
	nativeDownloadRevision uint64
}

// New constructs a files domain Service.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	return &Service{
		deps:     deps,
		logger:   logger,
		bgCtx:    bgCtx,
		bgCancel: bgCancel,
	}
}

// Close cancels background download transfers and waits for them to unwind.
func (s *Service) Close() error {
	s.bgCancel()
	return s.transfers.Wait()
}

// RegisterRoutes registers all file transfer HTTP routes on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.POST("/api/input/files/:action", openapi.Operation{
		OperationID: "postFileInputAction",
		Summary:     "Start, finish, cancel, choose directory, or retry desktop/browser file transfers",
		Tags:        []string{"files", "input"},
		Request:     FileInputActionRequest{},
		Response:    map[string]any{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict},
	}, s.fileInputAction)

	registry.HandleRaw(http.MethodPost, "/api/input/files/:target/:id", s.fileInputUpload)

	registry.GET("/api/input/files/desktop/requests", openapi.Operation{
		OperationID: "listDesktopFileRequests",
		Summary:     "Poll pending desktop file chooser requests, downloads, and open requests",
		Tags:        []string{"files", "desktop"},
		Response:    DesktopFileRequestsResponse{},
		Errors:      []int{http.StatusConflict, http.StatusServiceUnavailable},
	}, s.desktopFileRequests)

	registry.POST("/api/input/files/desktop/open", openapi.Operation{
		OperationID: "openDesktopFile",
		Summary:     "Claim or complete a host-side file open/reveal request",
		Tags:        []string{"files", "desktop"},
		Request:     DesktopFileOpenActionRequest{},
		Response:    DesktopFileOpenResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusBadGateway},
	}, s.desktopFileOpenAction)

	registry.HandleRaw(http.MethodPost, "/api/browser/files/uploads/:id", s.browserUpload)

	registry.GET("/api/browser/files/downloads/:id", openapi.Operation{
		OperationID: "getBrowserDownload",
		Summary:     "Resolve browser or desktop download metadata and save state",
		Tags:        []string{"files", "browser"},
		Response:    core.BrowserDownloadInfo{},
		Errors:      []int{http.StatusConflict},
	}, s.browserDownload)

	registry.HandleRaw(http.MethodGet, "/api/browser/files/downloads/:id/:action", s.browserDownload)

	registry.GET("/api/browser/files/saved", openapi.Operation{
		OperationID: "listSavedBrowserDownloads",
		Summary:     "List persistently recorded host downloads",
		Tags:        []string{"files", "browser"},
		Response:    []core.SavedDownload{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.savedBrowserDownloads)
}

func (s *Service) isNativeGuest() bool {
	return s.deps.Runtime != nil && (s.deps.Runtime.MacOSProfile() != nil || s.deps.Runtime.WindowsProfile() != nil)
}

func (s *Service) publishDownloadsResult(target string, result map[string]any) {
	if s.deps.Events == nil || result == nil {
		return
	}
	payload := controlws.DownloadsPayload{
		Target:   target,
		Revision: s.NativeDownloadRevision(),
	}
	if v, ok := result["uploads"]; ok && v != nil {
		if raw, err := json.Marshal(v); err == nil {
			payload.Uploads = raw
		}
	}
	if v, ok := result["downloads"]; ok && v != nil {
		if raw, err := json.Marshal(v); err == nil {
			payload.Downloads = raw
		}
	}
	if v, ok := result["opens"]; ok && v != nil {
		if raw, err := json.Marshal(v); err == nil {
			payload.Opens = raw
		}
	}
	s.deps.Events.Publish(string(controlws.EventDownloads), payload)
}

func (s *Service) publishDownloadItem(item core.BrowserDownloadInfo) {
	if s.deps.Events == nil {
		return
	}
	target := item.Target
	if target == "" {
		target = "browser"
	}
	raw, err := json.Marshal([]core.BrowserDownloadInfo{item})
	if err != nil {
		return
	}
	s.deps.Events.Publish(string(controlws.EventDownloads), controlws.DownloadsPayload{
		Target:    target,
		Revision:  s.NativeDownloadRevision(),
		Downloads: raw,
	})
}

// RunDesktopPollLoop polls pending desktop file requests using errgroup and
// emits changes onto core.EventPublisher until ctx is cancelled.
func (s *Service) RunDesktopPollLoop(ctx context.Context) error {
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		ticker := time.NewTicker(1500 * time.Millisecond)
		defer ticker.Stop()
		var lastDigest string
		for {
			select {
			case <-gctx.Done():
				return gctx.Err()
			case <-ticker.C:
				if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
					continue
				}
				reqCtx, cancel := context.WithTimeout(gctx, 5*time.Second)
				result, err := s.GuestFiles(reqCtx, "desktop", http.MethodGet, "/requests", nil, "")
				cancel()
				if err != nil {
					continue
				}
				s.RememberDesktopDownloads(result)
				ackCtx, ackCancel := context.WithTimeout(gctx, 5*time.Second)
				s.acknowledgeDesktopDownloads(ackCtx, result)
				ackCancel()
				raw, _ := json.Marshal(result)
				if string(raw) != lastDigest {
					lastDigest = string(raw)
					s.publishDownloadsResult("desktop", result)
				}
			}
		}
	})
	return g.Wait()
}
