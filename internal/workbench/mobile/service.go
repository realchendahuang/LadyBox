package mobile

import (
	"context"
	"log/slog"
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.MobileCoordinator = (*Service)(nil)

// Deps provides all cross-domain dependencies required by the CLI session service.
type Deps struct {
	Runtime      core.RuntimeContext
	Prefs        core.PreferencesProvider
	Guest        core.GuestExecutor
	Jobs         core.JobLauncher
	DisplayViews core.DisplayViewController
	Safety       core.SafetyController
	Browser      core.BrowserController
	Projects     core.ProjectResolver
	Terminals    core.TerminalInspector
	Accounts     core.AccountManager
	Providers    core.ProviderController
	Auth         core.AuthProvider
	Events       core.EventPublisher
	Assets       core.EmbeddedAssets
	Logger       *slog.Logger
}

// Service owns shared terminal conversation views, CLI session discovery, and session metadata management.
type Service struct {
	deps            Deps
	logger          *slog.Logger
	ctx             context.Context
	cancel          context.CancelFunc
	mobileCLI       mobileCLIStore
	conversationMu  sync.Mutex
	mobileConnectMu sync.Mutex
	bg              errgroup.Group

	cliBundleOnce    sync.Once
	cliChannelSum    [32]byte
	cliChannelPacked string
	cliChannelGzip   []byte
}

// New constructs a CLI session domain Service.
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

// Close cancels active conversation background workers and waits for them to exit.
func (s *Service) Close() error {
	if s == nil {
		return nil
	}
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

// RegisterRoutes mounts CLI session and metadata routes.
func (s *Service) RegisterRoutes(registry *openapi.Registry) {
	if registry == nil {
		return
	}

	// Desktop shared CLI session routes.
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
}

// OpenAPI typed DTOs.

// EmptyRequest represents an empty JSON object payload.
type EmptyRequest struct{}

// OKResponse acknowledges a mutating endpoint with ok=true.
type OKResponse struct {
	OK bool `json:"ok"`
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

type policyLockedError struct{}

func (*policyLockedError) Error() string { return "账号交接中，请等待完成后修改授权" }

// CheckFoldersIdle verifies no active mobile turn or live running CLI conversation uses folders.
func (s *Service) CheckFoldersIdle(ctx context.Context, projects, folders []string, ready bool) error {
	return s.checkFoldersIdle(ctx, projects, folders, ready)
}

// Interface adapters exposing Core.MobileCoordinator methods.
func (s *Service) HasActiveTurns() bool                      { return s.mobileCLI.hasActiveTurns() }
func (s *Service) HasActiveAccountTurn(id string) bool       { return s.mobileCLI.hasActiveAccountTurn(id) }
func (s *Service) AccountActiveCounts() map[string]int       { return s.mobileCLI.activeAccounts() }
func (s *Service) StopAllTurns()                             { s.mobileCLI.stopAll() }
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
