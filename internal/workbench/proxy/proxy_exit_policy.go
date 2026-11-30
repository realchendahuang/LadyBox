package proxy

import (
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// config.json owns the active policy; the node manager stores inactive policies
// for restoration on selection. Always snapshot the latest active settings.
func selectProxyExitPolicy(next *managedproxy.Store, previous managedproxy.Store, active cage.ExitPolicy, explicit bool) cage.ExitPolicy {
	policies := make(map[string]cage.ExitPolicy, len(next.ExitPolicies)+1)
	for id, policy := range next.ExitPolicies {
		policies[id] = policy
	}
	next.ExitPolicies = policies
	_, owned := previous.ExitPolicies[previous.Selected]
	if owned {
		policies[previous.Selected] = active
	}
	if !explicit {
		if previous.Selected != "" && next.Selected != "" && previous.Selected != next.Selected && owned {
			policies[next.Selected] = active
			if _, stillExists := next.Find(previous.Selected); !stillExists {
				delete(policies, previous.Selected)
			}
		}
		return active
	}
	if previous.Selected == next.Selected && owned {
		return active
	}
	policy, exists := policies[next.Selected]
	if !exists {
		// Legacy global anchors cannot be assigned to a node whose identity was
		// never recorded. Keep the selected mode and scope for its first binding.
		policy = cage.ExitPolicy{Mode: active.Mode, Scope: active.Scope}.Normalized()
	}
	policies[next.Selected] = policy
	return policy
}

// SaveExitPolicyConfig saves a user-confirmed or first-use exit policy binding
// alongside the applied proxy configuration, rolling back on store write failure.
func (s *Service) SaveExitPolicyConfig(cfg cage.Config) error {
	s.mutateMu.Lock()
	defer s.mutateMu.Unlock()
	profile := s.profile()
	configPath := s.configPath()
	old, err := core.LoadConfig(configPath)
	if err != nil {
		return err
	}
	p, err := managedproxy.Applied(profile, cfg.ProxyURL, cfg.ProxyRevision)
	if err != nil {
		return err
	}
	if p.ExitPolicies == nil {
		p.ExitPolicies = map[string]cage.ExitPolicy{}
	}
	p.ExitPolicies[p.Selected] = cfg.ExitPolicy
	if err := core.WritePrivate(configPath, cfg); err != nil {
		return err
	}
	if err := p.Save(profile); err != nil {
		_ = core.WritePrivate(configPath, old)
		return err
	}
	return nil
}
