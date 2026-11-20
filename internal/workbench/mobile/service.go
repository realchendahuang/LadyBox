package mobile

import (
	"context"
	"log/slog"
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.MobileCoordinator = (*Service)(nil)

// Deps provides all cross-domain dependencies required by the mobile domain service.
type Deps struct {
	Runtime      core.RuntimeContext
	Prefs        core.PreferencesProvider
	Guest        core.GuestExecutor
	Jobs         core.JobLauncher
	DisplayViews core.DisplayViewController
	Safety       core.SafetyController
	Browser      core.BrowserController
	Desktop      core.DesktopController
	Projects     core.ProjectResolver
	Terminals    core.TerminalInspector
	Accounts     core.AccountManager
	Auth         core.AuthProvider
	Events       core.EventPublisher
	Assets       core.EmbeddedAssets
	Logger       *slog.Logger
}

// Service owns phone pairing, paired remote browser/desktop surfaces, mobile CLI turns,
// shared terminal conversation views/discovery, and session metadata management.
type Service struct {
	deps            Deps
	logger          *slog.Logger
	ctx             context.Context
	cancel          context.CancelFunc
	phones          mobilePairing
	mobileCLI       mobileCLIStore
	conversationMu  sync.Mutex
	mobileConnectMu sync.Mutex
	bg              errgroup.Group

	cliBundleOnce    sync.Once
	cliChannelSum    [32]byte
	cliChannelPacked string
}

// New constructs a mobile domain Service.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "mobile")
	}
	baseCtx := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		baseCtx = deps.Runtime.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(baseCtx)
	return &Service{
		deps:   deps,
		logger: logger,
		ctx:    ctx,
		cancel: cancel,
	}
}

// Close revokes paired phone rooms, cancels active mobile turns, and waits for background workers.
func (s *Service) Close() error {
	if s == nil {
		return nil
	}
	s.stopPhone()
	s.mobileCLI.stopAll()
	s.cancel()
	return s.bg.Wait()
}

func (s *Service) lifetimeContext() context.Context {
	if s == nil {
		return context.Background()
	}
	return s.ctx
}

func (s *Service) profile() string {
	if s == nil || s.deps.Runtime == nil {
		return ""
	}
	return s.deps.Runtime.Profile()
}

func (s *Service) isWindowsGuest() bool {
	return s != nil && s.deps.Runtime != nil && s.deps.Runtime.WindowsProfile() != nil
}

func (s *Service) isMacOSGuest() bool {
	return s != nil && s.deps.Runtime != nil && s.deps.Runtime.MacOSProfile() != nil
}

func (s *Service) isReadyAndOpen() bool {
	return s != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing()
}

func (s *Service) tryLockOp() (func(), bool) {
	if s == nil || s.deps.Runtime == nil {
		return func() {}, true
	}
	op := s.deps.Runtime.OpLocker()
	if op == nil {
		return func() {}, true
	}
	if !op.TryLock() {
		return nil, false
	}
	return op.Unlock, true
}

func (s *Service) lockOp() func() {
	if s == nil || s.deps.Runtime == nil {
		return func() {}
	}
	op := s.deps.Runtime.OpLocker()
	if op == nil {
		return func() {}
	}
	op.Lock()
	return op.Unlock
}

// RegisterRoutes mounts all phone pairing, remote phone surfaces, CLI session, and metadata routes.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	if registry == nil {
		return
	}

	// Mobile pairing & device identity.
	registry.GET("/api/mobile-pair", openapi.Operation{
		OperationID: "getMobilePairingStatus",
		Summary:     "Get paired phone status and keep-awake state",
		Tags:        []string{"mobile"},
		Response:    PhoneStatusResponse{},
	}, s.phoneStatus)

	registry.POST("/api/mobile-pair", openapi.Operation{
		OperationID: "pairMobileDevice",
		Summary:     "Create a pairing room and QR code for enrolling a phone",
		Tags:        []string{"mobile"},
		Request:     PairPhoneRequest{},
		Response:    PairPhoneResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.pairPhone)

	registry.DELETE("/api/mobile-pair", openapi.Operation{
		OperationID: "removeMobileDevice",
		Summary:     "Revoke and delete the paired phone device",
		Tags:        []string{"mobile"},
		Response:    RemovePhoneResponse{},
	}, s.removePhone)

	registry.POST("/api/mobile/device", openapi.Operation{
		OperationID: "reportMobileDevice",
		Summary:     "Report paired phone platform and model metadata",
		Tags:        []string{"mobile"},
		Request:     mobilelink.DeviceInfo{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden},
	}, s.reportPhoneDevice)

	// Phone remote browser & desktop surfaces.
	registry.GET("/api/mobile/browser/favorites", openapi.Operation{
		OperationID: "getMobileBrowserFavorites",
		Summary:     "Read browser favorites for mobile remote browser",
		Tags:        []string{"mobile", "browser"},
		Response:    core.Favorites{},
	}, s.serveFavorites)

	registry.POST("/api/mobile/browser/favorites", openapi.Operation{
		OperationID: "updateMobileBrowserFavorites",
		Summary:     "Update browser favorites from mobile remote browser",
		Tags:        []string{"mobile", "browser"},
		Request:     core.FavoriteChange{},
		Response:    core.Favorites{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.serveFavorites)

	for _, surface := range []phoneSurface{phoneBrowser, phoneDesktop} {
		tag := string(surface)
		base := "/api/mobile/" + tag
		surfaceKind := surface
		registry.POST(base+"/open", openapi.Operation{
			OperationID: "openMobile" + surfaceTitle(surfaceKind) + "Surface",
			Summary:     "Open a paired phone remote " + tag + " surface session",
			Tags:        []string{"mobile", tag},
			Request:     core.PhoneSurfaceInput{},
			Response:    map[string]any{},
			Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusTooEarly, http.StatusUpgradeRequired, http.StatusNotImplemented, http.StatusBadGateway, http.StatusServiceUnavailable},
		}, func(c *gin.Context) { s.phoneSurfaceRequest(surfaceKind, c) })

		registry.GET(base+"/{id}/frame", openapi.Operation{
			OperationID: "getMobile" + surfaceTitle(surfaceKind) + "Frame",
			Summary:     "Fetch the current frame for a paired phone remote " + tag + " surface",
			Tags:        []string{"mobile", tag},
			Query:       PhoneFrameQuery{},
			Response:    map[string]any{},
			Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusGone, http.StatusTooEarly, http.StatusUpgradeRequired, http.StatusNotImplemented, http.StatusBadGateway, http.StatusServiceUnavailable},
		}, func(c *gin.Context) { s.phoneSurfaceRequest(surfaceKind, c) })

		registry.POST(base+"/{id}/action", openapi.Operation{
			OperationID: "actMobile" + surfaceTitle(surfaceKind) + "Surface",
			Summary:     "Dispatch an input or navigation action on a paired phone remote " + tag + " surface",
			Tags:        []string{"mobile", tag},
			Request:     core.PhoneSurfaceInput{},
			Response:    map[string]any{},
			Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusGone, http.StatusBadGateway, http.StatusServiceUnavailable},
		}, func(c *gin.Context) { s.phoneSurfaceRequest(surfaceKind, c) })

		registry.POST(base+"/{id}/close", openapi.Operation{
			OperationID: "closeMobile" + surfaceTitle(surfaceKind) + "Surface",
			Summary:     "Close a paired phone remote " + tag + " surface session",
			Tags:        []string{"mobile", tag},
			Request:     core.PhoneSurfaceInput{},
			Response:    PhoneSurfaceIDResponse{},
			Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusGone},
		}, func(c *gin.Context) { s.phoneSurfaceRequest(surfaceKind, c) })
	}

	// Desktop & mobile shared CLI session routes (account routes belong to accounts domain).
	registry.GET("/api/cli/sessions", openapi.Operation{
		OperationID: "listCLISessions",
		Summary:     "List authorized host and guest CLI conversations",
		Tags:        []string{"cli"},
		Query:       CLISessionsQuery{},
		Response:    CLISessionsResponse{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.mobileSessions)

	registry.GET("/api/cli/sessions/{id}", openapi.Operation{
		OperationID: "getCLISession",
		Summary:     "Get a CLI conversation transcript snapshot or 204 if unchanged",
		Tags:        []string{"cli"},
		Query:       CLISessionViewQuery{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusServiceUnavailable},
	}, s.mobileSessionView)

	registry.POST("/api/cli/sessions/{id}/open", openapi.Operation{
		OperationID: "openCLISessionTerminal",
		Summary:     "Attach or resume a CLI conversation inside a desktop terminal",
		Tags:        []string{"cli"},
		Request:     OpenTerminalRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable},
	}, s.mobileOpenTerminal)

	registry.POST("/api/cli/sessions/{id}/metadata", openapi.Operation{
		OperationID: "updateCLISessionMetadata",
		Summary:     "Update title or pinned state of a CLI conversation",
		Tags:        []string{"cli"},
		Request:     sessionMetadataInput{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileSessionMetadata)

	registry.POST("/api/cli/sessions/{id}/archive", openapi.Operation{
		OperationID: "archiveCLISession",
		Summary:     "Archive a CLI conversation",
		Tags:        []string{"cli"},
		Request:     EmptyRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileArchiveSession)

	registry.POST("/api/cli/sessions/{id}/restore", openapi.Operation{
		OperationID: "restoreCLISession",
		Summary:     "Restore an archived CLI conversation",
		Tags:        []string{"cli"},
		Request:     EmptyRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileRestoreSession)

	registry.POST("/api/cli/sessions/{id}/purge", openapi.Operation{
		OperationID: "purgeCLISession",
		Summary:     "Permanently purge an archived CLI conversation and guest transcript",
		Tags:        []string{"cli"},
		Request:     PurgeSessionRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobilePurgeSession)

	registry.POST("/api/terminals/{id}/metadata", openapi.Operation{
		OperationID: "updateTerminalSessionMetadata",
		Summary:     "Update metadata on the shared CLI conversation attached to a terminal",
		Tags:        []string{"terminals", "cli"},
		Request:     sessionMetadataInput{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict},
	}, s.terminalSessionMetadata)

	// Mobile CLI routes.
	registry.GET("/api/mobile/cli/projects", openapi.Operation{
		OperationID: "listMobileCLIProjects",
		Summary:     "List authorized projects and readiness for mobile CLI sessions",
		Tags:        []string{"mobile", "cli"},
		Response:    MobileProjectsResponse{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.mobileProjects)

	registry.GET("/api/mobile/cli/sessions", openapi.Operation{
		OperationID: "listMobileCLISessions",
		Summary:     "List mobile CLI conversations",
		Tags:        []string{"mobile", "cli"},
		Query:       CLISessionsQuery{},
		Response:    CLISessionsResponse{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.mobileSessions)

	registry.POST("/api/mobile/cli/sessions", openapi.Operation{
		OperationID: "createMobileCLISession",
		Summary:     "Create a new shared mobile CLI conversation and launch terminal",
		Tags:        []string{"mobile", "cli"},
		Request:     NewMobileSessionRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict},
	}, s.mobileNewSession)

	registry.GET("/api/mobile/cli/sessions/{id}", openapi.Operation{
		OperationID: "getMobileCLISession",
		Summary:     "Get a mobile CLI conversation view",
		Tags:        []string{"mobile", "cli"},
		Query:       CLISessionViewQuery{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusServiceUnavailable},
	}, s.mobileSessionView)

	registry.POST("/api/mobile/cli/sessions/{id}/media", openapi.Operation{
		OperationID: "readMobileCLISessionMedia",
		Summary:     "Read a bounded chunk of an image/video referenced in the CLI transcript",
		Tags:        []string{"mobile", "cli"},
		Request:     mediaChunkRequest{},
		Response:    MediaChunkResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType},
	}, s.mobileSessionMedia)

	registry.POST("/api/mobile/cli/sessions/{id}/messages", openapi.Operation{
		OperationID: "sendMobileCLIMessage",
		Summary:     "Send a prompt turn to a mobile CLI conversation",
		Tags:        []string{"mobile", "cli"},
		Request:     MobileMessageRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.mobileMessage)

	registry.POST("/api/mobile/cli/sessions/{id}/stop", openapi.Operation{
		OperationID: "stopMobileCLITurn",
		Summary:     "Stop an active mobile CLI turn",
		Tags:        []string{"mobile", "cli"},
		Request:     MobileStopRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileStop)

	registry.POST("/api/mobile/cli/sessions/{id}/approval", openapi.Operation{
		OperationID: "respondMobileCLIApproval",
		Summary:     "Approve or deny a pending tool call in a mobile CLI turn",
		Tags:        []string{"mobile", "cli"},
		Request:     MobileApprovalRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict},
	}, s.mobileApprovalResponse)

	registry.POST("/api/mobile/cli/sessions/{id}/open", openapi.Operation{
		OperationID: "openMobileCLISessionTerminal",
		Summary:     "Open or resume a mobile CLI conversation in the desktop terminal",
		Tags:        []string{"mobile", "cli"},
		Request:     OpenTerminalRequest{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable},
	}, s.mobileOpenTerminal)

	registry.POST("/api/mobile/cli/sessions/{id}/metadata", openapi.Operation{
		OperationID: "updateMobileCLISessionMetadata",
		Summary:     "Update title or pinned state of a mobile CLI conversation",
		Tags:        []string{"mobile", "cli"},
		Request:     sessionMetadataInput{},
		Response:    core.MobileSession{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileSessionMetadata)

	registry.POST("/api/mobile/cli/sessions/{id}/delete", openapi.Operation{
		OperationID: "deleteMobileCLISession",
		Summary:     "Archive a mobile CLI conversation (legacy delete endpoint)",
		Tags:        []string{"mobile", "cli"},
		Request:     EmptyRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileArchiveSession)

	registry.POST("/api/mobile/cli/sessions/{id}/archive", openapi.Operation{
		OperationID: "archiveMobileCLISession",
		Summary:     "Archive a mobile CLI conversation",
		Tags:        []string{"mobile", "cli"},
		Request:     EmptyRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileArchiveSession)

	registry.POST("/api/mobile/cli/sessions/{id}/restore", openapi.Operation{
		OperationID: "restoreMobileCLISession",
		Summary:     "Restore an archived mobile CLI conversation",
		Tags:        []string{"mobile", "cli"},
		Request:     EmptyRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobileRestoreSession)

	registry.POST("/api/mobile/cli/sessions/{id}/purge", openapi.Operation{
		OperationID: "purgeMobileCLISession",
		Summary:     "Permanently purge an archived mobile CLI conversation",
		Tags:        []string{"mobile", "cli"},
		Request:     PurgeSessionRequest{},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict},
	}, s.mobilePurgeSession)
}

func surfaceTitle(s phoneSurface) string {
	if s == phoneDesktop {
		return "Desktop"
	}
	return "Browser"
}

// OpenAPI typed DTOs.

// EmptyRequest represents an empty JSON object payload.
type EmptyRequest struct{}

// OKResponse acknowledges a mutating endpoint with ok=true.
type OKResponse struct {
	OK bool `json:"ok"`
}

// PhoneSurfaceIDResponse acknowledges closing a remote phone surface.
type PhoneSurfaceIDResponse struct {
	ID string `json:"id"`
}

// PhoneFrameQuery holds optional incremental sequence query parameters on phone surface frame reads.
type PhoneFrameQuery struct {
	After string `form:"after" json:"after,omitempty"`
}

// PhoneStatusResponse describes mobile pairing state and host keep-awake information.
type PhoneStatusResponse struct {
	Paired    bool                   `json:"paired"`
	Status    string                 `json:"status"`
	Device    *mobilelink.DeviceInfo `json:"device"`
	KeepAwake any                    `json:"keep_awake"`
}

// PairPhoneRequest supplies optional self-hosted relay configuration for phone pairing.
type PairPhoneRequest struct {
	Admin string `json:"admin"`
	Relay string `json:"relay"`
}

// PairPhoneResponse returns the QR PNG data URL, expiry timestamp, and manual pairing code.
type PairPhoneResponse struct {
	Image   string `json:"image"`
	Expires any    `json:"expires"`
	Manual  string `json:"manual"`
}

// RemovePhoneResponse confirms mobile device unpairing.
type RemovePhoneResponse struct {
	Paired bool `json:"paired"`
}

// CLISessionsQuery filters listed CLI sessions by archive state.
type CLISessionsQuery struct {
	Archived string `form:"archived" json:"archived,omitempty"`
}

// CLISessionViewQuery enables long-poll / 204 unchanged conditional session reads.
type CLISessionViewQuery struct {
	After string `form:"after" json:"after,omitempty"`
	Epoch string `form:"epoch" json:"epoch,omitempty"`
}

// CLISessionsResponse returns discovered CLI conversation summaries and any discovery notice.
type CLISessionsResponse struct {
	Sessions []core.MobileSummary `json:"sessions"`
	Notice   string               `json:"notice"`
}

// OpenTerminalRequest specifies whether opening a CLI session should perform automatic handoff.
type OpenTerminalRequest struct {
	Automatic bool `json:"automatic"`
}

// PurgeSessionRequest requires explicit confirmation before permanently deleting a guest transcript.
type PurgeSessionRequest struct {
	Confirm bool `json:"confirm"`
}

// MobileProjectsResponse lists authorized host projects and shared-session capability status.
type MobileProjectsResponse struct {
	Projects       []MobileProjectItem `json:"projects"`
	Ready          bool                `json:"ready"`
	Host           string              `json:"host"`
	SharedSessions bool                `json:"shared_sessions"`
}

// MobileProjectItem summarizes one authorized project directory for mobile session creation.
type MobileProjectItem struct {
	Path    string   `json:"path"`
	Name    string   `json:"name"`
	Folders []string `json:"folders"`
}

// NewMobileSessionRequest creates a new shared mobile CLI session ID inside an authorized workspace.
type NewMobileSessionRequest struct {
	ID        string `json:"id"`
	Workspace string `json:"workspace"`
	Shared    bool   `json:"shared"`
}

// MediaChunkResponse returns a bounded chunk of an image or video referenced in a CLI transcript.
type MediaChunkResponse struct {
	MIME    string `json:"mime"`
	Size    int64  `json:"size"`
	Version string `json:"version"`
	Data    []byte `json:"data"`
}

// MobileMessageRequest submits a single prompt turn to a mobile CLI conversation.
type MobileMessageRequest struct {
	ID   string `json:"request_id"`
	Text string `json:"text"`
}

// MobileStopRequest requests interruption of the active turn matching request_id.
type MobileStopRequest struct {
	ID string `json:"request_id"`
}

// MobileApprovalRequest resolves an interactive permission prompt on a running mobile turn.
type MobileApprovalRequest struct {
	TurnID     string `json:"request_id"`
	ApprovalID string `json:"approval_id"`
	Allow      *bool  `json:"allow"`
}

// SaveMobileRecordTerminalID persists the terminal ID assigned to a CLI conversation record.
func (s *Service) SaveMobileRecordTerminalID(id, terminalID string) error {
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		return err
	}
	record.TerminalID = terminalID
	return core.WritePrivate(mobileRecordPath(s.profile(), id), record)
}

// SaveMobileRecordSwitch persists atomic account-switch state onto a mobile conversation record.
func (s *Service) SaveMobileRecordSwitch(record *core.MobileRecord) error {
	if record == nil {
		return nil
	}
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	current, err := m.record(s.profile(), record.ID)
	if err != nil {
		return err
	}
	record.CustomTitle, record.Pinned, record.Archived, record.Deleted = current.CustomTitle, current.Pinned, current.Archived, current.Deleted
	record.SwitchPolicy = current.SwitchPolicy
	record.Revision = current.Revision
	touchMobileRecord(record)
	if err := core.WritePrivate(mobileRecordPath(s.profile(), record.ID), record); err != nil {
		return err
	}
	if m.catalog != nil {
		m.catalog[record.ID] = mobileRecordSummary(record)
	}
	return nil
}

// CreateCLIPlaceholder creates a new persisted mobile conversation record for tests or CLI bootstrap.
func (s *Service) CreateCLIPlaceholder(workspace, id string) (core.MobileSession, error) {
	return s.mobileCLI.create(s.profile(), workspace, id)
}

// SaveMobileRecord writes an updated mobile conversation record to disk under store lock.
func (s *Service) SaveMobileRecord(record *core.MobileRecord) error {
	if record == nil {
		return nil
	}
	s.mobileCLI.mu.Lock()
	defer s.mobileCLI.mu.Unlock()
	return core.WritePrivate(mobileRecordPath(s.profile(), record.ID), record)
}

// SetMobileSwitchPolicy updates per-conversation switch policy under conversation and store locks.
func (s *Service) SetMobileSwitchPolicy(id, policy string) error {
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		return err
	}
	if record.Switch != nil && record.Switch.Phase != "completed" {
		return &policyLockedError{}
	}
	record.SwitchPolicy = policy
	touchMobileRecord(record)
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
		return err
	}
	if m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(record)
	}
	return nil
}

type policyLockedError struct{}

func (*policyLockedError) Error() string { return "账号交接中，请等待完成后修改授权" }

// CheckFoldersIdle verifies no active mobile turn or live running CLI conversation uses folders.
func (s *Service) CheckFoldersIdle(ctx context.Context, projects, folders []string, ready bool) error {
	return s.checkFoldersIdle(ctx, projects, folders, ready)
}

// Interface adapters exposing Core.MobileCoordinator methods.
func (s *Service) HasActiveTurns() bool                   { return s.mobileCLI.hasActiveTurns() }
func (s *Service) HasActiveAccountTurn(id string) bool    { return s.mobileCLI.hasActiveAccountTurn(id) }
func (s *Service) AccountActiveCounts() map[string]int    { return s.mobileCLI.activeAccounts() }
func (s *Service) StopAllTurns()                          { s.mobileCLI.stopAll() }
func (s *Service) PairedPhoneRoom(c *gin.Context) context.Context { return s.pairedPhoneRoom(c.Request) }
func (s *Service) RestorePhone() error                    { return s.restorePhone() }
func (s *Service) StopPhone()                             { s.stopPhone() }
func (s *Service) PhoneStatusMessage() string             { return s.phoneStatusMessage() }
func (s *Service) MobileAuthorized(ctx context.Context) bool { return s.mobileAuthorized(ctx) }
func (s *Service) AuthorizedMobileSession(c *gin.Context) (core.MobileSession, bool) {
	return s.authorizedMobileSession(c)
}
func (s *Service) AuthorizedMobileSessionRecord(c *gin.Context) (core.MobileSession, bool, bool) {
	return s.authorizedMobileSessionRecord(c)
}
func (s *Service) ConversationLocker() sync.Locker { return &s.conversationMu }
func (s *Service) MobileRecord(id string) (*core.MobileRecord, error) {
	s.mobileCLI.mu.Lock()
	defer s.mobileCLI.mu.Unlock()
	return s.mobileCLI.record(s.profile(), id)
}
func (s *Service) RunCLIChannel(ctx context.Context, mode string, input, output any) error {
	return s.runCLIChannel(ctx, mode, input, output)
}
func (s *Service) WindowsConversationInput(record *core.MobileRecord, input map[string]any) error {
	return s.windowsConversationInput(record, input)
}
func (s *Service) WindowsCLIRequest(ctx context.Context, req map[string]any, output any) error {
	return s.windowsCLIRequest(ctx, req, output)
}
func (s *Service) MacOSLegacyWorkspace(record *core.MobileRecord) string {
	return s.macOSLegacyWorkspace(record)
}
func (s *Service) CreateWindowsCLITerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	return s.createWindowsCLITerminal(input)
}
func (s *Service) PrepareCLIConnection(terminal core.TerminalHandle, id string) {
	s.prepareCLIConnection(terminal, id)
}
func (s *Service) TerminalConversationView(ctx context.Context, id string) (core.MobileSession, error) {
	return s.terminalConversationView(ctx, id)
}
func (s *Service) TerminalConversationAction(ctx context.Context, id string, input map[string]any) (core.MobileSession, error) {
	return s.terminalConversationAction(ctx, id, input)
}
func (s *Service) PrepareTerminalConversation(workspace string, selection core.ClaudeSelection, existing string) (string, *core.MobileRecord, error) {
	return s.prepareTerminalConversation(workspace, selection, existing)
}
func (s *Service) StopTerminalConversation(ctx context.Context, view core.MobileSession, turnID string) (core.MobileSession, error) {
	return s.stopTerminalConversation(ctx, view, turnID)
}
func (s *Service) SetSessionArchived(id string, archived bool, requestContext context.Context) error {
	return s.setSessionArchived(id, archived, requestContext)
}
func (s *Service) TerminalSummaries() []map[string]any { return s.terminalSummaries() }
