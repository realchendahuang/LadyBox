package ide

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// RegisterRoutes mounts the /api/ide/* control-plane endpoints onto the OpenAPI 3.1 registry & Gin engine.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	g := r.Group("/api/ide")
	g.GET("/status", openapi.Operation{
		OperationID: "getIdeStatus",
		Summary:     "Check code-server availability, active project, layout mode, and account state",
		Tags:        []string{"ide"},
		Response:    IDEStatusResponse{},
	}, s.handleStatus)

	g.GET("/projects/sessions", openapi.Operation{
		OperationID: "listIdeProjectSessions",
		Summary:     "List authorized projects and indexed guest Claude Code conversations",
		Tags:        []string{"ide"},
		Response:    IDEProjectsSessionsResponse{},
		Errors:      []int{http.StatusServiceUnavailable, http.StatusInternalServerError},
	}, s.handleProjectsSessions)

	g.POST("/ticket", openapi.Operation{
		OperationID: "issueIdeTicket",
		Summary:     "Issue a short-lived single-use URL ticket for embedding an authorized project IDE frame",
		Tags:        []string{"ide"},
		Request:     IDETicketRequest{},
		Response:    IDETicketResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.handleTicket)

	g.POST("/command", openapi.Operation{
		OperationID: "runIdeCommand",
		Summary:     "Send a command to the in-guest ladybox-companion VS Code extension",
		Tags:        []string{"ide"},
		Request:     IDECommandRequest{},
		Response:    IDECommandResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusBadGateway, http.StatusServiceUnavailable},
	}, s.handleCommand)

	g.POST("/mode", openapi.Operation{
		OperationID: "setIdeMode",
		Summary:     "Toggle pure Claude panel mode vs full VS Code IDE chrome",
		Tags:        []string{"ide"},
		Request:     IDEModeRequest{},
		Response:    IDEModeResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusInternalServerError},
	}, s.handleMode)

	g.POST("/account", openapi.Operation{
		OperationID: "switchIdeAccount",
		Summary:     "Switch the Claude account config used by guest ws-ide and restart code-server",
		Tags:        []string{"ide"},
		Request:     IDEAccountRequest{},
		Response:    IDEAccountResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable},
	}, s.handleAccount)

	g.POST("/sessions/manage", openapi.Operation{
		OperationID: "manageIdeSession",
		Summary:     "Pin, unpin, rename, or delete a Claude Code session in an authorized project",
		Tags:        []string{"ide"},
		Request:     IDESessionManageRequest{},
		Response:    IDESessionManageResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.handleSessionManage)

	g.POST("/attachments", openapi.Operation{
		OperationID: "uploadIdeAttachment",
		Summary:     "Save a host image or file attachment under the authorized project's temporary directory",
		Tags:        []string{"ide"},
		Request:     IDEAttachmentRequest{},
		Response:    IDEAttachmentResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusRequestEntityTooLarge, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.handleAttachment)

	g.GET("/diff", openapi.Operation{
		OperationID: "getIdeDiff",
		Summary:     "Inspect lightweight Git status, line stats, and bounded per-file diffs for an authorized project",
		Tags:        []string{"ide"},
		Query:       IDEDiffQuery{},
		Response:    IDEDiffResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.handleDiff)

	g.POST("/diff/revert", openapi.Operation{
		OperationID: "revertIdeDiffFile",
		Summary:     "Revert a single modified or untracked file inside an authorized Git workspace",
		Tags:        []string{"ide"},
		Request:     IDEDiffRevertRequest{},
		Response:    IDEDiffRevertResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.handleDiffRevert)

	g.POST("/handoff", openapi.Operation{
		OperationID: "buildIdeHandoff",
		Summary:     "Compose a redacted cross-account or cross-provider Markdown context handoff prompt",
		Tags:        []string{"ide"},
		Request:     IDEHandoffRequest{},
		Response:    IDEHandoffResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.handleHandoff)
}

func writeDomainError(c *gin.Context, err error) {
	var httpErr core.HTTPStatusError
	if errors.As(err, &httpErr) {
		var coded interface{ HTTPCode() string }
		if errors.As(err, &coded) && coded.HTTPCode() != "" {
			core.AbortErrorCode(c, httpErr.HTTPStatus(), coded.HTTPCode(), err.Error())
			return
		}
		core.AbortError(c, httpErr.HTTPStatus(), err.Error())
		return
	}
	core.AbortError(c, http.StatusInternalServerError, err.Error())
}

func (s *Service) handleStatus(c *gin.Context) {
	c.JSON(http.StatusOK, s.Status(c.Request.Context()))
}

func (s *Service) handleProjectsSessions(c *gin.Context) {
	resp, err := s.scanGuestSessions(c.Request.Context())
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleTicket(c *gin.Context) {
	var req IDETicketRequest
	if c.Request.ContentLength != 0 {
		if !core.ReadJSON(c, &req) {
			return
		}
	}
	if req.Mode != "" && req.Mode != ModePure && req.Mode != ModeIDE {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_ide_mode", "无效的界面模式")
		return
	}

	ws, guestFolder, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	if s.deps.Projects != nil {
		var shareErr error
		if s.deps.Runtime != nil {
			if !s.deps.Runtime.LockProjectOperation(c.Request.Context()) {
				core.AbortErrorCode(c, http.StatusConflict, "job_busy", core.ErrJobBusy.Error())
				return
			}
			shareErr = func() error {
				defer s.deps.Runtime.OpUnlock()
				return s.deps.Projects.EnsureProjectShare(ws)
			}()
		} else {
			shareErr = s.deps.Projects.EnsureProjectShare(ws)
		}
		if shareErr != nil {
			var httpErr core.HTTPStatusError
			if errors.As(shareErr, &httpErr) {
				writeDomainError(c, shareErr)
			} else {
				writeDomainError(c, httpError{status: http.StatusBadGateway, message: shareErr.Error()})
			}
			return
		}
	}
	if err := s.ensureGuestIDERunning(c.Request.Context()); err != nil {
		writeDomainError(c, err)
		return
	}
	s.ensureGuestProjectTrusted(c.Request.Context(), guestFolder)
	s.ensureGuestClaudeHooks(c.Request.Context())
	s.syncGuestThemeFromAppearance(c.Request.Context(), req.ThemeVariant)

	ideOrigin, idePort, _ := s.originAndPort()
	if ideOrigin == "" || idePort <= 0 {
		core.AbortError(c, http.StatusServiceUnavailable, "IDE 端口尚未就绪")
		return
	}

	effectiveMode := s.mode()
	if req.Mode != "" {
		effectiveMode = req.Mode
		if err := s.setMode(effectiveMode, ws); err != nil {
			core.AbortError(c, http.StatusInternalServerError, err.Error())
			return
		}
	} else {
		s.setActiveProject(ws)
	}

	tok, exp := s.issueTicket(ws, guestFolder, req.SessionID, effectiveMode, "", "")
	u := ideOrigin + "/?ticket=" + url.QueryEscape(tok)
	if guestFolder != "" {
		u += "&folder=" + url.QueryEscape(guestFolder)
	}

	s.publishStatus(c.Request.Context())
	s.triggerSessionPoll()
	c.JSON(http.StatusOK, IDETicketResponse{
		URL:         u,
		Origin:      ideOrigin,
		Port:        idePort,
		Project:     ws,
		GuestFolder: guestFolder,
		Mode:        effectiveMode,
		ExpiresAt:   exp.UTC().Format("2006-01-02T15:04:05Z07:00"),
	})
}

func (s *Service) handleCommand(c *gin.Context) {
	var req IDECommandRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	res, err := s.sendCompanionRPC(c.Request.Context(), req.Project, req.Method, req.Params)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	if req.Method == "newSession" || req.Method == "openSession" {
		s.triggerSessionPoll()
	}
	c.JSON(http.StatusOK, IDECommandResponse{
		OK:     true,
		Result: res,
	})
}

func (s *Service) handleMode(c *gin.Context) {
	var req IDEModeRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	if req.Mode != ModePure && req.Mode != ModeIDE {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_ide_mode", "无效的界面模式")
		return
	}
	var activeProj string
	if req.Project != "" {
		ws, _, err := s.resolveAuthorizedProject(req.Project)
		if err != nil {
			writeDomainError(c, err)
			return
		}
		activeProj = ws
	}
	if err := s.setMode(req.Mode, activeProj); err != nil {
		core.AbortError(c, http.StatusInternalServerError, err.Error())
		return
	}
	// Best-effort live layout adjustment in companion extension (CSS hides/shows chrome immediately).
	if s.deps.Guest != nil && (s.deps.Runtime == nil || s.deps.Runtime.IsReady()) {
		_, _ = s.sendCompanionRPC(c.Request.Context(), req.Project, "setLayoutMode", map[string]any{
			"mode": req.Mode,
		})
	}
	s.publishStatus(c.Request.Context())
	c.JSON(http.StatusOK, IDEModeResponse{Mode: req.Mode, OK: true})
}

func (s *Service) handleAccount(c *gin.Context) {
	var req IDEAccountRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	accountID := strings.TrimSpace(req.AccountID)
	if accountID == "" {
		accountID = "default"
	}
	if err := s.switchGuestAccount(c.Request.Context(), accountID); err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, IDEAccountResponse{
		AccountID: accountID,
		Restarted: true,
		OK:        true,
	})
}

func (s *Service) handleSessionManage(c *gin.Context) {
	var req IDESessionManageRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.manageSession(c.Request.Context(), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleAttachment(c *gin.Context) {
	var req IDEAttachmentRequest
	if !core.ReadJSON(c, &req, maxAttachmentBodyBytes) {
		return
	}
	resp, err := s.saveProjectAttachment(req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleDiff(c *gin.Context) {
	resp, err := s.getProjectGitDiff(c.Request.Context(), c.Query("project"))
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleDiffRevert(c *gin.Context) {
	var req IDEDiffRevertRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.revertProjectGitFile(c.Request.Context(), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleHandoff(c *gin.Context) {
	var req IDEHandoffRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.buildProjectHandoff(c.Request.Context(), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

// HandleGatewayRoute intercepts IDE status and ticket requests on desktop-entry gateway listeners,
// rebinding workload ide_origin/ide_port to the gateway's own loopback IDE listener while holding
// upstream session cookies exclusively in Go memory.
func (s *Service) HandleGatewayRoute(c *gin.Context, upstreamOrigin string, upstreamClient *http.Client) bool {
	if upstreamClient == nil || upstreamOrigin == "" {
		return false
	}
	path := c.Request.URL.Path
	switch {
	case path == "/api/ide/status" && c.Request.Method == http.MethodGet:
		return s.relayGatewayStatus(c, upstreamOrigin, upstreamClient)
	case path == "/api/ide/ticket" && c.Request.Method == http.MethodPost:
		return s.relayGatewayTicket(c, upstreamOrigin, upstreamClient)
	default:
		return false
	}
}

func (s *Service) relayGatewayStatus(c *gin.Context, upstreamOrigin string, upstreamClient *http.Client) bool {
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, strings.TrimRight(upstreamOrigin, "/")+"/api/ide/status", nil)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "无法查询工作台 IDE 状态")
		return true
	}
	resp, err := upstreamClient.Do(req)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "工作台 IDE 状态查询失败")
		return true
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if readErr != nil || resp.StatusCode != http.StatusOK {
		c.Data(resp.StatusCode, "application/json; charset=utf-8", body)
		return true
	}
	var st IDEStatusResponse
	if json.Unmarshal(body, &st) != nil {
		core.AbortError(c, http.StatusBadGateway, "工作台 IDE 状态格式无效")
		return true
	}
	ideOrigin, idePort, _ := s.originAndPort()
	if ideOrigin != "" && idePort > 0 {
		st.Origin = ideOrigin
		st.Port = idePort
	}
	c.JSON(http.StatusOK, st)
	return true
}

func (s *Service) relayGatewayTicket(c *gin.Context, upstreamOrigin string, upstreamClient *http.Client) bool {
	rawBody, err := io.ReadAll(io.LimitReader(c.Request.Body, 64<<10))
	if err != nil {
		core.AbortError(c, http.StatusBadRequest, "读取请求失败")
		return true
	}
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, strings.TrimRight(upstreamOrigin, "/")+"/api/ide/ticket", bytes.NewReader(rawBody))
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "无法生成工作台 IDE 凭证")
		return true
	}
	if ct := c.GetHeader("Content-Type"); ct != "" {
		req.Header.Set("Content-Type", ct)
	} else {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := upstreamClient.Do(req)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "工作台 IDE 凭证请求失败")
		return true
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if readErr != nil || resp.StatusCode != http.StatusOK {
		c.Data(resp.StatusCode, "application/json; charset=utf-8", body)
		return true
	}

	var upstreamTicket IDETicketResponse
	if json.Unmarshal(body, &upstreamTicket) != nil || upstreamTicket.URL == "" || upstreamTicket.Origin == "" {
		core.AbortError(c, http.StatusBadGateway, "工作台返回的 IDE 凭证格式无效")
		return true
	}

	ideOrigin, idePort, _ := s.originAndPort()
	if ideOrigin == "" || idePort <= 0 {
		core.AbortError(c, http.StatusServiceUnavailable, "桌面端 IDE 代理端口尚未就绪")
		return true
	}

	gwToken, exp := s.issueTicket(
		upstreamTicket.Project,
		upstreamTicket.GuestFolder,
		"",
		upstreamTicket.Mode,
		upstreamTicket.Origin,
		upstreamTicket.URL,
	)
	gwURL := ideOrigin + "/?ticket=" + url.QueryEscape(gwToken)
	if upstreamTicket.GuestFolder != "" {
		gwURL += "&folder=" + url.QueryEscape(upstreamTicket.GuestFolder)
	}
	c.JSON(http.StatusOK, IDETicketResponse{
		URL:         gwURL,
		Origin:      ideOrigin,
		Port:        idePort,
		Project:     upstreamTicket.Project,
		GuestFolder: upstreamTicket.GuestFolder,
		Mode:        upstreamTicket.Mode,
		ExpiresAt:   exp.UTC().Format("2006-01-02T15:04:05Z07:00"),
	})
	return true
}
