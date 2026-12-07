package remote

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"sort"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// DesktopLocalRequest authenticates launcher-only desktop-local control calls using the private controller token.
// The browser-facing gateway never forwards this endpoint or exposes its token.
type DesktopLocalRequest struct {
	Token            string `json:"token"`
	ControllerID     string `json:"controller_id,omitempty"`
	Stop             bool   `json:"stop,omitempty"`
	Running          bool   `json:"running,omitempty"`
	Terminals        int    `json:"terminals,omitempty"`
	JobID            string `json:"job_id,omitempty"`
	HostBrowserURL   string `json:"host_browser_url,omitempty"`
	HostBrowserToken string `json:"host_browser_token,omitempty"`
	HostBrowserMode  string `json:"host_browser_mode,omitempty"`
}

// DesktopLocalReply describes the local controller status, identity, and asynchronous release job state.
type DesktopLocalReply struct {
	DesktopLocalStatus
	Identity   core.ControllerIdentity `json:"identity"`
	OwnerID    string                  `json:"owner_id"`
	InstanceID string                  `json:"instance_id"`
	LaunchID   string                  `json:"launch_id,omitempty"`
	JobID      string                  `json:"job_id,omitempty"`
	JobRunning bool                    `json:"job_running,omitempty"`
	JobFailed  bool                    `json:"job_failed,omitempty"`
}

// DesktopLocalSnapshot captures the current workload, job, and controller identity digest.
func (s *Service) DesktopLocalSnapshot() DesktopLocalReply {
	var job core.Job
	if s.deps.Jobs != nil {
		job = s.deps.Jobs.Snapshot()
	}
	reply := DesktopLocalReply{
		DesktopLocalStatus: DesktopLocalStatus{Available: true, ServiceRunning: true},
		Identity:           s.currentIdentity(),
		OwnerID:            core.LocalControllerID(s.launcherToken()),
		InstanceID:         s.instanceID(),
		LaunchID:           os.Getenv("CAGE_DESKTOP_START_ID"),
		JobID:              job.ID,
		JobRunning:         job.Running,
		JobFailed:          job.Error != "",
	}
	owners, err := core.ControllerVMOwners(s.profile())
	reply.Running = len(owners) != 0
	if err != nil {
		reply.Message = "本机环境状态待确认"
		return reply
	}
	reply.Known = true
	var terminals []string
	if s.deps.Terminal != nil {
		for _, session := range s.deps.Terminal.TerminalSnapshots() {
			if session["closed"] == false {
				reply.LiveTerminals++
				id, _ := session["id"].(string)
				terminals = append(terminals, id)
			}
		}
	}
	reply.Busy = s.isClosing() || job.Running
	if s.deps.Mobile != nil && s.deps.Mobile.HasActiveTurns() {
		reply.Busy = true
	}
	if reply.Busy {
		reply.Message = "本机控制服务正在执行操作或被其他入口使用"
	}
	// The same owner can acquire new work while the confirmation dialog is
	// open. Bind its public stop confirmation to the observed workload too.
	sort.Strings(terminals)
	reply.ControllerID = fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s\x00%q\x00%s\x00%t\x00%q", reply.OwnerID, owners, job.ID, reply.Busy, terminals))))
	return reply
}

// DesktopLocalControl handles launcher-authenticated status and stop/release operations on local controllers.
func (s *Service) DesktopLocalControl(c *gin.Context) {
	if s.deps.Runtime != nil && s.deps.Runtime.IsDesktopEntry() {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	var request DesktopLocalRequest
	if !core.ReadJSON(c, &request) {
		return
	}
	if !core.VerifyLauncherToken(c, request.Token, s.launcherToken()) {
		if !c.IsAborted() {
			core.AbortErrorCode(c, http.StatusUnauthorized, "launcher_refused", "Launcher refused")
		}
		return
	}
	switch c.Param("action") {
	case "status":
		c.JSON(http.StatusOK, s.DesktopLocalSnapshot())
	case "release":
		if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
			core.AbortError(c, http.StatusConflict, "本机正在执行操作，请稍后重试")
			return
		}
		view := s.DesktopLocalSnapshot()
		if !view.Known || view.Busy || request.ControllerID != view.ControllerID || request.Running != view.Running || request.Terminals != view.LiveTerminals || (request.JobID != "" && request.JobID != view.JobID) {
			s.deps.Runtime.OpUnlock()
			core.AbortError(c, http.StatusConflict, "本机任务或控制服务已变化，请重新确认")
			return
		}
		if !view.Running && view.LiveTerminals == 0 {
			if s.deps.HandoffLocked != nil {
				s.deps.HandoffLocked(c)
			} else {
				s.deps.Runtime.OpUnlock()
				core.AbortError(c, http.StatusServiceUnavailable, "停止接口不可用")
			}
			return
		}
		defer s.deps.Runtime.OpUnlock()
		if !request.Stop {
			core.AbortError(c, http.StatusConflict, "本机环境仍在运行")
			return
		}
		if s.isClosing() || (s.deps.Jobs != nil && s.deps.Jobs.Busy()) {
			core.AbortError(c, http.StatusConflict, "本机正在执行操作，请稍后重试")
			return
		}
		if s.deps.Jobs == nil {
			core.AbortError(c, http.StatusServiceUnavailable, "任务管理器不可用")
			return
		}
		job, err := s.deps.Jobs.SubmitJob("stop", func() error {
			if s.deps.Safety != nil {
				_ = s.deps.Safety.PauseNetworkNow("正在停止本机环境")
			}
			if s.deps.Env != nil {
				return s.deps.Env.StopEnvironment()
			}
			return nil
		})
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		c.JSON(http.StatusOK, DesktopLocalReply{JobID: job.ID, JobRunning: true})
	case "host-browser":
		if s.deps.OnHostBrowserRegistered == nil {
			core.AbortError(c, http.StatusNotFound, "当前本机后台版本不支持宿主浏览器桥接")
			return
		}
		if err := s.deps.OnHostBrowserRegistered(request.HostBrowserURL, request.HostBrowserToken, request.HostBrowserMode); err != nil {
			core.AbortError(c, http.StatusBadRequest, err.Error())
			return
		}
		c.JSON(http.StatusOK, s.DesktopLocalSnapshot())
	default:
		core.AbortError(c, http.StatusNotFound, "Not found")
	}
}
