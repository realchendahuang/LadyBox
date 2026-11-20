package mobile

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type sessionMetadataInput struct {
	Title  *string `json:"title"`
	Pinned *bool   `json:"pinned"`
}

func (s *Service) updateSessionMetadata(id string, input sessionMetadataInput, requestContext context.Context) (core.MobileSession, error) {
	unlock, ok := s.tryLockOp()
	if !ok {
		return core.MobileSession{}, core.ErrTerminalBusy
	}
	defer unlock()
	if input.Title == nil && input.Pinned == nil {
		return core.MobileSession{}, errors.New("请选择要修改的会话信息")
	}
	if input.Title != nil {
		title := strings.TrimSpace(*input.Title)
		if title == "" || !utf8.ValidString(title) || utf8.RuneCountInString(title) > 100 {
			return core.MobileSession{}, errors.New("会话名称需要 1 至 100 个字符")
		}
		input.Title = &title
	}
	s.conversationMu.Lock()
	defer s.conversationMu.Unlock()
	if requestContext != nil && !s.mobileAuthorized(requestContext) {
		return core.MobileSession{}, core.ErrMobileLocked
	}
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(s.profile(), id)
	if err != nil {
		return core.MobileSession{}, err
	}
	if record.Deleted {
		return core.MobileSession{}, os.ErrNotExist
	}
	previous := *record
	if input.Title != nil {
		record.CustomTitle = *input.Title
	}
	if input.Pinned != nil {
		record.Pinned = *input.Pinned
	}
	record.MetadataSet = true
	touchMobileRecord(record)
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
		*record = previous
		return core.MobileSession{}, err
	}
	if m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(record)
	}
	return snapshotMobileRecord(record), nil
}

// Archive state belongs to the shared catalog and survives terminal exits.
func (s *Service) setSessionArchived(id string, archived bool, requestContext context.Context) error {
	if requestContext != nil && requestContext.Err() != nil {
		return requestContext.Err()
	}
	// Serialize with terminal creation and teardown, but let an explicit archive
	// wait for background network probes instead of rejecting the user's click.
	defer s.lockOp()()
	if requestContext != nil && requestContext.Err() != nil {
		return requestContext.Err()
	}
	s.conversationMu.Lock()
	defer s.conversationMu.Unlock()
	m := &s.mobileCLI
	if requestContext != nil && !s.mobileAuthorized(requestContext) {
		return core.ErrMobileLocked
	}
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	if err != nil || record.Deleted {
		m.mu.Unlock()
		if err != nil {
			return err
		}
		return os.ErrNotExist
	}
	previous := *record
	if record.Deleting && !archived {
		m.mu.Unlock()
		return errors.New("永久删除尚未完成，请先重试删除")
	}
	record.Archived = archived
	touchMobileRecord(record)
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
		*record = previous
		m.mu.Unlock()
		return err
	}
	if m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(record)
	}
	var done chan struct{}
	if run := m.active[id]; archived && run != nil && run.cancel != nil {
		run.cancel()
		done = run.done
	}
	terminalID := record.TerminalID
	m.mu.Unlock()
	if s.deps.Terminals != nil && archived {
		if terminal := s.deps.Terminals.GetTerminal(terminalID); terminal != nil {
			if terminal.Summary()["cli_session_id"] == id {
				s.deps.Terminals.Remove(terminalID)
			}
		}
	}
	if done != nil {
		<-done
	}
	return nil
}

func (s *Service) mobileSessionMetadata(c *gin.Context) {
	view, _, ok := s.authorizedMobileSessionRecord(c)
	if !ok {
		return
	}
	var input sessionMetadataInput
	if !core.ReadJSON(c, &input) {
		return
	}
	updated, err := s.updateSessionMetadata(view.ID, input, c.Request.Context())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, updated)
}

func (s *Service) mobileArchiveSession(c *gin.Context) {
	s.changeSessionArchive(c, true)
}

func (s *Service) mobileRestoreSession(c *gin.Context) {
	s.changeSessionArchive(c, false)
}

func (s *Service) changeSessionArchive(c *gin.Context, archived bool) {
	view, _, ok := s.authorizedMobileSessionRecord(c)
	if !ok {
		return
	}
	var input EmptyRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if err := s.setSessionArchived(view.ID, archived, c.Request.Context()); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) mobilePurgeSession(c *gin.Context) {
	// A separate endpoint keeps old clients' "delete" requests reversible.
	var input PurgeSessionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !input.Confirm {
		core.AbortError(c, http.StatusBadRequest, "需要确认永久删除该会话及 Claude Code 原始历史")
		return
	}
	if err := s.purgeSession(c.Request.Context(), c.Param("id")); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) purgeSession(ctx context.Context, id string) error {
	unlock, ok := s.tryLockOp()
	if !ok {
		return core.ErrTerminalBusy
	}
	defer unlock()
	s.conversationMu.Lock()
	defer s.conversationMu.Unlock()
	if !s.mobileAuthorized(ctx) {
		return core.ErrMobileLocked
	}
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if s.deps.Projects == nil {
		return core.ErrTerminalNotReady
	}
	if _, err := s.deps.Projects.ProjectWorkspace(record.Workspace); err != nil {
		return err
	}
	if record.Purged {
		return nil
	}
	if s.isWindowsGuest() && !record.Terminal && (record.Resume || len(record.Turns) > 0) {
		return errWindowsLegacyMobile
	}
	if !record.Archived {
		return errors.New("请先归档会话，再从已归档会话中永久删除")
	}
	// Once deletion is admitted, a retry must finish it before restoration can
	// reopen a transcript that may already be partly removed from the guest.
	record.Deleting = true
	touchMobileRecord(record)
	m.mu.Lock()
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), record); err != nil {
		m.mu.Unlock()
		return err
	}
	if m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(record)
	}
	m.mu.Unlock()
	var result struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	executions := append([]core.ClaudeExecution{}, record.Executions...)
	executions = append(executions, core.ClaudeExecution{CLIID: record.CLIID, Account: record.Account, Config: record.GuestConfig})
	for _, execution := range executions {
		targetWS := s.cliWorkspace(record.Workspace)
		if record.GuestWorkspace != "" {
			targetWS = record.GuestWorkspace
		}
		input := map[string]any{
			"cli_id":         execution.CLIID,
			"config":         execution.Config,
			"account":        execution.Account.GuestID,
			"workspace":      targetWS,
			"expect_history": execution.CLIID != record.CLIID || record.Resume,
		}
		if err := s.windowsConversationInput(record, input); err != nil {
			return err
		}
		if err := s.runCLIChannel(ctx, "purge", input, &result); err != nil {
			return err
		}
		if !result.OK {
			return errors.New(result.Error)
		}
	}
	// Keep only the identity needed to make retries and discovery idempotent.
	// If this write fails, the archived record can safely retry guest cleanup.
	tombstone := &core.MobileRecord{
		MobileSession: core.MobileSession{
			MobileSummary: core.MobileSummary{
				ID:         record.ID,
				Workspace:  record.Workspace,
				Deleted:    true,
				Purged:     true,
				Revision:   record.Revision,
				Generation: record.Generation,
			},
			Turns: []core.MobileTurn{},
		},
		CLIID: record.CLIID,
	}
	for _, execution := range record.Executions {
		tombstone.Executions = append(tombstone.Executions, core.ClaudeExecution{CLIID: execution.CLIID})
	}
	touchMobileRecord(tombstone)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := core.WritePrivate(mobileRecordPath(s.profile(), id), tombstone); err != nil {
		return err
	}
	delete(m.active, id)
	if m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(tombstone)
	}
	return nil
}

func (s *Service) terminalSessionMetadata(c *gin.Context) {
	if s.deps.Terminals == nil {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	terminal := s.deps.Terminals.GetTerminal(c.Param("id"))
	if terminal == nil {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	id, _ := terminal.Summary()["cli_session_id"].(string)
	if id == "" {
		core.AbortError(c, http.StatusConflict, "此终端没有共享 Claude Code 会话")
		return
	}
	var input sessionMetadataInput
	if !core.ReadJSON(c, &input) {
		return
	}
	view, err := s.updateSessionMetadata(id, input, nil)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, view)
}

func (s *Service) terminalSummaries() []map[string]any {
	if s.deps.Terminals == nil {
		return nil
	}
	list := s.deps.Terminals.TerminalSnapshots()
	m := &s.mobileCLI
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, item := range list {
		id, _ := item["cli_session_id"].(string)
		if id == "" {
			continue
		}
		record, err := m.record(s.profile(), id)
		if err != nil {
			continue
		}
		item["custom_title"], item["pinned"], item["metadata_set"] = record.CustomTitle, record.Pinned, record.MetadataSet
		item["title"] = snapshotMobileRecord(record).Title
		if s.macOSLegacyWorkspace(record) != "" {
			item["workspace_notice"] = macOSLegacyWorkspaceNotice
		}
	}
	return list
}
