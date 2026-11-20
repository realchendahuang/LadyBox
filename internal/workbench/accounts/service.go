package accounts

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"

	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// Deps supplies all cross-domain dependencies needed by the Claude accounts manager.
type Deps struct {
	Runtime   core.RuntimeContext
	Prefs     core.PreferencesProvider
	Guest     core.GuestExecutor
	Jobs      core.JobLauncher
	Safety    core.SafetyController
	Terminals core.TerminalInspector
	Mobile    core.MobileCoordinator
	Events    core.EventPublisher
	Assets    core.EmbeddedAssets
	Logger    *slog.Logger
}

// Service manages Claude subscription accounts, quotas, discovery, and session handoffs.
type Service struct {
	deps   Deps
	logger *slog.Logger
	state  claudeAccountManager
	ctx    context.Context
	cancel context.CancelFunc
	bg     errgroup.Group
}

var _ core.AccountManager = (*Service)(nil)

// New constructs an accounts Service wired with redacted domain logging.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "accounts")
	}
	base := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		base = deps.Runtime.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(base)
	return &Service{
		deps:   deps,
		logger: logger,
		ctx:    ctx,
		cancel: cancel,
	}
}

// Close cancels background account probes/monitors and waits for all goroutines to exit.
func (s *Service) Close() error {
	if s.cancel != nil {
		s.cancel()
	}
	_ = s.bg.Wait()
	return nil
}

// WaitBackground blocks until currently running background usage/poll tasks finish.
func (s *Service) WaitBackground() {
	_ = s.bg.Wait()
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext() != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return s.ctx
}

func (s *Service) profileDir() string {
	if s.deps.Runtime == nil {
		return ""
	}
	return s.deps.Runtime.Profile()
}

func (s *Service) spawnBackground(parent context.Context, fn func(context.Context)) bool {
	var finish func()
	ctx := parent
	if s.deps.Runtime != nil {
		var err error
		ctx, finish, err = s.deps.Runtime.BeginActivity(parent)
		if err != nil {
			return false
		}
	}
	if s.ctx != nil && s.ctx.Err() != nil {
		if finish != nil {
			finish()
		}
		return false
	}
	s.bg.Go(func() error {
		if finish != nil {
			defer finish()
		}
		fn(ctx)
		return nil
	})
	return true
}

func (s *Service) publishPanel(view ClaudePanel) {
	if s.deps.Events == nil {
		return
	}
	accountsRaw, _ := json.Marshal(view.Accounts)
	schedulingRaw, _ := json.Marshal(view.Scheduling)
	dataRaw, _ := json.Marshal(view)
	s.deps.Events.Publish(string(controlws.EventClaudeAccounts), controlws.ClaudeAccountsPayload{
		Accounts:          accountsRaw,
		Scheduling:        schedulingRaw,
		PendingLogin:      view.PendingLogin,
		UsagePanelRunning: view.UsagePanelRunning,
		Data:              dataRaw,
	})
}

func (s *Service) publishSnapshot() {
	if s.deps.Events == nil {
		return
	}
	m := &s.state
	m.mu.Lock()
	list, err := s.loadClaudeAccounts()
	if err != nil {
		m.mu.Unlock()
		return
	}
	view := s.buildPanelFromState(list, core.ClaudeGuestSnapshot{}, 0, "offline", "", m.loginNotice, m.panelRunning)
	m.mu.Unlock()
	s.publishPanel(view)
}

type accountsPanelQuery struct {
	Panel string `query:"panel" description:"Set to visible to keep the usage probe panel lease alive"`
}

// RegisterRoutes registers Claude account management and session-account switch routes.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	reg.GET("/api/claude-accounts", openapi.Operation{
		OperationID: "listClaudeAccounts",
		Summary:     "List registered Claude accounts, scheduling settings, and usage state",
		Tags:        []string{"accounts"},
		Query:       accountsPanelQuery{},
		Response:    ClaudePanel{},
	}, s.listClaudeAccounts)

	reg.POST("/api/claude-accounts", openapi.Operation{
		OperationID: "mutateClaudeAccounts",
		Summary:     "Join default account, update metadata/scheduling, or refresh usage",
		Tags:        []string{"accounts"},
		Request:     ClaudeAccountInput{},
		Response:    ClaudePanel{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.mutateClaudeAccounts)

	reg.POST("/api/cli/sessions/{id}/account", openapi.Operation{
		OperationID: "manageSessionAccount",
		Summary:     "Inspect or switch Claude account ownership for a desktop/terminal CLI session",
		Tags:        []string{"accounts", "mobile"},
		Request:     core.ClaudeSwitchInput{},
		Response:    SessionAccountResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.mobileSessionAccount)

	reg.POST("/api/mobile/cli/sessions/{id}/account", openapi.Operation{
		OperationID: "manageMobileSessionAccount",
		Summary:     "Inspect or switch Claude account ownership for a paired phone CLI session",
		Tags:        []string{"accounts", "mobile"},
		Request:     core.ClaudeSwitchInput{},
		Response:    SessionAccountResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.mobileSessionAccount)
}
