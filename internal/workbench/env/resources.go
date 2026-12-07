package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"

	"github.com/docker/go-units"
	"github.com/gin-gonic/gin"
	"go.yaml.in/yaml/v3"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// ResourceStatusResponse represents GET /api/environment/resources.
type ResourceStatusResponse struct {
	Running                bool   `json:"running"`
	Automatic              bool   `json:"automatic"`
	MemoryGiB              int    `json:"memory_gib,omitempty"`
	CPUs                   int    `json:"cpus,omitempty"`
	MaxMemoryGiB           int    `json:"max_memory_gib,omitempty"`
	MaxCPUs                int    `json:"max_cpus,omitempty"`
	RecommendedMemoryBytes uint64 `json:"recommended_memory_bytes"`
	RecommendedCPUs        int    `json:"recommended_cpus"`
	ConfiguredMemoryBytes  int64  `json:"configured_memory_bytes"`
	ConfiguredCPUs         int    `json:"configured_cpus"`
	ResourceError          string `json:"resource_error"`
	RestartRequired        bool   `json:"restart_required"`
	Observation            any    `json:"observation"`
}

// ApplyResourcesRequest represents POST /api/environment/resources.
type ApplyResourcesRequest struct {
	Allocation *cage.ResourceAllocation `json:"allocation"`
	Restart    bool                     `json:"restart,omitempty"`
}

func (s *Service) registerResourceRoutes(api *openapi.Group) {
	api.GET("/environment/resources", openapi.Operation{
		OperationID: "getEnvironmentResources",
		Summary:     "Get guest CPU, memory allocation, and live observation metrics",
		Tags:        []string{"resources"},
		Response:    ResourceStatusResponse{},
	}, s.handleResourceStatus)
	api.POST("/environment/resources", openapi.Operation{
		OperationID: "applyEnvironmentResources",
		Summary:     "Update saved resource allocation or restart guest to apply pending limits",
		Tags:        []string{"resources"},
		Request:     ApplyResourcesRequest{},
		Response:    core.Job{},
	}, s.handleApplyResources)
}

// InstanceDir returns the active guest runtime instance directory under profile state.
func (s *Service) InstanceDir() string {
	return filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, s.EnvironmentDir()))
}

func (s *Service) handleResourceStatus(c *gin.Context) {
	a, err := cage.LoadResourceAllocation(s.configPath)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	memory, cpus, err := a.Limits()
	allocationError := ""
	if err != nil {
		allocationError = err.Error()
		memory, cpus = a.MemoryGiB, a.CPUs
	}
	maxMemory, maxCPUs := cage.ResourceLimits()
	running := s.IsVMRunning()
	var maximum int64
	var configuredCPUs int
	if b, err := os.ReadFile(filepath.Join(s.InstanceDir(), "vz.json")); err == nil {
		var vzCfg struct {
			MemoryBytes int64 `json:"memory_bytes"`
			CPUs        int   `json:"cpus"`
		}
		if json.Unmarshal(b, &vzCfg) == nil {
			maximum = vzCfg.MemoryBytes
			configuredCPUs = vzCfg.CPUs
		}
	} else if b, err := os.ReadFile(filepath.Join(s.InstanceDir(), "lima.yaml")); err == nil {
		var configured struct {
			Memory string `yaml:"memory"`
			CPUs   int    `yaml:"cpus"`
		}
		if yaml.Unmarshal(b, &configured) == nil {
			maximum, _ = units.RAMInBytes(configured.Memory)
			configuredCPUs = configured.CPUs
		}
	}
	var observation *cage.ResourceStatus
	status, err := cage.ReadResourceStatus(s.InstanceDir())
	if running && err == nil {
		observation = &status
	}
	var obsAny any
	if observation != nil {
		obsAny = observation
	}
	c.JSON(http.StatusOK, ResourceStatusResponse{
		Running:                running,
		Automatic:              a.Automatic,
		MemoryGiB:              memory,
		CPUs:                   cpus,
		MaxMemoryGiB:           maxMemory,
		MaxCPUs:                maxCPUs,
		ResourceError:          allocationError,
		RecommendedMemoryBytes: uint64(cage.AutomaticMemoryGiB(maxMemory)) << 30,
		RecommendedCPUs:        maxCPUs,
		ConfiguredMemoryBytes:  maximum,
		ConfiguredCPUs:         configuredCPUs,
		RestartRequired:        running && maximum > 0 && configuredCPUs > 0 && (maximum != int64(memory)<<30 || configuredCPUs != cpus),
		Observation:            obsAny,
	})
}

func (s *Service) handleApplyResources(c *gin.Context) {
	var input ApplyResourcesRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if input.Allocation != nil {
		if _, _, err := input.Allocation.Limits(); err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		if !s.op.TryLock() {
			core.AbortErrorCode(c, http.StatusConflict, "job_busy", "另一个操作仍在进行，请稍候")
			return
		}
		err := core.WritePrivate(cage.ResourceAllocationPath(s.configPath), input.Allocation)
		s.op.Unlock()
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		if !input.Restart {
			c.JSON(http.StatusOK, OKResponse{OK: true})
			return
		}
	}
	s.Launch(c, "resources", func() error {
		allocation, err := cage.LoadResourceAllocation(s.configPath)
		if err != nil {
			return err
		}
		if _, _, err := allocation.Limits(); err != nil {
			return err
		}
		if s.IsVMRunning() {
			if err := s.StopEnvironment(); err != nil {
				return err
			}
		}
		if err := s.OperationContext().Err(); err != nil {
			return err
		}
		return s.StartEnvironment(false)
	})
}

func (s *Service) checkNetworkIfWanted() error {
	if s.deps.Safety == nil {
		return nil
	}
	return s.deps.Safety.CheckNetworkIfWanted()
}
