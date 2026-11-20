package env

import (
	"net/http"
	"os"
	"path/filepath"

	"github.com/docker/go-units"
	"github.com/gin-gonic/gin"
	"go.yaml.in/yaml/v3"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// ResourceStatusResponse represents GET /api/environment/resources across all guest runtimes.
type ResourceStatusResponse struct {
	Runtime                 string                           `json:"runtime,omitempty"`
	MemoryPolicy            string                           `json:"memory_policy,omitempty"`
	AutomaticReclaim        *bool                            `json:"automatic_reclaim,omitempty"`
	Running                 bool                             `json:"running"`
	Automatic               bool                             `json:"automatic"`
	MemoryGiB               int                              `json:"memory_gib,omitempty"`
	CPUs                    int                              `json:"cpus,omitempty"`
	MinMemoryGiB            int                              `json:"min_memory_gib,omitempty"`
	MinCPUs                 int                              `json:"min_cpus,omitempty"`
	MinimumRequirements     *vm.MacOSResourceRequirements    `json:"minimum_requirements,omitempty"`
	MaxMemoryGiB            int                              `json:"max_memory_gib,omitempty"`
	MaxCPUs                 int                              `json:"max_cpus,omitempty"`
	RecommendedMemoryBytes  uint64                           `json:"recommended_memory_bytes"`
	RecommendedCPUs         int                              `json:"recommended_cpus"`
	ConfiguredMemoryBytes   int64                            `json:"configured_memory_bytes"`
	ConfiguredCPUs          int                              `json:"configured_cpus"`
	DynamicMemory           *bool                            `json:"dynamic_memory,omitempty"`
	ResourcesVerified       *bool                            `json:"resources_verified,omitempty"`
	ResourceError           string                           `json:"resource_error"`
	PIDsLimit               int64                            `json:"pids_limit,omitempty"`
	RestartRequired         bool                             `json:"restart_required"`
	Observation             any                              `json:"observation"`
	UnavailableObservations []string                         `json:"unavailable_observations,omitempty"`
}

// ApplyResourcesRequest represents POST /api/environment/resources.
type ApplyResourcesRequest struct {
	Allocation *cage.ResourceAllocation `json:"allocation"`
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
	if s.windowsGuest != nil {
		// The profile owns storage paths, while the server retains the bound
		// VM/user identity across a migration. Relay calls load this file too.
		if current, err := guestos.LoadWindowsProfile(s.profile); err == nil && current != nil && current.VMID == s.windowsGuest.VMID && current.GUIUserSID == s.windowsGuest.GUIUserSID {
			return current.InstanceDirectory
		}
		return s.windowsGuest.InstanceDirectory
	}
	if s.macosGuest != nil {
		return filepath.Join(s.profile, "state", "lima", s.macosGuest.Instance)
	}
	if containerenv.Configured(s.profile) {
		return filepath.Join(s.profile, "state", "container", "environment")
	}
	return filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, s.EnvironmentDir()))
}

func (s *Service) handleResourceStatus(c *gin.Context) {
	if s.windowsGuest != nil {
		s.handleWindowsResourceStatus(c)
		return
	}
	if s.macosGuest != nil {
		s.handleMacOSResourceStatus(c)
		return
	}
	if containerenv.Configured(s.profile) {
		environment, err := containerenv.Load(s.profile)
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		state, err := environment.State(c.Request.Context())
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
		config := environment.Config()
		verified := state.ResourcesVerified
		c.JSON(http.StatusOK, ResourceStatusResponse{
			Running:                state.Running,
			Automatic:              false,
			Runtime:                "container",
			RecommendedMemoryBytes: uint64(config.MemoryBytes),
			RecommendedCPUs:        config.CPUs,
			ConfiguredMemoryBytes:  state.MemoryBytes,
			ConfiguredCPUs:         state.CPUs,
			ResourcesVerified:      &verified,
			ResourceError:          state.ResourceError,
			PIDsLimit:              state.PIDs,
			RestartRequired:        false,
			Observation:            nil,
		})
		return
	}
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
	var configured struct {
		Memory string `yaml:"memory"`
		CPUs   int    `yaml:"cpus"`
	}
	if b, err := os.ReadFile(filepath.Join(s.InstanceDir(), "lima.yaml")); err == nil {
		_ = yaml.Unmarshal(b, &configured)
	}
	maximum, _ := units.RAMInBytes(configured.Memory)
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
		ConfiguredCPUs:         configured.CPUs,
		RestartRequired:        running && (maximum != int64(memory)<<30 || configured.CPUs != cpus || observation == nil),
		Observation:            obsAny,
	})
}

func (s *Service) handleApplyResources(c *gin.Context) {
	if s.windowsGuest != nil {
		s.handleApplyWindowsResources(c)
		return
	}
	var input ApplyResourcesRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if containerenv.Configured(s.profile) {
		core.AbortErrorCode(c, http.StatusBadRequest, "container_resources_managed", "容器资源由服务器部署配置管理")
		return
	}
	if input.Allocation != nil {
		if _, _, err := s.resourceAllocationLimits(*input.Allocation); err != nil {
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
		c.JSON(http.StatusOK, OKResponse{OK: true})
		return
	}
	s.Launch(c, "resources", func() error {
		allocation, err := cage.LoadResourceAllocation(s.configPath)
		if err != nil {
			return err
		}
		if _, _, err := s.resourceAllocationLimits(allocation); err != nil {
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
