package env

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// MacOSInstallRecoveryStatus represents GET /api/macos/install-recovery.
type MacOSInstallRecoveryStatus struct {
	Available         bool   `json:"available"`
	CanPrepare        bool   `json:"can_prepare,omitempty"`
	Phase             string `json:"phase,omitempty"`
	Running           bool   `json:"running,omitempty"`
	ManagedCredential bool   `json:"managed_credential,omitempty"`
}

func (s *Service) registerMacOSInstallRecoveryRoutes(api *openapi.Group) {
	api.GET("/macos/install-recovery", openapi.Operation{
		OperationID: "getMacOSInstallRecovery",
		Summary:     "Check whether pending macOS guest installation recovery UI is available",
		Tags:        []string{"macos"},
		Response:    MacOSInstallRecoveryStatus{},
	}, s.handleGetMacOSInstallRecovery)
	api.POST("/macos/install-recovery", openapi.Operation{
		OperationID: "postMacOSInstallRecovery",
		Summary:     "Prepare or operate pending macOS guest installation recovery session",
		Tags:        []string{"macos"},
		Request:     guestos.MacLoginRequest{},
		Response:    json.RawMessage{},
	}, s.handlePostMacOSInstallRecovery)
}

func (s *Service) recordInstallRecovery(detail string) {
	_ = s.store().Record("warn", "macos-install-recovery", detail)
	s.log.Warn("macos install recovery warning", slog.String("source", "macos-install-recovery"), slog.String("detail", detail))
}

func (s *Service) loadInstallRecoveryPreflight(c *gin.Context) (*guestos.MacOSInstallRecovery, bool) {
	if !s.hasTrustedView(c) || !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 Cage 窗口继续安装")
		return nil, false
	}
	recovery, err := guestos.LoadMacOSInstallRecovery(s.profile)
	if err != nil {
		s.recordInstallRecovery("恢复入口身份校验未通过：" + err.Error())
		core.AbortErrorCode(c, http.StatusConflict, "recovery_verification_failed", "安装恢复入口身份校验未通过，原磁盘和安装记录已保留；请稍后重试，仍失败时可在“日志与诊断”导出诊断包排查")
		return nil, false
	}
	if s.macosGuest != nil {
		s.recordInstallRecovery("已有绑定的 macOS 客机，安装恢复入口停用")
		core.AbortErrorCode(c, http.StatusConflict, "macos_already_bound", "已有绑定的 macOS 客机，无需恢复安装；原磁盘和安装记录已保留")
		return nil, false
	}
	return recovery, true
}

func (s *Service) handleGetMacOSInstallRecovery(c *gin.Context) {
	recovery, ok := s.loadInstallRecoveryPreflight(c)
	if !ok {
		return
	}
	if recovery == nil {
		install, loadErr := guestos.LoadInstallation(s.profile)
		canPrepare := false
		if loadErr == nil && install != nil && install.System == guestos.MacOS {
			canPrepare, loadErr = guestos.CanRecoverMacOSInstall(s.profile, install.ID)
		}
		if loadErr != nil {
			s.recordInstallRecovery("确认原安装记录可恢复性失败：" + loadErr.Error())
			core.AbortErrorCode(c, http.StatusConflict, "recovery_check_failed", "暂时无法确认原安装记录是否可恢复，请稍后重试；现有数据已保留，可在“日志与诊断”导出诊断包排查")
			return
		}
		c.JSON(http.StatusOK, MacOSInstallRecoveryStatus{Available: false, CanPrepare: canPrepare})
		return
	}
	identity, err := guestos.LoadMacOSProfileOrRecovery(s.profile)
	if err != nil || identity == nil {
		core.AbortErrorCode(c, http.StatusConflict, "recovery_identity_invalid", "无法核对恢复客机身份")
		return
	}
	password, pwErr := s.localSecrets.savedMacGuestPassword(s.profile, recovery.InstallationID)
	c.JSON(http.StatusOK, MacOSInstallRecoveryStatus{
		Available:         true,
		Phase:             recovery.Phase,
		Running:           macOSInstanceRunning(filepath.Join(s.profile, "state", "lima", "mac"), identity.Backend),
		ManagedCredential: pwErr == nil && password != "",
	})
}

func (s *Service) handlePostMacOSInstallRecovery(c *gin.Context) {
	recovery, ok := s.loadInstallRecoveryPreflight(c)
	if !ok {
		return
	}
	if recovery == nil {
		var input guestos.MacLoginRequest
		if !core.ReadJSON(c, &input) || input.Action != "prepare" {
			core.AbortErrorCode(c, http.StatusConflict, "install_record_unconfirmed", "请先确认原安装记录")
			return
		}
		install, loadErr := guestos.LoadInstallation(s.profile)
		if loadErr != nil {
			s.recordInstallRecovery("读取原安装记录失败：" + loadErr.Error())
			core.AbortErrorCode(c, http.StatusConflict, "install_record_unreadable", "暂时无法读取原安装记录，请稍后重试；现有数据已保留，可在“日志与诊断”导出诊断包排查")
			return
		}
		if install == nil || install.System != guestos.MacOS {
			s.recordInstallRecovery("准备恢复入口被拒绝：没有对应的 macOS 安装记录")
			core.AbortErrorCode(c, http.StatusConflict, "install_record_missing", "没有可恢复的 macOS 安装记录，请回到初始化页重新确认")
			return
		}
		credential, loadErr := s.localSecrets.savedMacGuestCredential(s.profile, install.ID)
		if loadErr != nil {
			s.recordInstallRecovery("读取原客机凭据失败：" + loadErr.Error())
			core.AbortErrorCode(c, http.StatusConflict, "credential_unreadable", "暂时无法读取原客机凭据，请稍后重试；现有磁盘已保留")
			return
		}
		if !guestos.ValidMacOSAccountName(credential.Username) || credential.Password == "" {
			s.recordInstallRecovery("准备恢复入口被拒绝：原客机凭据不完整")
			core.AbortErrorCode(c, http.StatusConflict, "credential_incomplete", "暂时无法读取原客机凭据；现有磁盘和安装记录已保留")
			return
		}
		canRecover, loadErr := guestos.CanRecoverMacOSInstall(s.profile, install.ID)
		if loadErr != nil {
			s.recordInstallRecovery("核对原客机磁盘身份失败：" + loadErr.Error())
			core.AbortErrorCode(c, http.StatusConflict, "disk_identity_failed", "暂时无法核对原客机磁盘身份，请稍后重试；磁盘和安装记录已保留")
			return
		}
		if !canRecover {
			s.recordInstallRecovery("准备恢复入口被拒绝：原客机磁盘或机器标识尚未就绪")
			core.AbortErrorCode(c, http.StatusConflict, "disk_not_ready", "原客机磁盘或机器标识尚未就绪，暂时无法准备恢复入口；磁盘和安装记录已保留")
			return
		}
		s.Launch(c, "macos-install-recovery", func() error {
			if err := guestos.CreateMacOSInstallRecovery(s.profile, credential.Username, install.ID); err != nil {
				return err
			}
			cmd := exec.CommandContext(s.OperationContext(), s.exe, "guest-os", "macos", "stop")
			cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath)
			cmd.Stdout, cmd.Stderr = s.jobs.execution(), s.jobs.execution()
			return cmd.Run()
		})
		return
	}

	var input guestos.MacLoginRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	input.Password = ""
	switch input.Action {
	case "start":
		s.Launch(c, "macos-install-recovery", func() error {
			cmd := exec.CommandContext(s.OperationContext(), s.exe, "guest-os", "macos", "start")
			cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath)
			cmd.Stdout, cmd.Stderr = s.jobs.execution(), s.jobs.execution()
			return cmd.Run()
		})
		return
	case "resume":
		s.beginGuestInstallMode(c, GuestInstallRequest{System: guestos.MacOS}, true, recovery.User)
		return
	case "show-password":
		password, err := s.localSecrets.savedMacGuestPassword(s.profile, recovery.InstallationID)
		if err != nil || password == "" {
			core.AbortErrorCode(c, http.StatusConflict, "credential_unavailable", "客机凭据不可用，请核对安装记录")
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, MacLoginPasswordResponse{Password: password})
		return
	case "fill-password":
		password, err := s.localSecrets.savedMacGuestPassword(s.profile, recovery.InstallationID)
		if err != nil || password == "" {
			core.AbortErrorCode(c, http.StatusConflict, "credential_unavailable", "客机凭据不可用，请核对安装记录")
			return
		}
		input.Password = password
	case "open", "close", "frame", "click", "key", "scroll":
	default:
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_recovery_action", "恢复画面操作无效")
		return
	}
	input.Setup = true
	input.Maintenance = ""
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	var dial net.Dialer
	conn, err := dial.DialContext(ctx, "unix", filepath.Join(s.profile, "state", "lima", "mac", "cage-login.sock"))
	if err != nil {
		s.recordInstallRecovery("连接恢复画面失败：" + err.Error())
		core.AbortErrorCode(c, http.StatusConflict, "recovery_vm_not_started", "请先启动恢复客机")
		return
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	if err := json.NewEncoder(conn).Encode(input); err != nil {
		s.recordInstallRecovery(fmt.Sprintf("发送恢复画面请求失败：%v", err))
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "recovery_unresponsive", "恢复画面无法响应")
		return
	}
	var result guestos.MacLoginReply
	if err := json.NewDecoder(io.LimitReader(conn, 6<<20)).Decode(&result); err != nil {
		s.recordInstallRecovery(fmt.Sprintf("读取恢复画面响应失败：%v", err))
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "recovery_unresponsive", "恢复画面无法响应")
		return
	}
	if input.Action == "close" || result.Closed {
		s.mu.Lock()
		lease := s.macLoginLease
		matching := lease != nil && lease.request.Session == input.Session
		s.mu.Unlock()
		if matching && s.jobs.snapshot().Kind == "guest-install" {
			s.jobs.cancelRunning()
		}
	}
	lifetime := s.LifetimeContext()
	if input.Action == "open" && result.Session != "" {
		lease := &macLoginLease{
			request: guestos.MacLoginRequest{Action: "close", Session: result.Session, Setup: true},
			socket:  filepath.Join(s.profile, "state", "lima", "mac", "cage-login.sock"),
		}
		s.mu.Lock()
		previous := s.macLoginLease
		s.macLoginLease = lease
		lease.stopService = context.AfterFunc(lifetime, func() { s.revokeMacLogin(result.Session) })
		s.mu.Unlock()
		previous.stop()
	} else if input.Action == "close" || result.Closed {
		s.trackMacLogin(input, result)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}
