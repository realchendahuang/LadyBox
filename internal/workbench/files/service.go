package files

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

const (
	defaultDesktopPollInterval   = 1500 * time.Millisecond
	maxDesktopPollBackoff        = 60 * time.Second
)

// Compile-time check ensuring Service satisfies core.FilesBridge.
var _ core.FilesBridge = (*Service)(nil)

// OKResponse is the standard boolean acknowledgment DTO.
type OKResponse struct {
	OK bool   `json:"ok"`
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
	Terminals core.TerminalInspector
	Events    core.EventPublisher
	Jobs      core.JobLauncher
	Logger    *slog.Logger

	// Sibling hooks wired at Phase 3 assembly to preserve domain isolation.
	SanitizeUpload   func(name string, body io.Reader, contentLength int64) (io.Reader, int64, error)
	LinuxBrowserFile func(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error)
}

// Service owns browser/desktop upload/download routing, host staging, and download progress tracking.
type Service struct {
	deps   Deps
	logger *slog.Logger

	bgCtx        context.Context
	bgCancel     context.CancelFunc
	transfers    errgroup.Group
	pollInterval time.Duration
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

func (s *Service) publishDownloadsResult(target string, result map[string]any) {
	if s.deps.Events == nil || result == nil {
		return
	}
	payload := controlws.DownloadsPayload{
		Target: target,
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

// RunDesktopPollLoop polls pending desktop file requests using errgroup and
// emits changes onto core.EventPublisher until ctx is cancelled.
// When the guest does not provide /run/ws-desktop/files.sock, polling silently
// pauses until the VM stops and restarts to avoid flooding logs and SSH.
func (s *Service) RunDesktopPollLoop(ctx context.Context) error {
	baseInterval := s.pollInterval
	if baseInterval <= 0 {
		baseInterval = defaultDesktopPollInterval
	}
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		pausedInterval := min(baseInterval*4, 6*time.Second)
		delay := baseInterval
		timer := time.NewTimer(delay)
		defer timer.Stop()
		var (
			lastDigest         string
			pausedUntilRestart bool
		)
		for {
			select {
			case <-gctx.Done():
				return gctx.Err()
			case <-timer.C:
				if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
					pausedUntilRestart = false
					delay = min(max(delay*2, baseInterval), pausedInterval)
					timer.Reset(delay)
					continue
				}
				if pausedUntilRestart {
					timer.Reset(pausedInterval)
					continue
				}
				reqCtx, cancel := context.WithTimeout(gctx, 5*time.Second)
				result, err := s.GuestFiles(reqCtx, "desktop", http.MethodGet, "/requests", nil, "")
				cancel()
				if err != nil {
					if errors.Is(err, errDesktopFilesSocketUnavailable) {
						pausedUntilRestart = true
						delay = pausedInterval
					} else {
						delay = min(delay*2, maxDesktopPollBackoff)
					}
					timer.Reset(delay)
					continue
				}
				delay = baseInterval
				s.RememberDesktopDownloads(result)
				raw, _ := json.Marshal(result)
				if string(raw) != lastDigest {
					lastDigest = string(raw)
					s.publishDownloadsResult("desktop", result)
				}
				timer.Reset(delay)
			}
		}
	})
	return g.Wait()
}
