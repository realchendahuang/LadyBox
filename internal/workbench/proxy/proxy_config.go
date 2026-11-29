package proxy

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) subscriptionClient(host bool) (*http.Client, error) {
	if host {
		return managedproxy.BootstrapClient(), nil
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return nil, err
	}
	if err = cfg.RequireManagedProxy(s.profile()); err != nil {
		return nil, err
	}
	e, err := cage.NewEgress(cfg)
	if err != nil {
		return nil, err
	}
	return &http.Client{
		Transport: &http.Transport{Proxy: nil, DialContext: e.DialContext},
		Timeout:   30 * time.Second,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 3 || r.URL.Scheme != "https" || r.URL.User != nil {
				return errors.New("订阅重定向被拒绝")
			}
			return nil
		},
	}, nil
}

func (s *Service) changeProxy(action string, in ProxyInput, resumeVersion *uint64) error {
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		return err
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	ctx := s.operationContext()
	if action == "stop" {
		if err = s.CloseProxyGate("内置代理已停止，外网保持关闭"); err != nil {
			return err
		}
		return managedproxy.Stop(profile)
	}
	if action == "select" || action == "restart" || action == "route" {
		if action == "route" {
			if len(in.NodeIDs) == 0 {
				return errors.New("请至少选择一个最终出口")
			}
			p.Chain = append([]string(nil), in.NodeIDs...)
			p.Selected = p.Chain[len(p.Chain)-1]
			if _, err := p.Route(); err != nil {
				return err
			}
		}
		if action == "select" {
			if _, ok := p.Find(in.NodeID); !ok {
				return errors.New("所选节点已不存在，请刷新列表")
			}
			// select 表示单节点出口：替换（而非改写）现有链，避免把所选节点
			// 追加到已含该节点的链里造成重复；需要多跳请使用 route。
			p.Selected = in.NodeID
			p.Chain = nil
		}
		if in.Port != 0 {
			if in.Port < 1024 || in.Port > 65535 {
				return errors.New("代理端口应为 1024–65535")
			}
			p.Port = in.Port
		}
		return s.applyProxy(p, cfg, resumeVersion, action != "restart")
	}
	index := -1
	for i, src := range p.Sources {
		if src.ID == in.ID {
			index = i
			break
		}
	}
	if action == "delete" {
		if index < 0 {
			return errors.New("订阅来源不存在")
		}
		if len(p.Chain) > 1 {
			for _, id := range p.Chain {
				for _, n := range p.Sources[index].Nodes {
					if n.ID == id {
						return errors.New("该来源包含当前代理链中的节点，请先选择并应用其他来源的节点")
					}
				}
			}
		}
		p.Sources = append(p.Sources[:index], p.Sources[index+1:]...)
		if _, ok := p.Find(p.Selected); !ok {
			p.Selected = ""
			p.Chain = nil
		}
		// Prune orphaned dedicated listeners referencing removed source nodes so
		// Mihomo config rendering never breaks permanently after source deletion.
		if len(p.Listeners) > 0 {
			kept := p.Listeners[:0]
			for _, l := range p.Listeners {
				if _, ok := p.Find(l.NodeID); ok {
					kept = append(kept, l)
				}
			}
			p.Listeners = kept
		}
	} else if action == "edit" {
		if index < 0 {
			return errors.New("订阅来源不存在")
		}
		if strings.TrimSpace(in.Name) == "" || len(in.Name) > 100 || in.Interval < 0 || in.Interval > 168 {
			return errors.New("名称或更新间隔无效")
		}
		p.Sources[index].Name = strings.TrimSpace(in.Name)
		p.Sources[index].Interval = in.Interval
		if in.URL != "" {
			u, e := url.Parse(in.URL)
			if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
				return errors.New("订阅需要完整的 HTTPS 网址")
			}
			p.Sources[index].URL = in.URL
		}
		return p.Save(profile)
	} else {
		var data []byte
		usage := ""
		if action == "refresh" {
			if index < 0 || p.Sources[index].URL == "" {
				return errors.New("该来源没有订阅链接")
			}
			src := p.Sources[index]
			in.Name, in.URL, in.Interval = src.Name, src.URL, src.Interval
		} else {
			data = []byte(in.Content)
			in.ID = ""
		}
		if in.URL != "" {
			s.setMessage("正在下载节点订阅…")
			client, e := s.subscriptionClient(in.HostDownload)
			if e != nil {
				s.proxySourceFailure(in.ID, e)
				return e
			}
			defer client.CloseIdleConnections()
			data, usage, err = fetchProxySource(ctx, client, in.URL)
			if err != nil {
				if index >= 0 {
					p.Sources[index].Error = err.Error()
					p.Sources[index].Attempted = time.Now()
					_ = p.Save(profile)
				}
				return err
			}
		}
		if err = p.Import(in.Name, in.URL, data, in.ID, in.Interval, usage); err != nil {
			s.proxySourceFailure(in.ID, err)
			return err
		}
		candidate := p
		if candidate.Selected == "" {
			candidate.Selected = candidate.Sources[0].Nodes[0].ID
		}
		if _, ok := candidate.Find(candidate.Selected); !ok {
			candidate.Selected = candidate.Sources[0].Nodes[0].ID
		}
		if err = validateProxyCore(ctx, profile, candidate); err != nil {
			s.proxySourceFailure(in.ID, err)
			return err
		}
		if _, ok := p.Find(p.Selected); !ok {
			p.Selected = ""
		}
		if len(p.Listeners) > 0 {
			kept := p.Listeners[:0]
			for _, l := range p.Listeners {
				if _, ok := p.Find(l.NodeID); ok {
					kept = append(kept, l)
				}
			}
			p.Listeners = kept
		}
	}
	if cfg.ProxyRevision != "" && cfg.ProxyURL == p.Endpoint() {
		if p.Selected == "" {
			if err = s.CloseProxyGate("当前节点已被移除，请选择新节点"); err != nil {
				return err
			}
			if err = managedproxy.Stop(profile); err != nil {
				return err
			}
			return p.Save(profile)
		}
		return s.applyProxy(p, cfg, resumeVersion, false)
	}
	return p.Save(profile)
}

func (s *Service) proxySourceFailure(id string, failure error) {
	if id == "" {
		return
	}
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		return
	}
	for i := range p.Sources {
		if p.Sources[i].ID == id {
			p.Sources[i].Error = failure.Error()
			p.Sources[i].Attempted = time.Now()
			_ = p.Save(profile)
			return
		}
	}
}

// CloseProxyGate closes external guest access if the VM is currently running.
func (s *Service) CloseProxyGate(reason string) error {
	if !s.vmRunning() {
		return nil
	}
	if s.deps.Safety != nil {
		return s.deps.Safety.RevokeNetworkNow(reason, false)
	}
	return nil
}

// EnsureProxyActive verifies the selected proxy matches cfg and is bound to the active
// host physical uplink, starting/restarting the managed proxy core when needed.
func (s *Service) EnsureProxyActive(ctx context.Context, cfg cage.Config) (cage.Config, error) {
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		return cfg, err
	}
	if p.Selected == "" || p.Endpoint() != cfg.ProxyURL || p.Revision != cfg.ProxyRevision {
		return cfg, errors.New("内置代理配置未应用，请重新选择节点")
	}
	name, err := physicalProxyInterface(ctx)
	if err != nil {
		_ = s.CloseProxyGate(err.Error())
		return cfg, err
	}
	bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(profile), "config.yaml"))
	if bound != name || !managedproxy.Running(ctx, profile, p) {
		if err := s.ActivateProxy(p, cfg); err != nil {
			return cfg, err
		}
		nextCfg, err := core.LoadConfig(s.configPath())
		if err != nil {
			return cfg, err
		}
		return nextCfg, nil
	}
	return cfg, nil
}

// ActivateProxy starts or refreshes the managed proxy core for an explicit environment start.
func (s *Service) ActivateProxy(p managedproxy.Store, old cage.Config) error {
	// The explicit start operation already requested networking. A pause made
	// after that request must survive any core recovery within the start.
	return s.applyProxy(p, old, nil, false)
}

// SelectExitNode switches the active single-node exit to nodeIDOrName and runs
// full gate revocation + safety re-verification before reopening outbound traffic.
func (s *Service) SelectExitNode(ctx context.Context, nodeIDOrName string) error {
	_ = ctx
	targetKey := strings.TrimSpace(nodeIDOrName)
	if targetKey == "" {
		return errors.New("目标出口节点为空")
	}
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		return err
	}
	target, ok := p.FindByIDOrName(targetKey)
	if !ok {
		return errors.New("目标绑定节点在当前订阅中不存在")
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if p.Selected == target.ID && len(p.Chain) <= 1 && cfg.ProxyRevision == p.Revision && cfg.ProxyURL == p.Endpoint() {
		return nil
	}
	var pauseVersion uint64
	if s.deps.Safety != nil {
		pauseVersion = s.deps.Safety.PauseVersion()
	}
	p.Selected = target.ID
	p.Chain = nil
	return s.applyProxy(p, cfg, &pauseVersion, true)
}

func (s *Service) applyProxy(p managedproxy.Store, old cage.Config, resumeVersion *uint64, selectExit bool) (returned error) {
	ctx := s.operationContext()
	profile := s.profile()
	configPath := s.configPath()
	previous, err := managedproxy.Load(profile)
	if err != nil {
		return err
	}
	s.setMessage("正在验证节点配置…")
	if err := validateProxyCore(ctx, profile, p); err != nil {
		return err
	}
	// Changing the endpoint requires an environment restart; node-only switches
	// keep its SSH sessions and VM alive and revoke the gate synchronously.
	restartVM := s.vmRunning() && old.ProxyURL != p.Endpoint()
	if s.deps.Safety != nil {
		s.deps.Safety.CancelMonitor()
	}
	if err := s.CloseProxyGate("代理节点切换中，旧连接及检测授权已关闭"); err != nil {
		return err
	}
	if restartVM {
		if s.deps.Env == nil {
			return errors.New("环境生命周期服务未就绪")
		}
		if err := s.deps.Env.StopEnvironment(); err != nil {
			return err
		}
	}
	s.setMessage("正在应用内置代理节点…")
	if err := managedproxy.Stop(profile); err != nil {
		return err
	}
	committed := false
	defer func() {
		if returned != nil && !committed {
			_ = previous.Save(profile)
			_ = core.WritePrivate(configPath, old)
			// Restore previous working proxy core so a failed node/core switch
			// does not leave the user completely offline.
			if previous.Selected != "" {
				if _, ok := previous.Find(previous.Selected); ok {
					restoreCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
					_ = startProxyCore(restoreCtx, profile, previous)
					cancel()
				}
			}
		}
	}()
	p.Revision = managedproxy.Token()
	cfg := old
	cfg.ExitPolicy = selectProxyExitPolicy(&p, previous, old.ExitPolicy, selectExit)
	if err := p.Save(profile); err != nil {
		return err
	}
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(configPath, cfg); err != nil {
		return err
	}
	if err := startProxyCore(ctx, profile, p); err != nil {
		return err
	}
	committed = true
	if resumeVersion != nil && s.deps.Safety != nil {
		if err := s.deps.Safety.ResumeNetworkIntentAt(*resumeVersion); err != nil {
			return err
		}
	}
	// Only a user request may resume networking, and a later pause wins even
	// when it arrived while subscription download or core startup was pending.
	paused := false
	if s.deps.Safety != nil {
		paused = s.deps.Safety.NetworkPaused()
		s.deps.Safety.ClearExitObservations()
	}
	if s.vmRunning() {
		// Before the egress gate reopens on a new exit node, terminate/stop
		// any active Claude sessions bound to a different exit node to prevent
		// cross-account IP contamination when background processes reconnect.
		if !restartVM && previous.Selected != "" && previous.Selected != p.Selected && s.deps.OnExitNodeChanged != nil {
			s.deps.OnExitNodeChanged(ctx, previous.Selected, p.Selected)
		}
		if selectExit {
			var prefs core.Preferences
			if s.deps.Prefs != nil {
				prefs = s.deps.Prefs.GetPreferences()
			}
			if prefs.AutoTimezone {
				if loc, locErr := ProbeLocation(ctx, cfg); locErr == nil {
					nextCfg := AutoRegionSettings(cfg, prefs, loc)
					if nextCfg.Timezone != cfg.Timezone {
						if err := core.WritePrivate(configPath, nextCfg); err != nil {
							return err
						}
						cfg = nextCfg
						if s.deps.Env != nil {
							s.setMessage("新节点所在时区已变化，正在重启环境以同步客机配置…")
							if err := s.deps.Env.StopEnvironment(); err != nil {
								return err
							}
							return s.deps.Env.StartEnvironment(false)
						}
					}
				}
			}
		}
		client, err := s.gateClient()
		if err != nil {
			return err
		}
		state, err := client.SyncProxyRevision(ctx)
		if err != nil {
			return err
		}
		if s.deps.Safety != nil {
			s.deps.Safety.PublishGate(state)
		}
		if paused {
			return nil
		}
		s.setMessage("节点已应用，正在重新检查环境出口…")
		if s.deps.Safety != nil {
			return s.deps.Safety.RunSafetyCheck()
		}
		return nil
	}
	if restartVM {
		if s.deps.Env == nil {
			return errors.New("环境生命周期服务未就绪")
		}
		return s.deps.Env.StartEnvironment(false)
	}
	s.setMessage("节点已应用；启动 Cage 环境后完成联网检查")
	return nil
}
