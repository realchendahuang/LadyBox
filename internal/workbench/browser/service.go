package browser

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

// Compile-time checks ensuring Service satisfies its core domain interfaces.
var (
	_ core.GuestAPIExecutor  = (*Service)(nil)
	_ core.BrowserController = (*Service)(nil)
)

var (
	errBrowserNotReady = errors.New("环境尚未就绪")
	errBrowserBusy     = errors.New("环境正在执行其他操作")
)

// BrowserInput is the JSON DTO accepted by `/api/browser/:action` and `/api/input`.
type BrowserInput struct {
	Incognito      bool    `json:"incognito,omitempty"`
	Enabled        *bool   `json:"enabled,omitempty"`
	CookieKey      string  `json:"cookieKey,omitempty"`
	Scope          string  `json:"scope,omitempty"`
	Query          string  `json:"query,omitempty"`
	Page           int     `json:"page,omitempty"`
	Left           string  `json:"left,omitempty"`
	Right          string  `json:"right,omitempty"`
	ID             string  `json:"id"`
	URL            string  `json:"url"`
	X              int     `json:"x,omitempty"`
	Y              int     `json:"y,omitempty"`
	DeltaX         int     `json:"deltaX,omitempty"`
	DeltaY         int     `json:"deltaY,omitempty"`
	Width          int     `json:"width,omitempty"`
	Height         int     `json:"height,omitempty"`
	Scale          float64 `json:"scale,omitempty"`
	Workspace      string  `json:"workspace,omitempty"`
	ProjectID      string  `json:"project_id,omitempty"`
	ProjectGrant   string  `json:"grant,omitempty"`
	Text           string  `json:"text,omitempty"`
	Mode           string  `json:"mode,omitempty"`
	Target         string  `json:"target,omitempty"`
	Session        string  `json:"session,omitempty"`
	Context        string  `json:"context,omitempty"`
	Sequence       int     `json:"sequence"`
	SelectionStart int     `json:"selectionStart,omitempty"`
	SelectionEnd   int     `json:"selectionEnd,omitempty"`
}

// BrowserPreferencesDTO gets or updates the guest browser home page URL.
type BrowserPreferencesDTO struct {
	BrowserHomeURL string `json:"browser_home_url"`
}

// Deps supplies external dependencies required by the browser domain service.
type Deps struct {
	Runtime     core.RuntimeContext
	Preferences core.PreferencesProvider
	Guest       core.GuestExecutor
	Projects    core.ProjectResolver
	Files       core.FilesBridge
	Display     core.DisplayViewController
	Events      core.EventPublisher
	Logger      *slog.Logger
}

// Service owns guest browser lifecycle, HTTP/SSE/RFB transports, and extensions.
type Service struct {
	deps   Deps
	logger *slog.Logger

	mu             sync.Mutex
	browserControl *browserClient
}

// New constructs a browser domain Service.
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

// RegisterRoutes registers all browser, input, and extension endpoints on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.GET("/api/browser/tabs", openapi.Operation{
		OperationID: "getBrowserTabs",
		Summary:     "Get open browser tabs and download/upload state",
		Tags:        []string{"browser"},
		Response:    map[string]any{},
		Errors:      []int{http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable},
	}, s.browser)

	registry.HandleRaw(http.MethodGet, "/api/browser/events", s.browserEvents)

	registry.GET("/api/browser/preferences", openapi.Operation{
		OperationID: "getBrowserPreferences",
		Summary:     "Get configured browser home page URL",
		Tags:        []string{"browser"},
		Response:    BrowserPreferencesDTO{},
	}, s.browserPreferences)

	registry.POST("/api/browser/preferences", openapi.Operation{
		OperationID: "updateBrowserPreferences",
		Summary:     "Validate and persist guest browser home page URL",
		Tags:        []string{"browser"},
		Request:     BrowserPreferencesDTO{},
		Response:    BrowserPreferencesDTO{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.browserPreferences)

	registry.HandleRaw(http.MethodPost, "/api/browser/extensions/upload", s.browserExtensionUpload)

	registry.POST("/api/browser/:action", openapi.Operation{
		OperationID: "runBrowserAction",
		Summary:     "Execute a guest browser navigation, tab, cookie, editor, or extension action",
		Tags:        []string{"browser"},
		Request:     BrowserInput{},
		Response:    map[string]any{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable},
	}, s.browser)

	registry.POST("/api/input", openapi.Operation{
		OperationID: "sendRemoteIMEInput",
		Summary:     "Forward IME composition events to browser or desktop inputs",
		Tags:        []string{"browser", "input"},
		Request:     BrowserInput{},
		Response:    map[string]any{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusBadGateway},
	}, s.remoteInput)
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime == nil {
		return context.Background()
	}
	return s.deps.Runtime.LifetimeContext()
}

// Audit checks browser daemon readiness via GET /health against the active guest controller.
func (s *Service) Audit(ctx context.Context) ([]byte, error) {
	return s.GuestAPI(ctx, http.MethodGet, "/health", nil)
}

// SetBrowserHome updates the active guest browser's new-tab homepage URL.
func (s *Service) SetBrowserHome(ctx context.Context, home string) error {
	body, _ := json.Marshal(map[string]string{"url": home})
	_, err := s.GuestAPI(ctx, http.MethodPost, "/homepage", body)
	return err
}

// SetBrowserTransportForTest installs a custom RoundTripper on the Linux guest
// browser client and returns a cleanup function that closes it.
func (s *Service) SetBrowserTransportForTest(ctx context.Context, rt http.RoundTripper) func() {
	client := newBrowserClient(ctx, s.logger)
	client.http.Transport = rt
	s.mu.Lock()
	previous := s.browserControl
	s.browserControl = client
	s.mu.Unlock()
	if previous != nil {
		previous.close()
	}
	return func() {
		s.mu.Lock()
		if s.browserControl == client {
			s.browserControl = nil
		}
		s.mu.Unlock()
		client.close()
	}
}

// Close tears down cached Linux guest browser control connections.
func (s *Service) Close() {
	s.mu.Lock()
	linuxClient := s.browserControl
	s.browserControl = nil
	s.mu.Unlock()
	if linuxClient != nil {
		linuxClient.close()
	}
}

// ProxyLinuxBrowserFile opens a binary upload/download stream to the Linux guest browser controller.
func (s *Service) ProxyLinuxBrowserFile(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error) {
	return s.browserClient().file(ctx, token, method, path, body, length)
}

// RunEventLoop continuously subscribes to browser state and clipboard events
// while ready and publishes updates onto core.EventPublisher for Control WS clients.
func (s *Service) RunEventLoop(ctx context.Context) error {
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		const (
			readyRetryDelay  = 250 * time.Millisecond
			idleMinBackoff   = 500 * time.Millisecond
			idleMaxBackoff   = 2 * time.Second
			errorMaxBackoff  = 3 * time.Second
		)
		idleBackoff := idleMinBackoff
		errBackoff := 500 * time.Millisecond
		for {
			if gctx.Err() != nil {
				return gctx.Err()
			}
			if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
				timer := time.NewTimer(idleBackoff)
				select {
				case <-gctx.Done():
					timer.Stop()
					return gctx.Err()
				case <-timer.C:
					idleBackoff = min(idleBackoff*2, idleMaxBackoff)
					continue
				}
			}
			idleBackoff = idleMinBackoff
			body, err := s.subscribeBrowser(gctx)
			if err != nil {
				timer := time.NewTimer(errBackoff)
				select {
				case <-gctx.Done():
					timer.Stop()
					return gctx.Err()
				case <-timer.C:
					errBackoff = min(errBackoff*2, errorMaxBackoff)
					continue
				}
			}
			errBackoff = 500 * time.Millisecond
			_ = s.writeBrowserEvents(gctx, io.Discard, body)
			_ = body.Close()
			if gctx.Err() != nil {
				return gctx.Err()
			}
			timer := time.NewTimer(readyRetryDelay)
			select {
			case <-gctx.Done():
				timer.Stop()
				return gctx.Err()
			case <-timer.C:
			}
		}
	})
	return g.Wait()
}
