package env

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"runtime"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// RecoverStorageRequest represents POST /api/environment/storage/recover.
type RecoverStorageRequest struct {
	Repair bool `json:"repair"`
}

// MoveStorageRequest represents POST /api/environment/storage.
type MoveStorageRequest struct {
	Directory string `json:"directory"`
	Previous  string `json:"previous"`
	Migrate   bool   `json:"migrate"`
}

// EnvironmentStorageResponse represents GET /api/environment/storage.
type EnvironmentStorageResponse struct {
	cage.StorageLocation
	SuggestedDirectory string                    `json:"suggested_directory,omitempty"`
	Recovery           *core.StorageRecoveryView `json:"recovery,omitempty"`
}

func (s *Service) registerStorageRoutes(api *openapi.Group) {
	api.GET("/environment/storage", openapi.Operation{
		OperationID: "getEnvironmentStorage",
		Summary:     "Get environment storage location or pending recovery state",
		Tags:        []string{"storage"},
		Response:    EnvironmentStorageResponse{},
	}, s.handleGetStorage)
	api.POST("/environment/storage", openapi.Operation{
		OperationID: "moveEnvironmentStorage",
		Summary:     "Configure or migrate environment storage directory",
		Tags:        []string{"storage"},
		Request:     MoveStorageRequest{},
		Response:    core.Job{},
	}, s.handlePostStorage)
	api.POST("/environment/storage/recover", openapi.Operation{
		OperationID: "recoverEnvironmentStorage",
		Summary:     "Recover or repair broken local VM storage",
		Tags:        []string{"storage"},
		Request:     RecoverStorageRequest{},
		Response:    core.Job{},
	}, s.handleRecoverStorage)
}

// LocalVMStorage reports whether this profile hosts its own local VM disk storage.
func (s *Service) LocalVMStorage() bool {
	return !s.clientOnly && !containerenv.Configured(s.profile)
}

func (s *Service) storageRecoveryStatusLocked() core.StorageRecoveryView {
	return core.StorageRecoveryView{
		Required:      s.storageRecoveryError != "",
		Error:         s.storageRecoveryError,
		RepairAllowed: s.storageRecoveryError != "" && s.windowsGuest != nil && runtime.GOOS == "windows",
	}
}

// StorageRecoveryStatus returns the current storage recovery requirement view.
func (s *Service) StorageRecoveryStatus() core.StorageRecoveryView {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.storageRecoveryStatusLocked()
}

// RequireStorageReady fails closed when local VM storage awaits recovery.
func (s *Service) RequireStorageReady() error {
	state := s.StorageRecoveryStatus()
	if state.Required {
		return fmt.Errorf("环境存储待恢复，请在设置中恢复后继续。%s", state.Error)
	}
	return nil
}

// FailStorageRecovery records a storage recovery failure, clears readiness, and emits logs/events.
func (s *Service) FailStorageRecovery(err error) error {
	s.mu.Lock()
	s.storageRecoveryError = err.Error()
	s.ready = false
	s.mu.Unlock()
	s.log.Error("environment storage recovery failed", slog.String("source", "storage"), slog.Any("error", err))
	s.publishDiagnostics("error", "storage", "environment storage recovery failed: "+err.Error())
	s.publishStatus()
	return err
}

func (s *Service) handleRecoverStorage(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "remote_storage_recovery", "请在虚拟机所在电脑上恢复环境存储")
		return
	}
	if !s.StorageRecoveryStatus().Required {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_unneeded", "当前环境存储无需恢复")
		return
	}
	var input RecoverStorageRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	s.Launch(c, "storage-recovery", func() error {
		if input.Repair {
			s.SetMessage("正在修复 Windows 系统助手，请完成系统授权…")
			kit, _ := s.nativeComponentKit()
			if err := guestos.RepairWindowsHostManager(s.OperationContext(), s.profile, kit, s.jobs.execution(), s.jobs.execution()); err != nil {
				return s.FailStorageRecovery(core.ExecutionFailure("修复 Windows 系统助手", err, s.jobs.snapshot().Log))
			}
		}
		s.SetMessage("正在恢复环境存储并检查数据位置…")
		if err := guestos.RecoverWindowsStorage(s.OperationContext(), s.profile); err != nil {
			return s.FailStorageRecovery(err)
		}
		if _, err := cage.GetStorageLocation(s.profile); err != nil {
			return s.FailStorageRecovery(err)
		}
		if s.windowsGuest != nil {
			binding, err := guestos.LoadWindowsProfile(s.profile)
			if err != nil {
				return s.FailStorageRecovery(err)
			}
			if binding == nil || binding.VMID != s.windowsGuest.VMID || binding.GUIUserSID != s.windowsGuest.GUIUserSID {
				return s.FailStorageRecovery(errors.New("Windows 客机绑定已改变，请重新打开原工作台后恢复"))
			}
		}
		if err := s.PrepareEnvironment(); err != nil {
			return s.FailStorageRecovery(err)
		}
		s.mu.Lock()
		s.storageRecoveryError = ""
		s.mu.Unlock()
		s.SetMessage("环境存储已恢复，可以启动环境")
		s.publishStatus()
		return nil
	})
}

func (s *Service) handleGetStorage(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "local_vm_required", "仅本机虚拟机支持调整存储位置")
		return
	}
	if recovery := s.StorageRecoveryStatus(); recovery.Required {
		c.JSON(http.StatusOK, EnvironmentStorageResponse{Recovery: &recovery})
		return
	}
	location, err := cage.GetStorageLocation(s.profile)
	if err != nil {
		if errors.Is(err, cage.ErrStorageRuntimeRecovery) {
			_ = s.FailStorageRecovery(err)
			recovery := s.StorageRecoveryStatus()
			c.JSON(http.StatusOK, EnvironmentStorageResponse{Recovery: &recovery})
			return
		}
		core.RequestError(c, s.log, err)
		return
	}
	suggested := ""
	if !location.Custom && !location.HasEnvironment {
		initialization, err := s.initializationState()
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		if initialization.Required && !initialization.Started && !initialization.Prepared {
			suggested = cage.InitialStorageDirectory(s.exe)
		}
	}
	c.JSON(http.StatusOK, EnvironmentStorageResponse{
		StorageLocation:    location,
		SuggestedDirectory: suggested,
	})
}

func (s *Service) handlePostStorage(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "local_vm_required", "仅本机虚拟机支持调整存储位置")
		return
	}
	var input MoveStorageRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	s.Launch(c, "storage", func() error {
		if err := guestos.RecoverWindowsStorage(s.OperationContext(), s.profile); err != nil {
			return s.FailStorageRecovery(err)
		}
		current, err := cage.GetStorageLocation(s.profile)
		if err != nil {
			return err
		}
		if current.Directory != input.Previous || current.HasEnvironment != input.Migrate {
			return errors.New("环境或存储位置已改变，请重新打开设置后再选择")
		}
		if err = cage.ValidateStorageTarget(s.profile, input.Directory); err != nil {
			if errors.Is(err, os.ErrPermission) {
				return errors.New("无法读取或写入所选存储目录，请在当前页面选择有权限的本地文件夹后重试，已有数据已保留")
			}
			return err
		}
		if err = s.validateStoragePlacement(input.Directory); err != nil {
			return err
		}
		if current.HasEnvironment {
			if err = s.StopEnvironment(); err != nil {
				return err
			}
		}
		s.SetMessage("正在检查环境存储…")
		var runtime cage.StorageRuntime
		if s.windowsGuest != nil {
			runtime = guestos.WindowsStorageRuntime(s.profile)
		}
		_, err = cage.MoveStorageWithRuntime(s.OperationContext(), s.profile, input.Directory, current, runtime, func(copied, total int64) {
			s.SetMessage(fmt.Sprintf("正在迁移环境数据 · %.1f / %.1f GiB", float64(copied)/(1<<30), float64(total)/(1<<30)))
		})
		if err != nil {
			if _, recoveryErr := cage.GetStorageLocation(s.profile); errors.Is(recoveryErr, cage.ErrStorageRuntimeRecovery) {
				return s.FailStorageRecovery(err)
			}
		}
		if errors.Is(err, os.ErrPermission) {
			return errors.New("无法写入所选存储目录。请在当前页面选择有写入权限的本地文件夹后重试，已有数据已保留")
		}
		return err
	})
}
