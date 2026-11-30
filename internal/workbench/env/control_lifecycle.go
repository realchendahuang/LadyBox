package env

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// LauncherAuthenticated verifies the native launcher bootstrap token from the request JSON body.
func (s *Service) LauncherAuthenticated(c *gin.Context) bool {
	var input struct {
		Token string `json:"token"`
	}
	if !core.ReadJSON(c, &input) {
		return false
	}
	if !core.EqualSecret(input.Token, s.token) {
		core.AbortErrorCode(c, http.StatusUnauthorized, "launcher_refused", "Launcher refused")
		return false
	}
	return true
}

// Handoff validates the launcher proof, acquires the operation lock, and hands
// off control cleanly so an updated controller can replace this process.
func (s *Service) Handoff(c *gin.Context) {
	if !s.LauncherAuthenticated(c) {
		return
	}
	if !s.op.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "handoff_busy", "请先保存工作并停止环境，再完成更新。")
		return
	}
	s.HandoffLocked(c)
}

// HandoffLocked takes ownership of s.op and releases it on all exit paths.
func (s *Service) HandoffLocked(c *gin.Context) {
	s.HandoffWithVMOwnerLocked(c, "")
}

// HandoffWithVMOwnerLocked seals admission and triggers controller shutdown if
// no unauthorized live VM, job, terminal, or active mobile turn remains.
func (s *Service) HandoffWithVMOwnerLocked(c *gin.Context, permittedOwner string) {
	owners, probeError := core.ControllerVMOwners(s.profile)
	vmBusy := probeError != nil || len(owners) != 0 && (permittedOwner == "" || len(owners) != 1 || owners[0] != permittedOwner)
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		s.op.Unlock()
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "service_closing", "后台正在更新，请重新打开 LadyBox。")
		return
	}
	busy := s.jobs.snapshot().Running || vmBusy
	if s.deps.Terminals != nil {
		busy = busy || s.deps.Terminals.HasLiveTerminals()
	}
	if s.deps.Mobile != nil {
		busy = busy || s.deps.Mobile.HasActiveTurns() || len(s.deps.Mobile.AccountActiveCounts()) != 0
	}
	if busy || s.shutdown == nil {
		s.mu.Unlock()
		s.op.Unlock()
		core.AbortErrorCode(c, http.StatusConflict, "handoff_busy", "请先保存工作并停止环境，再完成更新。")
		return
	}
	s.closing = true
	s.mu.Unlock()
	if err := managedproxy.Stop(s.profile); err != nil {
		s.mu.Lock()
		s.closing = false
		s.mu.Unlock()
		s.op.Unlock()
		core.AbortErrorCode(c, http.StatusConflict, "proxy_stop_failed", "代理尚未停止，未继续后台更新。")
		return
	}
	// A fixed length keeps the complete acknowledgement readable even if
	// cancellation prevents the server from writing a final chunk afterwards.
	c.Header("Content-Type", "application/json")
	c.Header("Content-Length", "18")
	c.Status(http.StatusOK)
	_, _ = c.Writer.Write([]byte("{\"stopping\":true}\n"))
	c.Writer.Flush()
	s.op.Unlock()
	// HTTP handler must finish writing {"stopping":true} before server.Shutdown waits for requests.
	go s.shutdown()
}
