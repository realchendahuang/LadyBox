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
