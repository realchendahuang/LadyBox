package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os/exec"
	"sync"
	"sync/atomic"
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

// BrowserClipboardInput identifies an ephemeral copy item inside a native browser tab.
type BrowserClipboardInput struct {
	ID       string `json:"id"`
	Tab      string `json:"tab"`
	Context  string `json:"context"`
	Document string `json:"document"`
}

// BrowserPreferencesDTO gets or updates the guest browser home page URL.
type BrowserPreferencesDTO struct {
	BrowserHomeURL string `json:"browser_home_url"`
}

// LocalExtensionInstallRequest selects an unpacked Chromium extension from host profiles to stage.
type LocalExtensionInstallRequest struct {
	Profile                string `json:"profile"`
	ID                     string `json:"id"`
	Version                string `json:"version"`
	ConfirmFingerprintRisk bool   `json:"confirm_fingerprint_risk"`
}

// MacBrowserActionRequest executes legacy macOS browser compatibility operations.
type MacBrowserActionRequest struct {
	Timezone  string `json:"timezone,omitempty"`
	Network   bool   `json:"network,omitempty"`
	Action    string `json:"action"`
	URL       string `json:"url,omitempty"`
	Workspace string `json:"workspace,omitempty"`
	Folder    string `json:"folder,omitempty"`
	X         int    `json:"x"`
	Y         int    `json:"y"`
	DX        int    `json:"dx"`
	DY        int    `json:"dy"`
	Double    bool   `json:"double,omitempty"`
	Key       string `json:"key,omitempty"`
	Text      string `json:"text,omitempty"`
	Meta      bool   `json:"meta,omitempty"`
	Ctrl      bool   `json:"ctrl,omitempty"`
	Shift     bool   `json:"shift,omitempty"`
	Alt       bool   `json:"alt,omitempty"`
}

// Deps supplies external dependencies required by the browser domain service.
type Deps struct {
	Runtime     core.RuntimeContext
	Preferences core.PreferencesProvider
	Guest       core.GuestExecutor
	Projects    core.ProjectResolver
	Files       core.FilesBridge
	Display     core.DisplayViewController
	Desktop     core.DesktopController
	Events      core.EventPublisher
	Logger      *slog.Logger

	// Overrideable factory/hook for testing Linux local browser test transports.
	LocalBrowserRoots func() []localBrowserRoot
}

// Service owns guest browser lifecycle, HTTP/SSE/RFB transports, extensions, and favorites.
type Service struct {
	deps   Deps
	logger *slog.Logger

	mu                    sync.Mutex
	browserControl        *browserClient
	windowsBrowserControl *WindowsBrowserClient
	favoritesMu           sync.Mutex
	nativeBrowserUsed     atomic.Int64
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

// RegisterRoutes registers all browser, favorites, input, and extension endpoints on registry.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	registry.GET("/api/favorites", openapi.Operation{
		OperationID: "getFavorites",
		Summary:     "Read persisted browser favorites and folders",
		Tags:        []string{"browser", "favorites"},
		Response:    core.Favorites{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.serveFavorites)

	registry.POST("/api/favorites", openapi.Operation{
		OperationID: "updateFavorites",
		Summary:     "Save, rename, or delete a favorite bookmark or folder",
		Tags:        []string{"browser", "favorites"},
		Request:     core.FavoriteChange{},
		Response:    core.Favorites{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.serveFavorites)

	registry.GET("/api/browser/tabs", openapi.Operation{
		OperationID: "getBrowserTabs",
		Summary:     "Get open browser tabs and download/upload state",
		Tags:        []string{"browser"},
		Response:    map[string]any{},
		Errors:      []int{http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable},
	}, s.browser)

	registry.HandleRaw(http.MethodGet, "/api/browser/events", s.browserEvents)

	registry.POST("/api/browser/clipboard", openapi.Operation{
		OperationID: "readNativeBrowserClipboard",
		Summary:     "Fetch verified text or PNG bytes captured from a native browser copy event",
		Tags:        []string{"browser", "clipboard"},
		Request:     BrowserClipboardInput{},
		Response:    map[string]string{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotImplemented, http.StatusBadGateway},
	}, s.browserClipboard)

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

	registry.GET("/api/client/browser-extensions", openapi.Operation{
		OperationID: "listLocalBrowserExtensions",
		Summary:     "List MV3 extensions installed in host browser profiles",
		Tags:        []string{"browser", "extensions"},
		Response:    map[string]any{},
	}, s.localBrowserExtensions)

	registry.POST("/api/client/browser-extensions", openapi.Operation{
		OperationID: "packageLocalBrowserExtension",
		Summary:     "Package an unpacked host extension ZIP with identifying keys stripped",
		Tags:        []string{"browser", "extensions"},
		Request:     LocalExtensionInstallRequest{},
		ContentType: "application/zip",
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict},
	}, s.localBrowserExtensions)

	registry.POST("/api/input", openapi.Operation{
		OperationID: "sendRemoteIMEInput",
		Summary:     "Forward IME composition events to browser or desktop inputs",
		Tags:        []string{"browser", "input"},
		Request:     BrowserInput{},
		Response:    map[string]any{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusBadGateway},
	}, s.remoteInput)

	if s.deps.Runtime != nil && s.deps.Runtime.MacOSProfile() != nil {
		registry.POST("/api/macos-browser/action", openapi.Operation{
			OperationID: "runMacOSBrowserAction",
			Summary:     "Execute legacy macOS guest browser compatibility action",
			Tags:        []string{"browser", "macos"},
			Request:     MacBrowserActionRequest{},
			Response:    map[string]any{},
			Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusServiceUnavailable},
		}, s.macOSBrowserAction)
	}
}

func (s *Service) isNativeGuest() bool {
	return s.deps.Runtime != nil && (s.deps.Runtime.MacOSProfile() != nil || s.deps.Runtime.WindowsProfile() != nil)
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime == nil {
		return context.Background()
	}
	return s.deps.Runtime.LifetimeContext()
}

// Audit runs a browser environment/network audit against the active guest controller.
func (s *Service) Audit(ctx context.Context) ([]byte, error) {
	return s.GuestAPI(ctx, http.MethodGet, "/audit", nil)
}

// AuditNativeBrowser executes an audit/diagnostic RPC against the native guest browser client.
func (s *Service) AuditNativeBrowser(ctx context.Context, path string, body any) ([]byte, error) {
	return s.nativeBrowserClient().Request(ctx, http.MethodPost, path, body)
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

// NoteNativeBrowserUse updates the last-used timestamp to keep native polling responsive.
func (s *Service) NoteNativeBrowserUse() {
	s.nativeBrowserUsed.Store(time.Now().UnixNano())
}

// NewWindowsPhoneBrowser creates a dedicated native browser relay client for mobile sessions.
func (s *Service) NewWindowsPhoneBrowser(ctx context.Context) (core.NativeBrowserClient, error) {
	if s.deps.Runtime == nil {
		return nil, errBrowserNotReady
	}
	return NewWindowsBrowserClient(ctx, s.deps.Runtime.Profile()), nil
}

// NewMacOSPhoneBrowser creates a dedicated SSH-backed native browser relay client for mobile sessions.
func (s *Service) NewMacOSPhoneBrowser(ctx context.Context, start func(context.Context) (*exec.Cmd, error)) core.NativeBrowserClient {
	cctx, cancel := context.WithCancel(ctx)
	return &WindowsBrowserClient{
		ctx:         cctx,
		cancel:      cancel,
		ownsBrowser: true,
		start:       start,
		logger:      s.logger,
	}
}

// Close tears down cached Linux and native guest browser control connections.
func (s *Service) Close() {
	s.mu.Lock()
	linuxClient := s.browserControl
	s.browserControl = nil
	s.mu.Unlock()
	if linuxClient != nil {
		linuxClient.close()
	}
	s.CloseWindowsBrowser()
}

// PhoneGuestRequest relays a bounded POST request to the Linux guest browser daemon.
func (s *Service) PhoneGuestRequest(ctx context.Context, token, path string, body []byte, limit int64) ([]byte, int, error) {
	res, err := s.browserClient().open(ctx, token, http.MethodPost, path, "application/json", bytes.NewReader(body), int64(len(body)), 15*time.Second)
	if err != nil {
		return nil, http.StatusBadGateway, err
	}
	defer res.Body.Close()
	if limit <= 0 {
		limit = browserResponseLimit
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, http.StatusBadGateway, err
	}
	if int64(len(data)) > limit {
		return nil, http.StatusBadGateway, errors.New("手机浏览器响应超出大小限制")
	}
	return data, res.StatusCode, nil
}

// ProxyLinuxBrowserFile opens a binary upload/download stream to the Linux guest browser controller.
func (s *Service) ProxyLinuxBrowserFile(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error) {
	return s.browserClient().file(ctx, token, method, path, body, length)
}

// DownloadNativeBrowserFile opens a chunked download stream from the native guest browser client.
func (s *Service) DownloadNativeBrowserFile(ctx context.Context, id string) (io.ReadCloser, int64, string, error) {
	return s.nativeBrowserClient().Download(ctx, id)
}

// NativeBrowserRequest forwards a JSON RPC call to the active native guest browser client.
func (s *Service) NativeBrowserRequest(ctx context.Context, method, path string, input any) ([]byte, error) {
	return s.nativeBrowserClient().Request(ctx, method, path, input)
}

// NativeBrowserPasteData streams text or PNG paste chunks to the active native guest browser client.
func (s *Service) NativeBrowserPasteData(ctx context.Context, id string, data []byte, transfer, mime string) ([]byte, error) {
	return s.nativeBrowserClient().PasteData(ctx, id, data, transfer, mime)
}

// RunEventLoop continuously subscribes to browser state and clipboard events
// while ready and publishes updates onto core.EventPublisher for Control WS clients.
func (s *Service) RunEventLoop(ctx context.Context) error {
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		for {
			if gctx.Err() != nil {
				return gctx.Err()
			}
			if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
				timer := time.NewTimer(250 * time.Millisecond)
				select {
				case <-gctx.Done():
					timer.Stop()
					return gctx.Err()
				case <-timer.C:
					continue
				}
			}
			body, err := s.subscribeBrowser(gctx)
			if err != nil {
				timer := time.NewTimer(500 * time.Millisecond)
				select {
				case <-gctx.Done():
					timer.Stop()
					return gctx.Err()
				case <-timer.C:
					continue
				}
			}
			_ = s.writeBrowserEvents(gctx, io.Discard, body)
			_ = body.Close()
			if gctx.Err() != nil {
				return gctx.Err()
			}
			timer := time.NewTimer(250 * time.Millisecond)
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
