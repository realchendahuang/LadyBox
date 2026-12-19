package proxy

import (
	"context"
	"log/slog"
	"path/filepath"
	"reflect"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var (
	physicalProxyInterface   = managedproxy.PhysicalInterface
	physicalProxyUplink      func(context.Context) (managedproxy.UplinkSnapshot, error)
	closeAllProxyConnections = managedproxy.CloseAllConnections
)

func resolvePhysicalProxyUplink(ctx context.Context) (managedproxy.UplinkSnapshot, error) {
	if physicalProxyUplink != nil {
		return physicalProxyUplink(ctx)
	}
	// Preserve backward compatibility with tests that override physicalProxyInterface directly.
	if reflect.ValueOf(physicalProxyInterface).Pointer() != reflect.ValueOf(managedproxy.PhysicalInterface).Pointer() {
		name, err := physicalProxyInterface(ctx)
		if err != nil {
			return managedproxy.UplinkSnapshot{}, err
		}
		return managedproxy.UplinkSnapshot{Name: name}, nil
	}
	return managedproxy.PhysicalUplink(ctx)
}

// PhysicalProxyInterface returns the active host physical uplink interface name.
func (s *Service) PhysicalProxyInterface(ctx context.Context) (string, error) {
	snap, err := resolvePhysicalProxyUplink(ctx)
	if err != nil {
		return "", err
	}
	return snap.Name, nil
}

// MonitorProxyInterface checks for host uplink interface, IPv4, or gateway changes
// (including same-en0 Wi-Fi/hotspot/office transitions), closes the egress gate,
// flushes active Mihomo proxy tunnels, and schedules a background proxy rebind job.
// The lifecycle lock is held by monitorNetwork. Schedule a regular job so a
// user stop can cancel recovery and pause can still revoke the gate immediately.
func (s *Service) MonitorProxyInterface() {
	if s.deps.Jobs != nil && s.deps.Jobs.Busy() {
		return
	}
	profile := s.profile()
	configPath := s.configPath()
	cfg, err := core.LoadConfig(configPath)
	if err != nil || cfg.RequireManagedProxy(profile) != nil {
		return
	}
	snap, err := resolvePhysicalProxyUplink(s.lifetimeContext())
	if err != nil {
		_ = s.CloseProxyGate(err.Error())
		_ = closeAllProxyConnections(s.lifetimeContext(), profile)
		if s.deps.Safety != nil {
			if hr, ok := s.deps.Safety.(core.HardRevokeController); ok {
				hr.ClearHardRevoke()
			}
			s.deps.Safety.SetMonitorError(err.Error())
		}
		s.setNetworkLost(true)
		return
	}
	name := snap.Name
	lost := s.IsNetworkLost()
	bound, err := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(profile), "config.yaml"))
	if err != nil {
		return
	}

	s.mu.Lock()
	prev := s.lastUplink
	if prev.Name == "" && bound == name && !lost {
		s.lastUplink = snap
		s.mu.Unlock()
		return
	}
	uplinkChanged := prev.Name != "" && !prev.Equal(snap)
	s.mu.Unlock()

	if bound == name && !lost && !uplinkChanged {
		return
	}
	// Revoke the previous report before the asynchronous recovery can start.
	reason := "物理网卡已变化，正在重新绑定代理并检查出口"
	if bound == name && uplinkChanged {
		reason = "宿主机上行网络已切换（IP/网关变化），正在重置代理连接并重新检查出口"
	}
	if err := s.CloseProxyGate(reason); err != nil {
		return
	}
	_ = closeAllProxyConnections(s.lifetimeContext(), profile)
	s.mu.Lock()
	s.lastUplink = snap
	s.mu.Unlock()
	if s.deps.Safety != nil {
		if hr, ok := s.deps.Safety.(core.HardRevokeController); ok {
			hr.ClearHardRevoke()
		}
	}
	s.setNetworkLost(false)
	if s.deps.Jobs != nil {
		_, _ = s.deps.Jobs.SubmitJob("proxy-network", s.rebindProxyInterfaceAndCheck)
	}
}

// RebindProxyInterface rebinds the managed proxy to the current physical interface
// without running RunSafetyCheck(), because callers such as safety.RecoverNetwork
// perform their own single safety verification right afterward.
func (s *Service) RebindProxyInterface() {
	if err := s.rebindProxyInterface(false); err != nil {
		s.logger.Warn("proxy interface rebind failed", slog.Any("err", err))
	}
}

func (s *Service) rebindProxyInterfaceAndCheck() error {
	return s.rebindProxyInterface(true)
}

func (s *Service) rebindProxyInterface(runSafetyCheck bool) error {
	if s.deps.Jobs != nil {
		s.deps.Jobs.SetMessage("正在识别物理网卡并重新绑定代理…")
	}
	var postAction func() error
	err := func() error {
		s.mutateMu.Lock()
		defer s.mutateMu.Unlock()
		cfg, err := core.LoadConfig(s.configPath())
		if err != nil {
			return err
		}
		p, err := managedproxy.Applied(s.profile(), cfg.ProxyURL, cfg.ProxyRevision)
		if err != nil {
			return err
		}
		_ = closeAllProxyConnections(s.operationContext(), s.profile())
		postAction, err = s.applyProxyLocked(s.operationContext(), p, cfg, nil, false, runSafetyCheck, nil)
		return err
	}()
	if postAction != nil {
		postErr := postAction()
		if err == nil {
			return postErr
		}
	}
	return err
}
