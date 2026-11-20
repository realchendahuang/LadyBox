package projects

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// MacOSProjectApprovalRequest binds POST /api/macos/project-approval payloads.
type MacOSProjectApprovalRequest struct {
	Workspace string   `json:"workspace"`
	Grant     string   `json:"grant"`
	Action    string   `json:"action"`
	Window    uint32   `json:"window,omitempty"`
	PID       int32    `json:"pid,omitempty"`
	Nonce     string   `json:"nonce,omitempty"`
	X         *float64 `json:"x,omitempty"`
	Y         *float64 `json:"y,omitempty"`
}

// MacOSProjectApprovalResponse acknowledges cancellation of a pending macOS project approval grant.
type MacOSProjectApprovalResponse struct {
	OK bool `json:"ok"`
}

// A pending project is tied to a single live, already user-selected SFTP
// stream. An abandoned picker must not leave that host directory accessible.
func (s *Service) beginMacOSProjectApproval(path string, share *projectShare) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if share.approval != "" {
		return
	}
	grant := core.RandomToken()
	share.approval = grant
	share.approvalTimer = time.AfterFunc(5*time.Minute, func() {
		if s.deps.Runtime != nil {
			s.deps.Runtime.OpLocker().Lock()
			defer s.deps.Runtime.OpUnlock()
		}
		s.cancelMacOSProjectApproval(path, grant)
	})
}

func (s *Service) cancelMacOSProjectApproval(path, grant string) bool {
	s.mu.Lock()
	share := s.projectShares[path]
	if share == nil || !core.EqualSecret(share.approval, grant) {
		s.mu.Unlock()
		return false
	}
	delete(s.projectShares, path)
	share.approval = ""
	s.mu.Unlock()
	share.close()
	return true
}

func (s *Service) macOSProjectApproval(c *gin.Context) {
	var req MacOSProjectApprovalRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		core.AbortError(c, http.StatusConflict, "正在处理其他客机操作，请重试")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if req.Action == "cancel" {
		if !s.cancelMacOSProjectApproval(req.Workspace, req.Grant) {
			core.AbortErrorWithRecovery(c, http.StatusConflict, "project_approval_ended", "项目授权已结束", "project-approval-ended")
			return
		}
		c.JSON(http.StatusOK, MacOSProjectApprovalResponse{OK: true})
		return
	}
	mg := s.macosProfile()
	s.mu.Lock()
	share := s.projectShares[req.Workspace]
	active := mg != nil && s.ready() && !s.closing() && share != nil && core.EqualSecret(share.approval, req.Grant)
	s.mu.Unlock()
	if !active {
		core.AbortErrorWithRecovery(c, http.StatusConflict, "project_approval_ended", "项目授权请求已失效，请重新请求授权。", "project-approval-ended")
		return
	}
	select {
	case <-share.done:
		core.AbortErrorWithRecovery(c, http.StatusConflict, "project_approval_ended", "项目挂载已断开", "project-approval-ended")
		return
	default:
	}
	switch req.Action {
	case "frame", "click":
		if s.deps.Desktop == nil {
			core.AbortError(c, http.StatusServiceUnavailable, "macOS 窗口控制接口不可用")
			return
		}
		input := core.MacOSWindowRequest{
			Action:  "project-" + req.Action,
			Project: s.MacOSProjectPath(mg.User, req.Workspace),
			Window:  req.Window,
			PID:     req.PID,
			Nonce:   req.Nonce,
			X:       req.X,
			Y:       req.Y,
		}
		s.deps.Desktop.MacOSWindowRPC(c, input)
	default:
		core.AbortError(c, http.StatusBadRequest, "未知的项目授权操作")
	}
}
