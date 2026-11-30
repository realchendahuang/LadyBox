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
	Required bool `json:"required"`
	Started  bool `json:"started"`
	Tracked  bool `json:"tracked"`
	Prepared bool `json:"prepared"`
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

func (s *Service) initializationState() (InitializationView, error) {
	if !s.LocalVMStorage() || s.StorageRecoveryStatus().Required {
		return InitializationView{}, nil
	}
	path := filepath.Join(s.profile, "initialization.json")
	data, err := os.ReadFile(path)
	if err == nil {
		if cage.IsEmptyJSON(data) {
			if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
				return InitializationView{}, qErr
			}
			return InitializationView{
				Required: !s.environmentPrepared(),
			}, nil
		}
		var record initializationRecord
		if unmarshalErr := json.Unmarshal(data, &record); unmarshalErr != nil {
			if cage.IsCorruptJSON(unmarshalErr) {
				if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
					return InitializationView{}, qErr
				}
				return InitializationView{
					Required: !s.environmentPrepared(),
				}, nil
			}
			return InitializationView{}, errors.New("初始化记录无法读取，请保留现有数据并导出诊断包")
		}
		if record.Version != 1 {
			return InitializationView{}, errors.New("初始化记录无法读取，请保留现有数据并导出诊断包")
		}
		return InitializationView{
			Required: !record.Completed,
			Started:  record.Started,
			Tracked:  true,
			Prepared: s.environmentPrepared(),
		}, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return InitializationView{}, err
	}
	return InitializationView{
		Required: !s.environmentPrepared(),
	}, nil
}

func (s *Service) finishInitialization() error {
	gate := s.safetySnapshot().Gate
	s.mu.Lock()
	ready := s.ready
	s.mu.Unlock()
	if !ready || !s.IsVMRunning() {
		return errors.New("隔离环境尚未就绪，请继续安装并完成启动检查")
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	if cfg.RequireManagedProxy(s.profile) != nil {
		// Offline / local custom provider mode: allow completing initialization once
		// the guest is running/ready and the egress gate is fail-closed without fault.
		if gate != nil && gate.Fault {
			return errors.New("隔离环境网络状态存在异常，请先排查后完成初始化")
		}
		if gate != nil && gate.Mode == cage.GateOpen {
			return errors.New("未配置托管代理时外网应保持关闭，请重新核验隔离状态")
		}
		return core.WritePrivate(filepath.Join(s.profile, "initialization.json"), initializationRecord{Version: 1, Completed: true})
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
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 LadyBox 窗口完成初始化")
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
