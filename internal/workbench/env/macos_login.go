package env

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// MacSetupPermissions reports guest macOS permission & screen sharing readiness during first setup.
type MacSetupPermissions struct {
	Screen                 bool                 `json:"screen"`
	Input                  bool                 `json:"input"`
	Projects               bool                 `json:"projects"`
	ProjectInstallRequired bool                 `json:"project_install_required,omitempty"`
	ProjectsError          string               `json:"projects_error,omitempty"`
	Error                  string               `json:"error,omitempty"`
	ManagedCredential      bool                 `json:"managed_credential,omitempty"`
	Sharing                bool                 `json:"sharing"`
	SharingSummary         string               `json:"sharing_summary,omitempty"`
	SharingChecks          []ScreenSharingCheck `json:"sharing_checks,omitempty"`
}

// MacLoginPasswordResponse represents temporary credential reveal during initial setup/recovery.
type MacLoginPasswordResponse struct {
	Password string `json:"password"`
}

func (s *Service) registerMacOSLoginRoutes(api *openapi.Group) {
	api.POST("/macos/first-setup", openapi.Operation{
		OperationID: "postMacOSFirstSetup",
		Summary:     "Interact with initial macOS guest first-setup permissions and login UI",
		Tags:        []string{"macos"},
		Request:     guestos.MacLoginRequest{},
		Response:    json.RawMessage{},
	}, s.handleMacOSLoginWindow)
	api.POST("/macos/login", openapi.Operation{
		OperationID: "postMacOSLogin",
		Summary:     "Control the locked macOS guest login screen UI",
		Tags:        []string{"macos"},
		Request:     guestos.MacLoginRequest{},
		Response:    guestos.MacLoginReply{},
	}, s.handleMacOSLoginWindow)
	api.POST("/macos/maintenance", openapi.Operation{
		OperationID: "postMacOSMaintenance",
		Summary:     "View or interact with macOS guest System Settings maintenance pane",
		Tags:        []string{"macos"},
		Request:     guestos.MacLoginRequest{},
		Response:    guestos.MacLoginReply{},
	}, s.handleMacOSLoginWindow)
}

// MacSetupPending reports whether the bound macOS guest still requires initial
// host-approved permissions before full use.
func (s *Service) MacSetupPending() bool {
	if s.macosGuest == nil || s.macosGuest.SetupID == "" {
		return false
	}
	current, err := guestos.LoadMacOSProfile(s.profile)
	return err != nil || current == nil || current.SetupID != ""
}

type macLoginLease struct {
	request     guestos.MacLoginRequest
	socket      string
	stopService func() bool
}

func (l *macLoginLease) stop() {
	if l == nil {
		return
	}
	if l.stopService != nil {
		l.stopService()
	}
}

func (s *Service) revokeMacLogin(session string) {
	s.mu.Lock()
	lease := s.macLoginLease
	if lease == nil || lease.request.Session != session {
		s.mu.Unlock()
		return
	}
	s.macLoginLease = nil
	s.mu.Unlock()
	lease.stop()
	connection, err := net.DialTimeout("unix", lease.socket, 2*time.Second)
	if err != nil {
		return
	}
	defer func() { _ = connection.Close() }()
	_ = connection.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = json.NewEncoder(connection).Encode(lease.request)
}

func (s *Service) trackMacLogin(input guestos.MacLoginRequest, result guestos.MacLoginReply) {
	if input.Action == "open" && result.Session != "" {
		lifetime := s.LifetimeContext()
		lease := &macLoginLease{
			request: guestos.MacLoginRequest{Action: "close", Session: result.Session, Setup: input.Setup, Maintenance: input.Maintenance},
			socket:  filepath.Join(s.InstanceDir(), "cage-login.sock"),
		}
		s.mu.Lock()
		previous := s.macLoginLease
		s.macLoginLease = lease
		lease.stopService = context.AfterFunc(lifetime, func() { s.revokeMacLogin(result.Session) })
		s.mu.Unlock()
		previous.stop()
		return
	}
	if input.Action == "close" || result.Closed {
		s.mu.Lock()
		lease := s.macLoginLease
		if lease != nil && lease.request.Session == input.Session {
			s.macLoginLease = nil
		} else {
			lease = nil
		}
		s.mu.Unlock()
		lease.stop()
	}
}

func (s *Service) macSetupPermissions(ctx context.Context, refreshSharing bool) (MacSetupPermissions, error) {
	var status MacSetupPermissions
	if s.deps.Desktop == nil {
		return status, errors.New("macOS 桌面控制器未初始化")
	}
	data, err := s.deps.Desktop.MacOSWindowCall(ctx, core.MacOSWindowRequest{Action: "setup-status"})
	if err != nil {
		return status, err
	}
	if json.Unmarshal(data, &status) != nil || status.Error != "" {
		return status, errors.New("请在首次设置画面中登录客机账户")
	}
	s.mu.Lock()
	status.Projects = !s.macSetupProjectsChecked.IsZero() && time.Since(s.macSetupProjectsChecked) < 2*time.Minute
	probeDue := time.Since(s.macSetupProjectsAttempt) > 15*time.Second
	s.mu.Unlock()
	if status.ProjectInstallRequired {
		status.Projects = false
		status.ProjectsError = "请先在 Cage 客机画面中完成 macFUSE 官方安装器，再启用两个文件系统扩展开关。"
	}
	if status.Screen && status.Input && !status.ProjectInstallRequired && !status.Projects && probeDue && s.op.TryLock() {
		s.mu.Lock()
		s.macSetupProjectsAttempt = time.Now()
		s.mu.Unlock()
		var probeErr error
		if s.deps.Projects != nil {
			probeErr = s.deps.Projects.CheckMacOSSetupProjects(ctx)
		}
		s.op.Unlock()
		if probeErr != nil {
			status.ProjectsError = probeErr.Error()
		}
		s.mu.Lock()
		status.Projects = !s.macSetupProjectsChecked.IsZero()
		s.mu.Unlock()
	}
	if status.Screen && status.Input {
		sharing := s.evaluateMacOSSetupSharing(ctx, refreshSharing)
		status.Sharing = sharing.Satisfied
		status.SharingSummary = sharing.Summary
		status.SharingChecks = sharing.Checks
	}
	if install, err := guestos.LoadInstallation(s.profile); err == nil && install != nil {
		password, err := s.localSecrets.savedMacGuestPassword(s.profile, install.ID)
		status.ManagedCredential = err == nil && password != ""
	}
	return status, nil
}

func (s *Service) handleMacOSLoginWindow(c *gin.Context) {
	if s.macosGuest == nil || !s.hasTrustedView(c) {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	var input guestos.MacLoginRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	input.Setup = c.Request.URL.Path == "/api/macos/first-setup"
	if c.Request.URL.Path == "/api/macos/maintenance" {
		if !guestos.ValidMacMaintenancePurpose(input.Maintenance) {
			core.AbortErrorCode(c, http.StatusBadRequest, "invalid_maintenance_purpose", "请选择需要恢复的客机系统权限")
			return
		}
		switch input.Action {
		case "open", "close", "frame", "click", "key", "scroll", "select-all", "fill-password":
		default:
			core.AbortErrorCode(c, http.StatusBadRequest, "invalid_maintenance_action", "维护画面只接受窗口查看与局部输入")
			return
		}
		if input.Maintenance == "sharing" && input.Action != "close" {
			s.safetyMu.Lock()
			defer s.safetyMu.Unlock()
			if err := s.requireMacOSNetworkIsolated(c.Request.Context()); err != nil {
				core.AbortErrorCode(c, http.StatusConflict, "macos_network_not_isolated", err.Error())
				return
			}
		}
	} else {
		input.Maintenance = ""
	}
	if input.Setup && !s.MacSetupPending() {
		core.AbortErrorCode(c, http.StatusGone, "first_setup_closed", "首次设置入口已关闭")
		return
	}
	// Passwords are supplied exclusively from encrypted storage, never from HTTP.
	input.Password = ""
	if input.Action == "show-password" {
		install, err := guestos.LoadInstallation(s.profile)
		bound, bindingErr := guestos.LoadMacOSProfile(s.profile)
		if err != nil || bindingErr != nil || install == nil || bound == nil || bound.MachineID != s.macosGuest.MachineID {
			core.AbortErrorCode(c, http.StatusConflict, "guest_identity_changed", "客机身份已改变")
			return
		}
		password, err := s.localSecrets.savedMacGuestPassword(s.profile, install.ID)
		if err != nil || password == "" {
			core.AbortErrorCode(c, http.StatusConflict, "credential_unavailable", "客机凭据不可用，请核对安装记录")
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, MacLoginPasswordResponse{Password: password})
		return
	}
	if input.Setup {
		if input.Action == "sharing" {
			s.safetyMu.Lock()
			defer s.safetyMu.Unlock()
		}
		if s.deps.Safety == nil {
			core.AbortErrorCode(c, http.StatusConflict, "safety_unavailable", "请先启动客机，确认首次设置期间外网已关闭")
			return
		}
		gate, err := s.deps.Safety.GateClient()
		if err != nil {
			core.AbortErrorCode(c, http.StatusConflict, "gate_unavailable", "请先启动客机，确认首次设置期间外网已关闭")
			return
		}
		check, cancel := context.WithTimeout(c.Request.Context(), 2*time.Second)
		state, err := gate.Status(check)
		cancel()
		if err != nil || state.Mode != cage.GateClosed {
			core.AbortErrorCode(c, http.StatusConflict, "setup_requires_isolated_network", "首次设置仅在客机断网时可用")
			return
		}
		switch input.Action {
		case "fill-password":
			install, err := guestos.LoadInstallation(s.profile)
			if err != nil || install == nil || install.ID.String() != s.macosGuest.SetupID {
				core.AbortErrorCode(c, http.StatusConflict, "setup_identity_changed", "首次设置身份已改变")
				return
			}
			password, err := s.localSecrets.savedMacGuestPassword(s.profile, install.ID)
			if err != nil || password == "" {
				core.AbortErrorCode(c, http.StatusConflict, "credential_unavailable", "客机凭据不可用，请核对安装记录")
				return
			}
			input.Password = password
		case "permissions", "verify-projects", "finish", "check-sharing", "confirm-sharing":
			if input.Action == "confirm-sharing" {
				s.mu.Lock()
				s.macSetupSharingConfirmed = true
				s.mu.Unlock()
			}
			refreshSharing := input.Action == "finish" || input.Action == "check-sharing" || input.Action == "confirm-sharing"
			perm, err := s.macSetupPermissions(c.Request.Context(), refreshSharing)
			if err != nil {
				core.AbortErrorCode(c, http.StatusConflict, "setup_permissions_check_failed", err.Error())
				return
			}
			if input.Action == "permissions" || input.Action == "check-sharing" || input.Action == "confirm-sharing" {
				c.JSON(http.StatusOK, perm)
				return
			}
			if input.Action == "finish" && (!perm.Screen || !perm.Input || !perm.Sharing) {
				core.AbortErrorCode(c, http.StatusConflict, "setup_incomplete", "请先完成窗口录制、辅助功能、文件系统扩展和屏幕共享授权")
				return
			}
			if !s.op.TryLock() {
				core.AbortErrorCode(c, http.StatusConflict, "operation_busy", "正在处理其他客机操作，请重试")
				return
			}
			defer s.op.Unlock()
			if s.deps.Projects != nil {
				if err = s.deps.Projects.CheckMacOSSetupProjects(c.Request.Context()); err != nil {
					core.AbortErrorCode(c, http.StatusConflict, "projects_setup_check_failed", err.Error())
					return
				}
			}
			if input.Action == "verify-projects" {
				perm.Projects = true
				c.JSON(http.StatusOK, perm)
				return
			}
			ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
			defer cancel()
			cmd := s.macOSSetupAdminCommand(ctx)
			if err = cmd.Run(); err != nil {
				core.AbortErrorCode(c, http.StatusConflict, "setup_admin_cleanup_failed", "临时设置账户未关闭，请重试完成设置")
				return
			}
		case "screen", "input", "projects", "sharing":
			if s.deps.Desktop == nil {
				core.AbortErrorCode(c, http.StatusServiceUnavailable, "desktop_unavailable", "macOS 桌面控制器未初始化")
				return
			}
			s.deps.Desktop.MacOSWindowRPC(c, core.MacOSWindowRequest{Action: "setup-" + input.Action})
			return
		case "open", "close", "frame", "click", "key", "scroll":
		default:
			core.AbortErrorCode(c, http.StatusBadRequest, "invalid_setup_action", "无效的首次设置操作")
			return
		}
	} else if input.Action == "finish" {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_login_action", "无效的登录操作")
		return
	}
	if len(input.Session) > 80 {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_login_session", "无效的登录会话")
		return
	}
	timeout := 8 * time.Second
	if input.Maintenance != "" {
		timeout = 15 * time.Second
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), timeout)
	defer cancel()
	var dial net.Dialer
	conn, err := dial.DialContext(ctx, "unix", filepath.Join(s.InstanceDir(), "cage-login.sock"))
	if err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "login_socket_unavailable", "这台客机尚未启动带登录控件的运行器")
		return
	}
	defer func() { _ = conn.Close() }()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	var result guestos.MacLoginReply
	if json.NewEncoder(conn).Encode(input) != nil || json.NewDecoder(io.LimitReader(conn, 6<<20)).Decode(&result) != nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "login_unresponsive", "客机登录界面无法响应")
		return
	}
	if input.Maintenance != "" && result.MaintenanceVersion != 1 {
		result = guestos.MacLoginReply{
			Closed:   true,
			Recovery: "environment-restart",
			Error:    "虚拟 Mac 运行器需要重新加载。请保存工作，在环境设置中停止并重新启动虚拟 Mac，再打开授权设置。",
		}
	}
	s.trackMacLogin(input, result)
	if input.Action == "open" && ctx.Err() != nil {
		s.revokeMacLogin(result.Session)
		return
	}
	if input.Setup && input.Action == "finish" && result.Error == "" && !s.MacSetupPending() && s.deps.Projects != nil {
		s.deps.Projects.RestoreProjectShares()
		s.publishStatus()
	}
	c.Header("Cache-Control", "no-store")
	c.Header("Content-Type", "application/json; charset=utf-8")
	c.Status(http.StatusOK)
	if err := json.NewEncoder(c.Writer).Encode(result); err != nil && input.Action == "open" {
		s.revokeMacLogin(result.Session)
	}
}

func (s *Service) macOSSetupAdminCommand(ctx context.Context) *exec.Cmd {
	user, err := guestos.MacOSProvisionUser(s.profile)
	if err != nil {
		return &exec.Cmd{Err: err}
	}
	args, err := guestos.MacOSSSHArgs(s.profile, user)
	if err != nil {
		return &exec.Cmd{Err: err}
	}
	cmd := exec.CommandContext(ctx, core.SSHExecutable(), append(args, "-T", "cage-macos", "--", "exec /usr/bin/sudo -S -p '' /usr/local/libexec/ws-finish-initial-setup < /Users/"+user+"/password")...)
	cmd.Env = core.SSHEnvironment()
	host.HideCommandWindow(cmd)
	return cmd
}
