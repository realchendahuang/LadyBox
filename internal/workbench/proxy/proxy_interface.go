package proxy

import (
	"context"
	"log/slog"
	"path/filepath"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var physicalProxyInterface = managedproxy.PhysicalInterface

// PhysicalProxyInterface returns the active host physical uplink interface name.
func (s *Service) PhysicalProxyInterface(ctx context.Context) (string, error) {
	return physicalProxyInterface(ctx)
}

// MonitorProxyInterface checks for host uplink interface changes and revokes the
// gate before scheduling a background proxy rebind job.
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
	name, err := physicalProxyInterface(s.lifetimeContext())
	if err != nil {
		_ = s.CloseProxyGate(err.Error())
		if s.deps.Safety != nil {
			s.deps.Safety.SetMonitorError(err.Error())
		}
		s.setNetworkLost(true)
		return
	}
	lost := s.IsNetworkLost()
	bound, err := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(profile), "config.yaml"))
	if err != nil || (bound == name && !lost) {
		return
	}
	// Revoke the previous report before the asynchronous recovery can start.
	if err := s.CloseProxyGate("物理网卡已变化，正在重新绑定代理并检查出口"); err != nil {
		return
	}
	s.setNetworkLost(false)
	if s.deps.Jobs != nil {
		_, _ = s.deps.Jobs.SubmitJob("proxy-network", s.rebindProxyInterface)
	}
}

// RebindProxyInterface rebinds the managed proxy to the current physical interface.
func (s *Service) RebindProxyInterface() {
	if err := s.rebindProxyInterface(); err != nil {
		s.logger.Warn("proxy interface rebind failed", slog.Any("err", err))
	}
}

func (s *Service) rebindProxyInterface() error {
	if s.deps.Jobs != nil {
		s.deps.Jobs.SetMessage("正在识别物理网卡并重新绑定代理…")
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	p, err := managedproxy.Applied(s.profile(), cfg.ProxyURL, cfg.ProxyRevision)
	if err != nil {
		return err
	}
	return s.applyProxy(p, cfg, nil, false)
}
