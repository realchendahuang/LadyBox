package env

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// StatusResponse represents GET /api/status.
type StatusResponse struct {
	Projects                  []string                 `json:"projects"`
	ProjectGroups             []core.ProjectGroup      `json:"project_groups"`
	Ready                     bool                     `json:"ready"`
	VMRunning                 bool                     `json:"vm_running"`
	Workspace                 string                   `json:"workspace"`
	EnvironmentDirectory      string                   `json:"environment_directory"`
	EnvironmentIdentityDir    string                   `json:"environment_identity_directory"`
	LocalVMStorage            bool                     `json:"local_vm_storage"`
	ProjectError              string                   `json:"project_error"`
	ProjectErrors             []core.ProjectShareError `json:"project_errors"`
	ProjectMountModes         map[string]string        `json:"project_mount_modes,omitempty"`
	StorageRecovery           core.StorageRecoveryView `json:"storage_recovery"`
	Keyboard                  string                   `json:"keyboard"`
	AutoTimezone              bool                     `json:"auto_timezone"`
	Job                       core.Job                 `json:"job"`
	Location                  *core.Location           `json:"location"`
	NetworkError              string                   `json:"network_error"`
	CanRestore                bool                     `json:"can_restore"`
	Safety                    core.SafetySnapshot      `json:"safety"`
	EnvironmentUpdateRequired bool                     `json:"environment_update_required"`
	EnvironmentUpdateError    string                   `json:"environment_update_error"`
	BrowserMode               string                   `json:"browser_mode,omitempty"`
}

func (s *Service) buildStatus(projects []string, groups []core.ProjectGroup, running bool) StatusResponse {
	var projectErrors []core.ProjectShareError
	var projectMountModes map[string]string
	if s.deps.Projects != nil {
		projectErrors = s.deps.Projects.ProjectErrors()
		projectMountModes = s.deps.Projects.ProjectMountModes()
	}
	var loc *core.Location
	var netErr string
	var safetySnap core.SafetySnapshot
	if s.deps.Safety != nil {
		loc = s.deps.Safety.LocationSnapshot()
		netErr = s.deps.Safety.CurrentNetworkError()
		safetySnap = s.deps.Safety.SafetySnapshot()
	}
	_, prevErr := os.Stat(filepath.Join(s.Profile(), "previous-profile.json"))

	browserMode := "vnc"
	if s.isHostBrowserMode() {
		browserMode = "host-native"
	}

	s.mu.Lock()
	projectError := ""
	if len(projectErrors) > 0 {
		projectError = "部分项目文件夹尚未连接，环境和浏览器可继续使用。"
	}
	resp := StatusResponse{
		Projects:                  projects,
		ProjectGroups:             groups,
		Ready:                     s.ready,
		VMRunning:                 running,
		Workspace:                 s.workspaceLocked(),
		EnvironmentDirectory:      core.EnvironmentWorkspace(s.profile),
		EnvironmentIdentityDir:    cage.EnvironmentIdentityDir(s.profile),
		LocalVMStorage:            s.LocalVMStorage(),
		ProjectError:              projectError,
		ProjectErrors:             projectErrors,
		ProjectMountModes:         projectMountModes,
		StorageRecovery:           s.storageRecoveryStatusLocked(),
		Keyboard:                  s.preferences.Keyboard,
		AutoTimezone:              s.preferences.AutoTimezone,
		Job:                       s.jobs.snapshot(),
		Location:                  loc,
		NetworkError:              netErr,
		CanRestore:                prevErr == nil,
		Safety:                    safetySnap,
		EnvironmentUpdateRequired: s.guestUpdateRequired,
		EnvironmentUpdateError:    s.guestUpdateError,
		BrowserMode:               browserMode,
	}
	s.mu.Unlock()

	return resp
}

func (s *Service) handleStatus(c *gin.Context) {
	// Read project groups first so corrupt/0-byte projects.json is quarantined
	// and recovered before ProjectPaths inspects the same file.
	groups, err := s.projectGroups()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	projects, err := s.projectPaths()
	if err != nil {
		core.RequestError(c, s.log, errors.New("无法读取项目列表，请检查项目配置"))
		return
	}
	running := s.IsVMRunning()
	c.JSON(http.StatusOK, s.buildStatus(projects, groups, running))
}

func (s *Service) publishStatus() {
	if s.deps.Events == nil {
		return
	}
	groups, err := s.projectGroups()
	if err != nil {
		groups = []core.ProjectGroup{}
	}
	projects, err := s.projectPaths()
	if err != nil {
		projects = []string{}
	}
	running := s.IsVMRunning()
	full := s.buildStatus(projects, groups, running)
	raw, _ := json.Marshal(full)
	s.deps.Events.Publish(string(controlws.EventStatus), controlws.StatusPayload{
		Ready:                     full.Ready,
		VMRunning:                 full.VMRunning,
		Workspace:                 full.Workspace,
		Job:                       full.Job,
		Location:                  full.Location,
		NetworkError:              full.NetworkError,
		ProjectError:              full.ProjectError,
		EnvironmentUpdateRequired: full.EnvironmentUpdateRequired,
		EnvironmentUpdateError:    full.EnvironmentUpdateError,
		BrowserMode:               full.BrowserMode,
		Data:                      raw,
	})
}

// PublishStatus broadcasts the latest runtime status snapshot (including current
// authorized projects and project groups) to connected Control WS clients.
func (s *Service) PublishStatus() {
	s.publishStatus()
}

func (s *Service) handleStart(c *gin.Context) {
	var input StartRequest
	if c.Request.ContentLength != 0 && !core.ReadJSON(c, &input) {
		return
	}
	if input.GuestProfile != nil {
		if err := input.GuestProfile.Validate(); err != nil {
			core.RequestError(c, s.log, err)
			return
		}
	}
	if input.System != "" && input.System != "debian-13" {
		core.AbortErrorCode(c, http.StatusConflict, "guest_system_unavailable", "当前环境仅支持 Debian 13 Linux 隔离环境，请保留原环境并重新检查安装选择")
		return
	}
	s.Launch(c, "start", func() error {
		if err := s.prepareGuestProfile(input.GuestProfile); err != nil {
			return err
		}
		if err := s.PrepareEnvironment(); err != nil {
			return err
		}
		return s.StartEnvironment(true)
	})
}

func (s *Service) handleStop(c *gin.Context) {
	s.RequestStop(c, false, nil)
}

func (s *Service) handleRestart(c *gin.Context) {
	s.Launch(c, "restart", func() error {
		if err := s.StopEnvironmentCold(); err != nil {
			return err
		}
		s.SetMessage("正在重新启动隔离环境…")
		return s.StartEnvironment(false)
	})
}

// RequestStop cancels active non-stop jobs, revokes/pauses network, and submits stop/logout.
func (s *Service) RequestStop(c *gin.Context, logout bool, afterSuccess func() error) {
	if err := s.RequireStorageReady(); err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
		return
	}
	for _, name := range []string{cage.InstanceName(s.profile, s.EnvironmentDir()), "base-building"} {
		if owner := cage.InstanceJobID(filepath.Join(s.profile, "state"), name); owner != "" {
			_ = cage.RequestJobStop(s.profile, owner)
		}
	}
	jobID := s.jobs.cancelRunning()
	if jobID != "" {
		_ = cage.RequestJobStop(s.profile, jobID)
	}
	if s.deps.Safety != nil {
		_ = s.deps.Safety.PauseNetworkNow("正在停止环境")
	}
	kind := "stop"
	if logout {
		kind = "logout"
	}
	var job Job
	var err error
	if logout && afterSuccess != nil {
		job, err = s.SubmitStopJob(kind, afterSuccess, s.StopEnvironment)
	} else {
		job, err = s.SubmitJob(kind, s.StopEnvironment)
	}
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, job)
}

// Launch submits a background job from an HTTP handler and responds with JSON or mapped HTTP errors.
func (s *Service) Launch(c *gin.Context, kind string, run func() error) {
	job, err := s.SubmitJob(kind, run)
	if err != nil {
		if errors.Is(err, core.ErrJobBusy) {
			core.AbortErrorCode(c, http.StatusConflict, "job_busy", err.Error())
			return
		}
		if errors.Is(err, core.ErrJobsClosed) {
			core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_closed", err.Error())
			return
		}
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, job)
}
