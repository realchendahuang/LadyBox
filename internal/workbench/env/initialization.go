package env

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

type initializationRecord struct {
	Version   int  `json:"version"`
	Completed bool `json:"completed"`
	Started   bool `json:"started,omitempty"`
}

// InitializationView represents GET /api/environment/initialization.
type InitializationView struct {
	Required        bool   `json:"required"`
	Started         bool   `json:"started"`
	Tracked         bool   `json:"tracked"`
	Prepared        bool   `json:"prepared"`
	InitialMacSetup bool   `json:"initial_mac_setup,omitempty"`
	GuestSystem     string `json:"guest_system,omitempty"`
}

// InitializationActionRequest represents POST /api/environment/initialization.
type InitializationActionRequest struct {
	Action string `json:"action"`
}

// InitializationActionResponse represents the response to POST /api/environment/initialization.
type InitializationActionResponse struct {
	Completed bool `json:"completed"`
}

func (s *Service) registerInitializationRoutes(api *openapi.Group) {
	api.GET("/environment/initialization", openapi.Operation{
		OperationID: "getInitialization",
		Summary:     "Get first-run environment initialization state",
		Tags:        []string{"initialization"},
		Response:    InitializationView{},
	}, s.handleGetInitialization)
	api.POST("/environment/initialization", openapi.Operation{
		OperationID: "postInitialization",
		Summary:     "Advance or complete first-run environment initialization",
		Tags:        []string{"initialization"},
		Request:     InitializationActionRequest{},
		Response:    InitializationActionResponse{},
	}, s.handlePostInitialization)
}

func (s *Service) initializationNativeSystem() string {
	switch {
	case s.macosGuest != nil:
		return guestos.MacOS
	case s.windowsGuest != nil && s.windowsGuest.Remote():
		return "windows-remote"
	case s.windowsGuest != nil:
		return guestos.Windows11
	default:
		return ""
	}
}

func (s *Service) initializationState() (InitializationView, error) {
	if !s.LocalVMStorage() || s.StorageRecoveryStatus().Required {
		return InitializationView{}, nil
	}
	guestSystem := s.initializationNativeSystem()
	data, err := os.ReadFile(filepath.Join(s.profile, "initialization.json"))
	if err == nil {
		var record initializationRecord
		if json.Unmarshal(data, &record) != nil || record.Version != 1 {
			return InitializationView{}, errors.New("初始化记录无法读取，请保留现有数据并导出诊断包")
		}
		pending, err := guestos.LoadInstallation(s.profile)
		if err != nil {
			return InitializationView{}, err
		}
		unboundMac := pending != nil && pending.System == guestos.MacOS && s.macosGuest == nil
		return InitializationView{
			Required:        !record.Completed || s.MacSetupPending() || unboundMac,
			Started:         record.Started || unboundMac,
			Tracked:         true,
			Prepared:        s.environmentPrepared(),
			InitialMacSetup: s.MacSetupPending(),
			GuestSystem:     guestSystem,
		}, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return InitializationView{}, err
	}
	// Existing installations predate this screen. A directory or partial disk
	// alone is not proof of a completed Linux installation.
	pending, err := guestos.LoadInstallation(s.profile)
	if err != nil {
		return InitializationView{}, err
	}
	if s.macosGuest != nil || s.windowsGuest != nil {
		return InitializationView{
			Required:        s.MacSetupPending(),
			InitialMacSetup: s.MacSetupPending(),
			GuestSystem:     guestSystem,
		}, nil
	}
	return InitializationView{
		Required: pending != nil || !s.environmentPrepared(),
		Started:  pending != nil,
	}, nil
}

func (s *Service) finishInitialization() error {
	if s.MacSetupPending() {
		return errors.New("请先完成客机的系统权限确认")
	}
	gate := s.safetySnapshot().Gate
	s.mu.Lock()
	ready := s.ready
	s.mu.Unlock()
	if !ready || !s.IsVMRunning() {
		return errors.New("客机尚未就绪，请继续安装并完成启动检查")
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	if err := cfg.RequireManagedProxy(s.profile); err != nil {
		return err
	}
	if gate == nil || gate.Mode != cage.GateOpen || !gate.PolicyVerified || gate.Fault || gate.Report == nil || !gate.Until.After(time.Now()) || gate.Configuration != cfg.Fingerprint() || gate.Report.Authorizes(gate.RunID, cfg.Fingerprint(), time.Now()) != nil {
		return errors.New("环境网络检查尚未通过，请在初始化界面重新检查")
	}
	return core.WritePrivate(filepath.Join(s.profile, "initialization.json"), initializationRecord{Version: 1, Completed: true})
}

func (s *Service) handleGetInitialization(c *gin.Context) {
	state, err := s.initializationState()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, state)
}

func (s *Service) handlePostInitialization(c *gin.Context) {
	if !s.hasTrustedView(c) || !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 Cage 窗口完成初始化")
		return
	}
	var input InitializationActionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !s.op.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "operation_busy", "环境操作仍在进行，请等待完成后继续")
		return
	}
	defer s.op.Unlock()
	if s.Busy() {
		core.AbortErrorCode(c, http.StatusConflict, "operation_busy", "环境操作仍在进行，请等待完成后继续")
		return
	}
	state, err := s.initializationState()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	switch input.Action {
	case "begin":
		if state.Required {
			err = core.WritePrivate(filepath.Join(s.profile, "initialization.json"), initializationRecord{Version: 1, Started: state.Started})
		}
	case "install":
		if state.Required {
			err = core.WritePrivate(filepath.Join(s.profile, "initialization.json"), initializationRecord{Version: 1, Started: true})
		}
	case "complete":
		err = s.finishInitialization()
	default:
		err = errors.New("未知的初始化操作")
	}
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, InitializationActionResponse{Completed: input.Action == "complete" || !state.Required})
}
