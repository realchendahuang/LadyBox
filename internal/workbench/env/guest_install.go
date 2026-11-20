package env

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/hostimage"
	"github.com/sylvinus/agent-vm/internal/hostproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// GuestInstallRequest represents POST /api/start payloads for guest selection/installation.
type GuestInstallRequest struct {
	GuestProfile *guestprofile.Options `json:"guest_profile,omitempty"`
	EditorTerms  bool                  `json:"editor_terms"`
	System       string                `json:"guest_system"`
	Media        string                `json:"media"`
	SHA256       string                `json:"sha256"`
	CloneKey     string                `json:"clone_key,omitempty"`
}

// GuestInstallView represents GET /api/environment/guest-systems.
type GuestInstallView struct {
	LinuxSystems  []string              `json:"linux_systems,omitempty"`
	HostMatchOnly bool                  `json:"host_match_only,omitempty"`
	Reselect      bool                  `json:"reselect,omitempty"`
	System        string                `json:"system,omitempty"`
	Available     bool                  `json:"available"`
	Reason        string                `json:"reason,omitempty"`
	Fresh         bool                  `json:"fresh"`
	Pending       *guestos.Installation `json:"pending,omitempty"`
	Activate      bool                  `json:"activate,omitempty"`
}

// ClearGuestInstallRequest represents DELETE /api/environment/guest-systems.
type ClearGuestInstallRequest struct {
	ID uuid.UUID `json:"id"`
}

// ClearedResponse acknowledges deletion of an unstarted installation selection.
type ClearedResponse struct {
	Cleared bool `json:"cleared"`
}

// HandoffAckResponse describes controller shutdown handoff acknowledgement.
type HandoffAckResponse struct {
	Stopping bool `json:"stopping"`
}

func (s *Service) registerGuestInstallRoutes(api *openapi.Group) {
	api.GET("/environment/guest-systems", openapi.Operation{
		OperationID: "getGuestSystems",
		Summary:     "List available and pending guest OS installation targets",
		Tags:        []string{"guest-install"},
		Response:    GuestInstallView{},
	}, s.handleGetGuestSystems)
	api.DELETE("/environment/guest-systems", openapi.Operation{
		OperationID: "clearGuestSystem",
		Summary:     "Clear an unstarted guest OS installation selection",
		Tags:        []string{"guest-install"},
		Request:     ClearGuestInstallRequest{},
		Response:    ClearedResponse{},
	}, s.handleDeleteGuestSystems)
	api.POST("/environment/guest-systems/activate", openapi.Operation{
		OperationID: "activateGuestSystem",
		Summary:     "Hand off controller to activate a newly installed native guest VM",
		Tags:        []string{"guest-install"},
		Response:    HandoffAckResponse{},
	}, s.handleActivateGuestSystem)
}

func (s *Service) guestInstallView() (GuestInstallView, error) {
	v := GuestInstallView{}
	if !s.LocalVMStorage() || s.macosGuest != nil || s.windowsGuest != nil {
		return v, nil
	}
	pending, err := guestos.LoadInstallation(s.profile)
	if err != nil {
		return v, err
	}
	loc, err := cage.GetStorageLocation(s.profile)
	if err != nil {
		return v, err
	}
	v.Fresh = !loc.HasEnvironment
	v.Pending = pending
	if !v.Fresh && pending == nil {
		return v, nil
	}
	v.LinuxSystems = linuxGuestSystems(runtime.GOOS, runtime.GOARCH)
	switch {
	case runtime.GOOS == "darwin" && (runtime.GOARCH == "arm64" || runtime.GOARCH == "amd64"):
		v.System = guestos.MacOS
		v.HostMatchOnly = runtime.GOARCH == "amd64"
	case runtime.GOOS == "windows" && runtime.GOARCH == "amd64":
		v.System = guestos.Windows11
	case runtime.GOOS == "linux" && runtime.GOARCH == "amd64":
		identity, hostErr := hostimage.Host(context.Background())
		if hostErr != nil {
			v.Reason = hostErr.Error()
		} else {
			v.System = identity.System
		}
	default:
		return v, nil
	}
	if pending != nil {
		v.Reselect, err = guestos.UnstartedInstallation(s.profile, *pending)
		if err != nil {
			return v, err
		}
		catalog := pending.SourceKind == guestos.LinuxImageSource && canInstallCatalogLinux(pending.System) && pending.Source.Host.Arch == runtime.GOARCH
		if !catalog && pending.System != v.System {
			return v, errors.New("客户机安装记录与这台宿主不匹配")
		}
		if pending.SourceKind == guestos.LinuxImageSource && !catalog {
			return v, errors.New("客户机镜像架构与这台主机不匹配，请恢复原主机环境")
		}
		mac, err := guestos.LoadMacOSProfile(s.profile)
		if err != nil {
			return v, err
		}
		win, err := guestos.LoadWindowsProfile(s.profile)
		if err != nil {
			return v, err
		}
		v.Activate = (pending.System == guestos.MacOS && mac != nil) || (pending.System == guestos.Windows11 && win != nil)
		if pending.System == guestos.Windows11 && win != nil {
			cleanup, err := guestos.WindowsCloneCleanupPending(s.profile)
			if err != nil {
				return v, err
			}
			v.Activate = !cleanup
		}
	}
	if v.System == "" {
		return v, nil
	}
	if !hostimage.IsLinux(v.System) && !guestos.HasNativeWorkbenchKit(s.exe, v.System) {
		v.Reason = "此构建缺少原生客户机安装组件"
		return v, nil
	}
	v.Available = true
	return v, nil
}

func (s *Service) guestInstallPreflight(c *gin.Context) (GuestInstallView, bool) {
	if !s.hasTrustedView(c) || !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 Cage 窗口选择客户机系统")
		return GuestInstallView{}, false
	}
	v, err := s.guestInstallView()
	if err != nil {
		core.RequestError(c, s.log, err)
		return GuestInstallView{}, false
	}
	return v, true
}

func (s *Service) handleGetGuestSystems(c *gin.Context) {
	v, ok := s.guestInstallPreflight(c)
	if !ok {
		return
	}
	if v.System == guestos.Windows11 && v.Available && v.Pending == nil {
		check := guestos.Inspect(c.Request.Context())
		if !check.HostCheckPassed {
			v.Available = false
			v.Reason = check.Detail
		}
	}
	c.JSON(http.StatusOK, v)
}

func (s *Service) handleDeleteGuestSystems(c *gin.Context) {
	v, ok := s.guestInstallPreflight(c)
	if !ok {
		return
	}
	var body ClearGuestInstallRequest
	if !core.ReadJSON(c, &body) {
		return
	}
	if !v.Reselect || s.Busy() || !s.op.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "install_in_progress", "安装任务或磁盘已存在，请继续原安装")
		return
	}
	defer s.op.Unlock()
	if err := guestos.ClearUnstartedInstallation(s.profile, body.ID); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, ClearedResponse{Cleared: true})
}

func (s *Service) handleActivateGuestSystem(c *gin.Context) {
	v, ok := s.guestInstallPreflight(c)
	if !ok {
		return
	}
	if !v.Activate || !s.op.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "install_not_ready", "客户机尚未完成安装")
		return
	}
	if v.Pending != nil && v.Pending.System == guestos.Windows11 {
		owner, err := s.installedWindowsVMOwner(*v.Pending)
		if err != nil {
			s.op.Unlock()
			core.RequestError(c, s.log, err)
			return
		}
		s.HandoffWithVMOwnerLocked(c, owner)
		return
	}
	s.HandoffLocked(c)
}

func (s *Service) installedWindowsVMOwner(install guestos.Installation) (string, error) {
	binding, err := guestos.LoadWindowsProfile(s.profile)
	if err != nil || binding == nil || install.System != guestos.Windows11 || install.ID == uuid.Nil {
		return "", errors.New("Windows 安装绑定尚未确认，请继续原安装；原磁盘和账户已保留")
	}
	state, err := cage.StoragePhysicalPath(filepath.Join(s.profile, "state"))
	if err != nil {
		return "", err
	}
	expected := filepath.Join(state, "windows-"+strings.ReplaceAll(install.ID.String(), "-", ""))
	receipt, err := os.ReadFile(filepath.Join(s.profile, "windows-install-vm.txt"))
	id, parseErr := uuid.Parse(strings.TrimSpace(string(receipt)))
	if err != nil || parseErr != nil || id != binding.VMID || !strings.EqualFold(filepath.Clean(binding.InstanceDirectory), filepath.Clean(expected)) {
		return "", errors.New("Windows 安装记录与原客机不匹配，请核对原环境；现有数据已保留")
	}
	return "windows/" + binding.VMID.String() + "/Running", nil
}

func (s *Service) resumePendingMacOSInstall(c *gin.Context, id uuid.UUID) {
	recovery, err := guestos.LoadMacOSInstallRecovery(s.profile)
	if err != nil {
		detail := "继续原安装被拒绝，恢复入口身份校验未通过：" + err.Error()
		_ = s.store().Record("warn", "macos-install-recovery", detail)
		s.log.Warn("macos install recovery validation failed", slog.String("source", "macos-install-recovery"), slog.String("detail", detail))
		core.AbortErrorCode(c, http.StatusConflict, "recovery_verification_failed", "暂时无法确认安装恢复入口，请稍后重试；原磁盘和安装记录已保留")
		return
	}
	if recovery == nil || recovery.InstallationID != id {
		core.AbortErrorCode(c, http.StatusConflict, "recovery_entry_required", "请先准备与原客机身份匹配的恢复入口")
		return
	}
	if !s.hasTrustedView(c) || s.macosGuest != nil || s.windowsGuest != nil || !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 Cage 窗口恢复原 macOS 安装")
		return
	}
	s.beginGuestInstallMode(c, GuestInstallRequest{System: guestos.MacOS}, true, recovery.User)
}

func (s *Service) beginGuestInstall(c *gin.Context, in GuestInstallRequest) {
	s.beginGuestInstallMode(c, in, false, "")
}

func guestInstallFailureMessage(system string, err error) error {
	next := "请在初始化页打开“操作详情”查看失败记录后点击「继续安装」；仍失败时在“日志与诊断”导出诊断包排查。"
	if system == guestos.MacOS {
		next = "请在初始化页打开“操作详情”查看失败记录后点击「继续安装」；只有页面出现“恢复 macOS 组件安装”提示时才需要打开恢复画面完成授权，其余失败可在“日志与诊断”导出诊断包排查。"
	}
	return fmt.Errorf("客户机安装未完成，已保留安装进度和文件。%s失败原因：%w", next, err)
}

func (s *Service) beginGuestInstallMode(c *gin.Context, in GuestInstallRequest, guiAuthorize bool, recoveryUser string) {
	v, err := s.guestInstallView()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	catalog := canInstallCatalogLinux(in.System) && in.CloneKey == ""
	if v.Pending != nil {
		catalog = v.Pending.SourceKind == guestos.LinuxImageSource
	}
	if (!catalog && (!v.Available || v.System != in.System)) || !s.hasTrustedView(c) || (!v.Fresh && v.Pending == nil) || v.Activate {
		core.AbortErrorCode(c, http.StatusConflict, "install_unavailable", "当前环境无法安装所选客户机系统")
		return
	}
	if v.HostMatchOnly && in.System == v.System && v.Pending == nil && in.CloneKey == "" {
		core.RequestError(c, s.log, errors.New("Intel Mac 请通过「自动匹配本机系统版本」选择 Apple 完整安装包"))
		return
	}
	install := guestos.Installation{Version: 1, System: in.System, Media: in.Media, SHA256: strings.ToLower(in.SHA256), ID: uuid.New(), EditorTerms: in.EditorTerms}
	if v.Pending != nil {
		if v.Pending.System != in.System || (in.Media != "" && in.Media != v.Pending.Media) || (in.SHA256 != "" && !strings.EqualFold(in.SHA256, v.Pending.SHA256)) {
			core.AbortErrorCode(c, http.StatusConflict, "install_source_mismatch", "必须使用原先选择的系统和安装介质继续安装")
			return
		}
		install = *v.Pending
	} else if in.CloneKey != "" {
		plan, planErr := s.hostClonePlan(c.Request.Context())
		if planErr != nil {
			core.RequestError(c, s.log, planErr)
			return
		}
		if plan.Key() != in.CloneKey || plan.Host.System != in.System {
			core.RequestError(c, s.log, errors.New("本机版本或系统镜像信息已变化，请重新检测并匹配"))
			return
		}
		install.Source = plan
	} else if catalog {
		if in.Media != "" || in.SHA256 != "" || in.EditorTerms {
			core.RequestError(c, s.log, errors.New("Ubuntu 使用 Cage 校验过的官方镜像，无需另选安装介质"))
			return
		}
		plan, err := linuxGuestImagePlan(c.Request.Context(), s.profile, in.System, runtime.GOARCH)
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		install.Source, install.SourceKind = plan, guestos.LinuxImageSource
	}
	if err := install.Validate(); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	s.Launch(c, "guest-install", func() error {
		s.jobs.execution().setSetupProgress(&SetupProgress{Phase: "image", System: install.System, Label: "正在准备 " + guestProgressName(install.System) + " 安装材料"})
		cfg, err := core.LoadConfig(s.configPath)
		if err != nil {
			return err
		}
		if err := cfg.RequireManagedProxy(s.profile); err != nil {
			return err
		}
		lease, loc, err := cage.AcquireStorageUse(s.profile)
		if err != nil {
			return err
		}
		defer lease.Close()
		current, err := guestos.LoadInstallation(s.profile)
		if err != nil {
			return err
		}
		if current == nil && loc.HasEnvironment || current != nil && *current != install {
			return errors.New("已有其他环境或安装任务，请重新打开安装页面")
		}
		if install.Media != "" {
			f, err := os.Stat(install.Media)
			if err != nil || !f.Mode().IsRegular() {
				return errors.New("原安装镜像不可读，请恢复其原路径后重试")
			}
		}
		if install.System == guestos.Windows11 {
			check := guestos.Inspect(s.OperationContext())
			if !check.HostCheckPassed {
				return errors.New(check.Detail)
			}
		}
		if err := s.prepareGuestProfile(in.GuestProfile, in.System); err != nil {
			return err
		}
		if err := guestos.SaveInstallation(s.profile, install); err != nil {
			return err
		}
		if install.Source.Host.System != "" {
			cache := filepath.Join(s.profile, "state", "guest-media", install.System)
			unstarted, err := guestos.UnstartedInstallation(s.profile, install)
			if err != nil {
				return err
			}
			minimumGiB := hostCloneSystemReserve(install.Source)
			if !unstarted {
				minimumGiB = 0
			}
			minimumGiB += int((install.Source.RemainingBytes(cache) + (1 << 30) - 1) / (1 << 30))
			if available, ok := host.FreeGiB(cache); ok && available < minimumGiB {
				return fmt.Errorf("创建所选系统至少需要 %d GiB 可用空间，当前有 %d GiB，请在存储设置中选择空间充足的位置", minimumGiB, available)
			}
			s.SetMessage("正在准备 " + guestProgressName(install.System) + " 官方系统镜像…")
			transport := hostproxy.NewTransport()
			defer transport.CloseIdleConnections()
			prepared, prepareErr := hostimage.Prepare(s.OperationContext(), cache, install.Source, s.jobs.execution(), transport)
			if prepareErr != nil {
				return prepareErr
			}
			install.Source, install.Media = prepared, prepared.Path
			install.SHA256 = strings.TrimPrefix(prepared.Digest, "sha256:")
			if err := guestos.RecordPreparedMedia(s.profile, install.ID, prepared); err != nil {
				return err
			}
		}
		var credential macGuestCredential
		if install.System == guestos.MacOS {
			saved, err := s.localSecrets.savedMacGuestPassword(s.profile, install.ID)
			if err != nil {
				return err
			}
			unstarted, err := guestos.UnstartedInstallation(s.profile, install)
			if err != nil {
				return err
			}
			if saved == "" && !unstarted {
				return errors.New("客机安装凭据缺失，原磁盘和安装记录已保留")
			}
			credential, err = s.localSecrets.ensureMacGuestCredentials(s.profile, install.ID)
			if err != nil {
				return err
			}
			if guiAuthorize {
				recovery, err := guestos.LoadMacOSInstallRecovery(s.profile)
				if err != nil {
					_ = s.store().Record("warn", "guest-install", "恢复入口身份校验未通过："+err.Error())
					return errors.New("暂时无法核对原安装恢复入口，请稍后重试；原磁盘和安装记录已保留")
				}
				if recovery == nil || recovery.InstallationID != install.ID || recovery.User != credential.Username || recovery.User != recoveryUser {
					_ = s.store().Record("warn", "guest-install", fmt.Sprintf("恢复入口与本次安装身份不一致 record_present=%t installation_match=%t user_match=%t",
						recovery != nil, recovery != nil && recovery.InstallationID == install.ID, recovery != nil && recovery.User == credential.Username && recovery.User == recoveryUser))
					return errors.New("恢复入口与原安装身份不一致，请在初始化页重新准备恢复入口；原磁盘和安装记录已保留")
				}
			}
		}
		if err := s.PrepareEnvironment(); err != nil {
			return err
		}
		if hostimage.IsLinux(install.System) {
			if err := hostimage.WriteLinuxTemplate(filepath.Join(s.profile, "state"), install.Source); err != nil {
				return err
			}
			if err := s.StartEnvironment(true); err != nil {
				return err
			}
			return guestos.FinishLinuxInstallation(s.profile, install.ID)
		}
		s.SetMessage("正在安装所选客户机系统…")
		s.jobs.execution().setSetupProgress(&SetupProgress{Phase: "packages", System: install.System, Label: "正在安装 " + guestProgressName(install.System) + " 系统"})
		var cmd *exec.Cmd
		if install.System == guestos.MacOS {
			cmd = exec.CommandContext(s.OperationContext(), s.exe, "guest-os", "macos", "install")
			cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath, "CAGE_MACOS_ACCOUNT="+credential.Username)
			if guiAuthorize {
				cmd.Env = append(cmd.Env, "CAGE_MACOS_GUI_AUTHORIZE=1")
			}
			cmd.Stdin = strings.NewReader(credential.Password)
		} else {
			cmd, err = guestos.WindowsInstallCommand(s.OperationContext(), s.profile, filepath.Join(filepath.Dir(s.exe), "guest-os"), install)
			if err != nil {
				return err
			}
		}
		cmd.Stdout = s.jobs.execution()
		cmd.Stderr = s.jobs.execution()
		if err := cmd.Run(); err != nil {
			return guestInstallFailureMessage(install.System, err)
		}
		return nil
	})
}
