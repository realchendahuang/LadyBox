package mobile

import (
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) mobileOpenTerminal(c *gin.Context) {
	var input OpenTerminalRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	s.mobileConnectMu.Lock()
	defer s.mobileConnectMu.Unlock()
	view, ok := s.authorizedMobileSession(c)
	if !ok {
		return
	}
	if !s.isTerminalConversation(view.ID) {
		if err := s.promoteMobileConversation(c.Request.Context(), view.ID); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
	}
	s.mobileCLI.mu.Lock()
	record, err := s.mobileCLI.record(s.profile(), view.ID)
	s.mobileCLI.mu.Unlock()
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取会话")
		return
	}
	var existing core.TerminalHandle
	if s.deps.Terminals != nil {
		existing = s.deps.Terminals.GetTerminal(record.TerminalID)
	}
	needsTerminal := existing == nil || !existing.OwnsConversation()
	if needsTerminal {
		launcher := ""
		if s.deps.Prefs != nil {
			launcher = s.deps.Prefs.ClaudeTerminalCommand()
		}
		if !core.SharedCLILauncher(launcher) || record.Launcher != "" && launcher != record.Launcher {
			core.AbortError(c, http.StatusUnprocessableEntity, "主机启动命令与原会话不一致，请恢复原配置后重试")
			return
		}
	}
	if (record.Resume || record.Connection != "") && needsTerminal {
		var state struct {
			Running      bool   `json:"running"`
			ChannelReady bool   `json:"channel_ready"`
			Error        string `json:"error"`
		}
		mode := "active"
		if input.Automatic {
			if s.deps.Terminals == nil {
				core.AbortError(c, http.StatusConflict, core.ErrTerminalNotReady.Error())
				return
			}
			if err := s.deps.Terminals.CanStart(); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
			mode = "handoff"
		}
		query := map[string]any{"cli_id": record.CLIID, "config": record.GuestConfig, "workspace": record.GuestWorkspace}
		if err := s.windowsConversationInput(record, query); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		if err := s.runCLIChannel(c.Request.Context(), mode, query, &state); err != nil {
			core.AbortError(c, http.StatusServiceUnavailable, err.Error())
			return
		}
		if state.Error != "" {
			core.AbortError(c, http.StatusConflict, state.Error)
			return
		}
		if state.Running {
			if input.Automatic {
				if state.ChannelReady {
					var result struct {
						OK bool `json:"ok"`
					}
					resume := map[string]any{"cli_id": record.CLIID, "connection": record.Connection, "action": "resume"}
					if err := s.windowsConversationInput(record, resume); err != nil {
						core.AbortError(c, http.StatusConflict, err.Error())
						return
					}
					if err := s.runCLIChannel(c.Request.Context(), "rpc", resume, &result); err != nil || !result.OK {
						core.AbortError(c, http.StatusServiceUnavailable, "会话恢复暂未完成，请重试")
						return
					}
				}
				view.ConnectionWaiting = true
				c.JSON(http.StatusOK, view)
				return
			}
			core.AbortError(c, http.StatusConflict, "原会话仍在电脑终端运行，请先退出其中的 Claude Code，再接续同一段历史")
			return
		}
	}
	if s.deps.Terminals == nil {
		core.AbortError(c, http.StatusConflict, core.ErrTerminalNotReady.Error())
		return
	}
	terminal, err := s.deps.Terminals.CreateTerminal(core.TerminalRequest{
		Workspace:      view.Workspace,
		Kind:           "claude",
		SharedID:       view.ID,
		RequestContext: c.Request.Context(),
	})
	if err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	view.DesktopTerminalID = terminal.ID()
	if input.Automatic {
		view, err = s.terminalConversationView(c.Request.Context(), view.ID)
		if err != nil {
			core.AbortError(c, http.StatusServiceUnavailable, err.Error())
			return
		}
	}
	c.JSON(http.StatusOK, view)
}

func (s *Service) mobileApprovalResponse(c *gin.Context) {
	view, ok := s.authorizedMobileSession(c)
	if !ok {
		return
	}
	var input MobileApprovalRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.ValidMobileID(input.TurnID) || !core.ValidMobileID(input.ApprovalID) || input.Allow == nil {
		core.AbortError(c, http.StatusBadRequest, "需要本次操作的完整确认")
		return
	}
	if s.isTerminalConversation(view.ID) {
		if len(view.Turns) == 0 || view.Turns[len(view.Turns)-1].ID != input.TurnID {
			core.AbortError(c, http.StatusConflict, "审批轮次已变化，请重新读取会话")
			return
		}
		result, err := s.terminalConversationAction(c.Request.Context(), view.ID, map[string]any{
			"action":      "approve",
			"approval_id": input.ApprovalID,
			"allow":       *input.Allow,
		})
		if err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		c.JSON(http.StatusOK, result)
		return
	}
	if !s.mobileAuthorized(c.Request.Context()) {
		core.AbortError(c, http.StatusForbidden, core.ErrMobileLocked.Error())
		return
	}
	m := &s.mobileCLI
	m.mu.Lock()
	run := m.active[view.ID]
	if run != nil && run.pending != nil && run.pending.ctx.Err() == nil {
		turn := &run.record.Turns[len(run.record.Turns)-1]
		if turn.ID == input.TurnID && turn.Status == "running" && turn.Approval != nil && turn.Approval.ID == input.ApprovalID {
			run.pending.reply <- *input.Allow
			run.pending = nil
			turn.Approval = nil
			touchMobileRecord(run.record)
			view = snapshotMobileRecord(run.record)
			m.mu.Unlock()
			c.JSON(http.StatusOK, view)
			return
		}
	}
	m.mu.Unlock()
	core.AbortError(c, http.StatusConflict, "这项请求已结束或由其他设备处理，请重新读取会话")
}

func (s *Service) mobileProjects(c *gin.Context) {
	if s.isWindowsGuest() && s.deps.Runtime != nil {
		s.deps.Runtime.RefreshWindowsComponents()
	}
	if s.deps.Projects == nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已授权的项目")
		return
	}
	groups, err := s.deps.Projects.ProjectGroups()
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已授权的项目")
		return
	}
	projects := []MobileProjectItem{}
	for _, group := range groups {
		projects = append(projects, MobileProjectItem{
			Path:    group.Workspace,
			Name:    group.Name,
			Folders: group.Folders,
		})
	}
	ready := s.isReadyAndOpen()
	launcher := ""
	if s.deps.Prefs != nil {
		launcher = s.deps.Prefs.ClaudeTerminalCommand()
	}
	shared := core.SharedCLILauncher(launcher)
	if s.isWindowsGuest() && s.deps.Runtime != nil {
		available, _, _ := s.deps.Runtime.WindowsCapabilities()
		shared = shared && available["cli"] && available["terminal"] && available["projects"]
	}
	name, _ := os.Hostname()
	c.JSON(http.StatusOK, MobileProjectsResponse{
		Projects:       projects,
		Ready:          ready,
		Host:           name,
		SharedSessions: shared,
	})
}

func (s *Service) mobileSessions(c *gin.Context) {
	if s.deps.Projects == nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已授权的项目")
		return
	}
	paths, err := s.deps.Projects.ProjectPaths()
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已授权的项目")
		return
	}
	granted := map[string]bool{}
	for _, path := range paths {
		granted[path] = true
	}
	archived := c.Query("archived") == "true"
	sessions, err := s.mobileCLI.summaries(s.profile(), granted, archived)
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取主机上的 CLI 会话记录")
		return
	}
	var notice string
	if err := s.discoverTerminalConversations(c.Request.Context(), paths); err != nil {
		notice = err.Error()
	} else {
		sessions, err = s.mobileCLI.summaries(s.profile(), granted, archived)
		if err != nil {
			core.AbortError(c, http.StatusInternalServerError, "无法读取主机上的 CLI 会话记录")
			return
		}
	}
	ready := s.isReadyAndOpen()
	if !ready || notice != "" {
		for i := range sessions {
			sessions[i].Active = false
		}
	}
	c.JSON(http.StatusOK, CLISessionsResponse{
		Sessions: sessions,
		Notice:   notice,
	})
}

func (s *Service) mobileNewSession(c *gin.Context) {
	var input NewMobileSessionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.ValidMobileID(input.ID) || input.Workspace == "" {
		core.AbortError(c, http.StatusBadRequest, "需要项目和有效的创建编号")
		return
	}
	if s.deps.Projects == nil {
		core.AbortError(c, http.StatusForbidden, "项目未授权或已不可用")
		return
	}
	workspace, err := s.deps.Projects.ProjectWorkspace(input.Workspace)
	if err != nil {
		core.AbortError(c, http.StatusForbidden, "项目未授权或已不可用")
		return
	}
	launcher := ""
	if s.deps.Prefs != nil {
		launcher = s.deps.Prefs.ClaudeTerminalCommand()
	}
	if !core.SharedCLILauncher(launcher) {
		core.AbortError(c, http.StatusConflict, "当前启动命令无法连接手机，请在主机使用 claude 或 ccs 配置名")
		return
	}
	if !s.mobileAuthorized(c.Request.Context()) {
		core.AbortError(c, http.StatusForbidden, core.ErrMobileLocked.Error())
		return
	}
	view, err := s.mobileCLI.create(s.profile(), workspace, input.ID)
	if err != nil {
		core.AbortError(c, http.StatusConflict, "无法创建会话，请检查编号、磁盘和目录权限")
		return
	}
	// Older phones do not send shared. The host chooses the common session
	// implementation, so updating only the computer still fixes new sessions.
	if len(view.Turns) == 0 {
		if s.deps.Terminals == nil {
			core.AbortError(c, http.StatusConflict, core.ErrTerminalNotReady.Error())
			return
		}
		if _, err := s.deps.Terminals.CreateTerminal(core.TerminalRequest{
			Workspace:      workspace,
			Kind:           "claude",
			SharedID:       view.ID,
			RequestContext: c.Request.Context(),
		}); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		s.mobileCLI.mu.Lock()
		record, err := s.mobileCLI.record(s.profile(), view.ID)
		if err == nil {
			view = snapshotMobileRecord(record)
		}
		s.mobileCLI.mu.Unlock()
	}
	c.JSON(http.StatusOK, view)
}

func (s *Service) authorizedMobileSession(c *gin.Context) (core.MobileSession, bool) {
	view, terminal, ok := s.authorizedMobileSessionRecord(c)
	if !ok {
		return view, false
	}
	if view.Archived {
		core.AbortError(c, http.StatusGone, "此会话已归档，请先在设置中的已归档会话撤销归档")
		return view, false
	}
	if terminal {
		var err error
		view, err = s.terminalConversationView(c.Request.Context(), view.ID)
		if err != nil {
			core.AbortError(c, http.StatusServiceUnavailable, err.Error())
			return view, false
		}
	}
	return view, true
}

// authorizedMobileSessionRecord loads metadata from the host record without requiring
// an active guest terminal connection.
func (s *Service) authorizedMobileSessionRecord(c *gin.Context) (core.MobileSession, bool, bool) {
	id := c.Param("id")
	m := &s.mobileCLI
	m.mu.Lock()
	record, err := m.record(s.profile(), id)
	var view core.MobileSession
	var terminal bool
	if err == nil {
		if record.Deleted {
			err = os.ErrNotExist
		}
		view = snapshotMobileRecord(record)
		terminal = record.Terminal
	}
	m.mu.Unlock()
	if errors.Is(err, os.ErrNotExist) {
		c.AbortWithStatus(http.StatusNotFound)
		return view, false, false
	}
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法读取主机上的 CLI 会话记录")
		return view, false, false
	}
	if s.deps.Projects == nil {
		core.AbortError(c, http.StatusForbidden, "项目未授权或已不可用")
		return view, false, false
	}
	if _, err := s.deps.Projects.ProjectWorkspace(view.Workspace); err != nil {
		core.AbortError(c, http.StatusForbidden, "项目未授权或已不可用")
		return view, false, false
	}
	return view, terminal, true
}

func (s *Service) mobileSessionView(c *gin.Context) {
	view, ok := s.authorizedMobileSession(c)
	if !ok {
		return
	}
	if value := c.Query("after"); value != "" {
		revision, err := strconv.ParseUint(value, 10, 64)
		if err != nil {
			core.AbortError(c, http.StatusBadRequest, "会话版本无效")
			return
		}
		epoch := c.Query("epoch")
		if epoch != "" && !core.ValidMobileID(epoch) {
			core.AbortError(c, http.StatusBadRequest, "服务标识无效")
			return
		}
		if revision == view.Revision && (epoch == "" || epoch == view.Generation) {
			c.Status(http.StatusNoContent)
			return
		}
	}
	c.JSON(http.StatusOK, view)
}

func (s *Service) mobileMessage(c *gin.Context) {
	view, ok := s.authorizedMobileSession(c)
	if !ok {
		return
	}
	var input MobileMessageRequest
	if !core.ReadJSON(c, &input, 72<<10) {
		return
	}
	if !core.ValidMobileID(input.ID) || strings.TrimSpace(input.Text) == "" || len(input.Text) > mobilePromptLimit || !utf8.ValidString(input.Text) {
		core.AbortError(c, http.StatusBadRequest, "需要有效的发送编号和 32 KiB 以内的消息")
		return
	}
	if s.isTerminalConversation(view.ID) {
		result, err := s.terminalConversationAction(c.Request.Context(), view.ID, map[string]any{
			"action":     "send",
			"request_id": input.ID,
			"text":       input.Text,
		})
		if err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		c.JSON(http.StatusOK, result)
		return
	}
	result, err := s.submitMobileTurn(c.Request.Context(), view.ID, input.ID, input.Text)
	if err != nil {
		if errors.Is(err, core.ErrTerminalBusy) {
			core.AbortError(c, http.StatusServiceUnavailable, "主机正在处理其他请求，请保留发送编号重试")
			return
		}
		if errors.Is(err, core.ErrMobileLocked) {
			core.AbortError(c, http.StatusForbidden, err.Error())
			return
		}
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	c.JSON(http.StatusOK, result)
}

func (s *Service) mobileStop(c *gin.Context) {
	view, ok := s.authorizedMobileSession(c)
	if !ok {
		return
	}
	var input MobileStopRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.ValidMobileID(input.ID) {
		core.AbortError(c, http.StatusBadRequest, "执行编号无效")
		return
	}
	if s.isTerminalConversation(view.ID) {
		result, err := s.stopTerminalConversation(c.Request.Context(), view, input.ID)
		if err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		c.JSON(http.StatusOK, result)
		return
	}
	if !s.mobileAuthorized(c.Request.Context()) {
		core.AbortError(c, http.StatusForbidden, core.ErrMobileLocked.Error())
		return
	}
	result, err := s.stopMobileTurn(view.ID, input.ID)
	if err != nil {
		core.AbortError(c, http.StatusNotFound, "未找到这次执行")
		return
	}
	c.JSON(http.StatusOK, result)
}
