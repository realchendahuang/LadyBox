package env

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func windowsResourceMaximum() (int, int) {
	shareMemory, shareCPUs := cage.ResourceLimits()
	managerMemory, managerCPUs := guestos.WindowsVMResourceCeiling(host.MemGiB(), host.CPUs())
	return min(shareMemory, managerMemory), min(shareCPUs, managerCPUs)
}

func windowsAllocationLimits(allocation cage.ResourceAllocation, maxMemory, maxCPUs int) (int, int, error) {
	if maxMemory < 4 || maxCPUs < 2 {
		return 0, 0, errors.New("主机可分配的资源不足，Windows 11 客机至少需要 4 GiB 内存与 2 个逻辑核心")
	}
	if allocation.Automatic {
		return maxMemory, maxCPUs, nil
	}
	if allocation.MemoryGiB < 4 || allocation.MemoryGiB > maxMemory || allocation.CPUs < 2 || allocation.CPUs > maxCPUs {
		return 0, 0, fmt.Errorf("Windows 客机内存须为 4–%d GiB，CPU 须为 2–%d 个逻辑核心", maxMemory, maxCPUs)
	}
	return allocation.MemoryGiB, allocation.CPUs, nil
}

func (s *Service) configuredWindowsResources() (int, int, error) {
	allocation, err := cage.LoadResourceAllocation(s.configPath)
	if err != nil {
		return 0, 0, err
	}
	maxMemory, maxCPUs := windowsResourceMaximum()
	return windowsAllocationLimits(allocation, maxMemory, maxCPUs)
}

// WindowsResourceSample collects the live guest memory and CPU observation from a running Windows guest.
func (s *Service) WindowsResourceSample(ctx context.Context, state guestos.WindowsVMResourceState) (map[string]any, error) {
	return s.windowsResourceSample(ctx, state)
}

func (s *Service) windowsResourceSample(ctx context.Context, state guestos.WindowsVMResourceState) (map[string]any, error) {
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile, "resources")
	if err != nil {
		return nil, err
	}
	cmd.Stdin = bytes.NewBufferString("{\"action\":\"sample\"}\n")
	cmd.Stderr = io.Discard
	var buffer bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &buffer, Remaining: 16384}
	if err = cmd.Run(); err != nil {
		return nil, errors.New("Windows 客机资源观测尚未连接")
	}
	var observation map[string]any
	decoder := json.NewDecoder(&buffer)
	if decoder.Decode(&observation) != nil || decoder.Decode(new(any)) != io.EOF || observation["version"] != float64(1) || observation["cpus"] != float64(state.CPUs) {
		return nil, errors.New("Windows 客机资源观测与配置不一致")
	}
	guest, ok := observation["guest"].(map[string]any)
	if !ok {
		return nil, errors.New("Windows 客机内存观测无效")
	}
	total, tok := guest["total_bytes"].(float64)
	available, aok := guest["available_bytes"].(float64)
	if !tok || !aok || total < 2<<30 || available < 0 || available > total {
		return nil, errors.New("Windows 客机内存观测无效")
	}
	maximum := state.MemoryStartup
	if state.DynamicMemory {
		maximum = state.MemoryMaximum
	}
	observation["maximum_bytes"] = maximum
	observation["target_bytes"] = state.MemoryAssigned
	return observation, nil
}

func (s *Service) handleWindowsResourceStatus(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	state, err := guestos.WindowsVMResources(ctx, s.profile, 0, 0)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	allocation, err := cage.LoadResourceAllocation(s.configPath)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	maxMemory, maxCPUs := windowsResourceMaximum()
	memory, cpus, err := windowsAllocationLimits(allocation, maxMemory, maxCPUs)
	allocationError := ""
	if err != nil {
		allocationError = err.Error()
		if !allocation.Automatic {
			memory, cpus = allocation.MemoryGiB, allocation.CPUs
		}
	}
	maximum := state.MemoryStartup
	if state.DynamicMemory {
		maximum = state.MemoryMaximum
	}
	running := state.State == "Running"
	var observation map[string]any
	if running {
		if sample, sampleErr := s.windowsResourceSample(ctx, state); sampleErr == nil {
			observation = sample
		} else if allocationError == "" {
			allocationError = sampleErr.Error()
		}
	}
	dynamic := state.DynamicMemory
	verified := allocationError == ""
	var obsAny any
	if observation != nil {
		obsAny = observation
	}
	c.JSON(http.StatusOK, ResourceStatusResponse{
		Runtime:                 "hyperv",
		Running:                 running,
		Automatic:               allocation.Automatic,
		MemoryGiB:               memory,
		CPUs:                    cpus,
		MinMemoryGiB:            4,
		MinCPUs:                 2,
		MaxMemoryGiB:            maxMemory,
		MaxCPUs:                 maxCPUs,
		ResourceError:           allocationError,
		RecommendedMemoryBytes:  uint64(maxMemory) << 30,
		RecommendedCPUs:         maxCPUs,
		ConfiguredMemoryBytes:   int64(maximum),
		ConfiguredCPUs:          state.CPUs,
		DynamicMemory:           &dynamic,
		ResourcesVerified:       &verified,
		RestartRequired:         running && err == nil && !state.MatchesAllocation(memory, cpus),
		Observation:             obsAny,
		UnavailableObservations: []string{"oom_kills", "memory_stall_percent", "swap_total_bytes", "swap_free_bytes", "host_pressure"},
	})
}

func (s *Service) handleApplyWindowsResources(c *gin.Context) {
	var input ApplyResourcesRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if input.Allocation != nil {
		maxMemory, maxCPUs := windowsResourceMaximum()
		if _, _, err := windowsAllocationLimits(*input.Allocation, maxMemory, maxCPUs); err != nil {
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
		memory, cpus, err := s.configuredWindowsResources()
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(s.OperationContext(), 5*time.Minute)
		defer cancel()
		state, err := guestos.WindowsVMResources(ctx, s.profile, 0, 0)
		if err != nil {
			return err
		}
		if state.State == "Running" {
			if err = s.stopWindowsGuest(); err != nil {
				return err
			}
		}
		if _, err = guestos.WindowsVMResources(ctx, s.profile, memory, cpus); err != nil {
			return err
		}
		return s.startWindowsGuest()
	})
}
