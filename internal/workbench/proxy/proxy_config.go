package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var probeLocationFunc = ProbeLocation

func sourceAffectsActive(p managedproxy.Store, sourceID string) bool {
	if sourceID == "" {
		return false
	}
	var srcNodes map[string]bool
	for _, src := range p.Sources {
		if src.ID == sourceID {
			srcNodes = make(map[string]bool, len(src.Nodes))
			for _, n := range src.Nodes {
				srcNodes[n.ID] = true
			}
			break
		}
	}
	if len(srcNodes) == 0 {
		return false
	}
	if srcNodes[p.Selected] {
		return true
	}
	if route, err := p.Route(); err == nil {
		for _, hop := range route {
			if srcNodes[hop] {
				return true
			}
		}
	}
	for _, hop := range p.Chain {
		if srcNodes[hop] {
			return true
		}
	}
	for _, l := range p.Listeners {
		if srcNodes[l.NodeID] {
			return true
		}
	}
	return false
}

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
	ctx := s.operationContext()

	// Perform remote subscription downloads outside s.mutateMu so slow HTTPS
	// fetches do not block concurrent node switches, then reload state under
	// s.mutateMu before validating and committing.
	var downloadedData []byte
	var downloadedUsage string
	fetched := false
	if action == "import" || action == "refresh" {
		var fetchURL string
		var hostDownload bool
		if action == "refresh" {
			s.mutateMu.Lock()
			p, err := managedproxy.Load(profile)
			if err != nil {
				s.mutateMu.Unlock()
				return err
			}
			idx := -1
			for i, src := range p.Sources {
				if src.ID == in.ID {
					idx = i
					break
				}
			}
			if idx < 0 || p.Sources[idx].URL == "" {
				s.mutateMu.Unlock()
				return errors.New("该来源没有订阅链接")
			}
			src := p.Sources[idx]
			in.Name, in.URL, in.Interval = src.Name, src.URL, src.Interval
			fetchURL = src.URL
			hostDownload = in.HostDownload
			s.mutateMu.Unlock()
		} else {
			in.ID = ""
			fetchURL = in.URL
			hostDownload = in.HostDownload
		}
		if fetchURL != "" {
			s.setMessage("正在下载节点订阅…")
			client, e := s.subscriptionClient(hostDownload)
			if e != nil {
				s.mutateMu.Lock()
				s.proxySourceFailureLocked(in.ID, e)
				s.mutateMu.Unlock()
				return e
			}
			defer client.CloseIdleConnections()
			var fetchErr error
			downloadedData, downloadedUsage, fetchErr = fetchProxySource(ctx, client, fetchURL)
			if fetchErr != nil {
				s.mutateMu.Lock()
				s.proxySourceFailureLocked(in.ID, fetchErr)
				s.mutateMu.Unlock()
				return fetchErr
			}
			fetched = true
		}
	}

	var postAction func() error
	err := func() error {
		s.mutateMu.Lock()
		defer s.mutateMu.Unlock()

		p, err := managedproxy.Load(profile)
		if err != nil {
			return err
		}
		cfg, err := core.LoadConfig(s.configPath())
		if err != nil {
			return err
		}
		if action == "stop" {
			const stopReason = "内置代理已停止，外网保持关闭"
			if s.deps.Safety != nil {
				if s.vmRunning() {
					if err = s.deps.Safety.PauseNetworkNow(stopReason); err != nil {
						return err
					}
				} else if err = s.deps.Safety.SaveNetworkIntent(true); err != nil {
					return err
				}
			} else if err = s.CloseProxyGate(stopReason); err != nil {
				return err
			}
			return stopProxyCore(profile)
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
			postAction, err = s.applyProxyLocked(s.operationContext(), p, cfg, resumeVersion, action != "restart", true, nil)
			return err
		}
		index := -1
		for i, src := range p.Sources {
			if src.ID == in.ID {
				index = i
				break
			}
		}
		affectedActive := false
		if action == "delete" {
			if index < 0 {
				return errors.New("订阅来源不存在")
			}
			affectedActive = sourceAffectsActive(p, in.ID)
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
				if index < 0 {
					return errors.New("订阅来源不存在")
				}
				if p.Sources[index].URL == "" {
					return errors.New("该来源没有订阅链接")
				}
				affectedActive = sourceAffectsActive(p, in.ID)
				src := p.Sources[index]
				in.Name, in.URL, in.Interval = src.Name, src.URL, src.Interval
			} else {
				data = []byte(in.Content)
				in.ID = ""
			}
			if fetched {
				data = downloadedData
				usage = downloadedUsage
			}
			importOpts := managedproxy.ImportOptions{}
			if action == "refresh" {
				importOpts.AllowDropMissing = in.AllowDropMissing
			}
			if err = p.ImportWithOptions(in.Name, in.URL, data, in.ID, in.Interval, usage, importOpts); err != nil {
				s.proxySourceFailureLocked(in.ID, err)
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
				s.proxySourceFailureLocked(in.ID, err)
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
			if !affectedActive {
				// Importing a backup source or refreshing/deleting an unused source
				// never touches the active Route() or Listeners; persist without
				// revoking the healthy EgressGate or restarting Mihomo, and hot-reload
				// the running core's node list so standby nodes can be latency-tested
				// immediately without switching exits.
				if err := p.Save(profile); err != nil {
					return err
				}
				if p.Selected != "" && p.Revision == cfg.ProxyRevision {
					if reloadErr := reloadProxyCoreNodes(ctx, profile, p); reloadErr != nil {
						s.logger.Warn("hot reload standby proxy nodes skipped",
							slog.String("action", action),
							slog.Any("err", reloadErr),
						)
					}
				}
				return nil
			}
			if p.Selected == "" {
				if err = s.CloseProxyGate("当前节点已被移除，隔离环境已切回离线模式"); err != nil {
					return err
				}
				if err = stopProxyCore(profile); err != nil {
					return err
				}
				cfg.ProxyRevision = ""
				if err = core.WritePrivate(s.configPath(), cfg); err != nil {
					return err
				}
				if err = p.Save(profile); err != nil {
					return err
				}
				if s.deps.Safety != nil {
					s.deps.Safety.ClearExitObservations()
					s.deps.Safety.SetMonitorError("")
				}
				return nil
			}
			postAction, err = s.applyProxyLocked(s.operationContext(), p, cfg, resumeVersion, false, true, nil)
			return err
		}
		return p.Save(profile)
	}()
	if postAction != nil {
		postErr := postAction()
		if err == nil {
			return postErr
		}
	}
	return err
}

func (s *Service) proxySourceFailureLocked(id string, failure error) {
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

// EnsureProxyActive verifies the selected proxy matches the latest persisted config
// and is bound to the active host physical uplink, starting/restarting the managed
// proxy core atomically under mutateMu when needed so concurrent updates are never
// overwritten by a stale pre-unlock snapshot.
func (s *Service) EnsureProxyActive(ctx context.Context, cfg cage.Config) (cage.Config, error) {
	var postAction func() error
	var ifaceErr error
	nextCfg, err := func() (cage.Config, error) {
		s.mutateMu.Lock()
		defer s.mutateMu.Unlock()

		profile := s.profile()
		currentCfg, err := core.LoadConfig(s.configPath())
		if err != nil {
			return cfg, err
		}
		p, err := managedproxy.Load(profile)
		if err != nil {
			return currentCfg, err
		}
		if p.Selected == "" || p.Endpoint() != currentCfg.ProxyURL || p.Revision != currentCfg.ProxyRevision {
			return currentCfg, errors.New("内置代理配置未应用，请重新选择节点")
		}
		name, err := physicalProxyInterface(ctx)
		if err != nil {
			ifaceErr = err
			return currentCfg, err
		}
		bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(profile), "config.yaml"))
		if bound == name && proxyCoreRunning(ctx, profile, p) {
			return currentCfg, nil
		}
		postAction, err = s.applyProxyLocked(ctx, p, currentCfg, nil, false, true, nil)
		if err != nil {
			return currentCfg, err
		}
		updatedCfg, loadErr := core.LoadConfig(s.configPath())
		if loadErr != nil {
			return currentCfg, loadErr
		}
		return updatedCfg, nil
	}()
	if ifaceErr != nil {
		_ = s.CloseProxyGate(ifaceErr.Error())
		return nextCfg, ifaceErr
	}
	if postAction != nil {
		postErr := postAction()
		if err == nil {
			return nextCfg, postErr
		}
	}
	return nextCfg, err
}

// ActivateProxy starts or refreshes the managed proxy core for an explicit environment start.
// It reloads the latest persisted sources.json and config.json under mutateMu so stale
// caller snapshots cannot overwrite concurrent mutations.
func (s *Service) ActivateProxy(_ managedproxy.Store, _ cage.Config) error {
	// The explicit start operation already requested networking. A pause made
	// after that request must survive any core recovery within the start.
	var postAction func() error
	err := func() error {
		s.mutateMu.Lock()
		defer s.mutateMu.Unlock()

		profile := s.profile()
		latestCfg, err := core.LoadConfig(s.configPath())
		if err != nil {
			return err
		}
		latestStore, err := managedproxy.Load(profile)
		if err != nil {
			return err
		}
		if latestStore.Selected == "" || latestStore.Endpoint() != latestCfg.ProxyURL || latestStore.Revision != latestCfg.ProxyRevision {
			return errors.New("内置代理配置未应用，请重新选择节点")
		}
		postAction, err = s.applyProxyLocked(s.operationContext(), latestStore, latestCfg, nil, false, true, nil)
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

// SelectExitNode switches the active single-node exit to nodeIDOrName and runs
// full gate revocation + safety re-verification before reopening outbound traffic.
func (s *Service) SelectExitNode(ctx context.Context, nodeIDOrName string) error {
	return s.SelectExitNodeWithBeforeCheck(ctx, nodeIDOrName, nil)
}

// SelectExitNodeWithBeforeCheck switches the active single-node exit and invokes
// beforeCheck (when non-nil) while the egress gate is closed and the new proxy
// core is active, right before RunSafetyCheck() verifies /audit and reopens the gate.
func (s *Service) SelectExitNodeWithBeforeCheck(ctx context.Context, nodeIDOrName string, beforeCheck func(context.Context) error) error {
	targetKey := strings.TrimSpace(nodeIDOrName)
	if targetKey == "" {
		return errors.New("目标出口节点为空")
	}
	var postAction func() error
	fastPath := false
	err := func() error {
		s.mutateMu.Lock()
		defer s.mutateMu.Unlock()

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
			checkBase := ctx
			if checkBase == nil {
				checkBase = s.operationContext()
			}
			checkCtx, cancel := context.WithTimeout(checkBase, 2*time.Second)
			running := proxyCoreRunning(checkCtx, profile, p)
			cancel()
			if running {
				fastPath = true
				return nil
			}
		}
		var pauseVersion uint64
		if s.deps.Safety != nil {
			pauseVersion = s.deps.Safety.PauseVersion()
		}
		p.Selected = target.ID
		p.Chain = nil
		var applyErr error
		postAction, applyErr = s.applyProxyLocked(ctx, p, cfg, &pauseVersion, true, true, beforeCheck)
		return applyErr
	}()
	if fastPath {
		if beforeCheck != nil {
			return beforeCheck(ctx)
		}
		return nil
	}
	if postAction != nil {
		postErr := postAction()
		if err == nil {
			return postErr
		}
	}
	return err
}

func (s *Service) applyProxyLocked(callCtx context.Context, p managedproxy.Store, old cage.Config, resumeVersion *uint64, selectExit, runSafetyCheck bool, beforeCheck func(context.Context) error) (postAction func() error, returned error) {
	ctx := callCtx
	if ctx == nil {
		ctx = s.operationContext()
	}
	profile := s.profile()
	configPath := s.configPath()
	previous, err := managedproxy.Load(profile)
	if err != nil {
		return nil, err
	}
	s.setMessage("正在验证节点配置…")
	if err := validateProxyCore(ctx, profile, p); err != nil {
		return nil, err
	}
	// Changing the endpoint requires an environment restart; node-only switches
	// keep its SSH sessions and VM alive and revoke the gate synchronously.
	vmWasRunning := s.vmRunning()
	restartVM := vmWasRunning && old.ProxyURL != p.Endpoint()
	wasPaused := s.deps.Safety != nil && s.deps.Safety.NetworkPaused()

	committed := false
	coreStopped := false
	diskModified := false
	vmStopped := false
	defer func() {
		if returned == nil || committed {
			return
		}
		if diskModified {
			_ = previous.Save(profile)
			_ = core.WritePrivate(configPath, old)
		}
		// Restore previous working proxy core so a failed node/core switch or
		// failed beforeCheck does not leave the user offline or on the wrong exit.
		previousRestored := !coreStopped && old.ProxyRevision != "" && previous.Selected != ""
		if coreStopped && previous.Selected != "" {
			if _, ok := previous.Find(previous.Selected); ok {
				restoreCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				if restoreErr := startProxyCore(restoreCtx, profile, previous); restoreErr == nil {
					previousRestored = true
				}
				if s.vmRunning() {
					if client, gateErr := s.gateClient(); gateErr == nil {
						if state, syncErr := client.SyncProxyRevision(restoreCtx); syncErr == nil && s.deps.Safety != nil {
							s.deps.Safety.PublishGate(state)
						}
					}
				}
				cancel()
			}
		}
		// When the original session was not manually paused and no outer beforeCheck
		// transaction owns browser rollback (e.g. accounts.rollbackCrossExitSwitch),
		// restore monitoring and outbound networking after releasing s.mutateMu.
		if runSafetyCheck && beforeCheck == nil && !wasPaused && !vmStopped && vmWasRunning && s.vmRunning() && previousRestored && s.deps.Safety != nil {
			postAction = func() error {
				_ = s.deps.Safety.RunSafetyCheck()
				return nil
			}
		}
	}()

	if s.deps.Safety != nil {
		s.deps.Safety.CancelMonitor()
	}
	if err := s.CloseProxyGate("代理节点切换中，旧连接及检测授权已关闭"); err != nil {
		return nil, err
	}
	beforeCheckDone := false
	if restartVM {
		if s.deps.Env == nil {
			return nil, errors.New("环境生命周期服务未就绪")
		}
		// Run beforeCheck while the VM is still alive and the gate is closed so
		// guest account state (e.g. ws-ide) is switched before stopping/restarting.
		if beforeCheck != nil {
			if err := beforeCheck(ctx); err != nil {
				return nil, err
			}
			beforeCheckDone = true
		}
		if err := s.deps.Env.StopEnvironment(); err != nil {
			return nil, err
		}
		vmStopped = true
	}
	s.setMessage("正在应用内置代理节点…")
	if err := stopProxyCore(profile); err != nil {
		return nil, err
	}
	coreStopped = true
	p.Revision = managedproxy.Token()
	cfg := old
	cfg.ExitPolicy = selectProxyExitPolicy(&p, previous, old.ExitPolicy, selectExit)
	diskModified = true
	if err := p.Save(profile); err != nil {
		return nil, err
	}
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(configPath, cfg); err != nil {
		return nil, err
	}
	if err := startProxyCore(ctx, profile, p); err != nil {
		return nil, err
	}
	applySafetyIntent := func() (bool, error) {
		if resumeVersion != nil && s.deps.Safety != nil {
			if err := s.deps.Safety.ResumeNetworkIntentAt(*resumeVersion); err != nil {
				return false, err
			}
		}
		// Only a user request may resume networking, and a later pause wins even
		// when it arrived while subscription download or core startup was pending.
		paused := false
		if s.deps.Safety != nil {
			paused = s.deps.Safety.NetworkPaused()
			s.deps.Safety.ClearExitObservations()
		}
		return paused, nil
	}
	notifyExitNodeChanged := func() {
		// Before the egress gate reopens on a new exit node, terminate/stop
		// any active Claude sessions bound to a different exit node to prevent
		// cross-account IP contamination when background processes reconnect.
		if !restartVM && previous.Selected != "" && previous.Selected != p.Selected && s.deps.OnExitNodeChanged != nil {
			s.deps.OnExitNodeChanged(ctx, previous.Selected, p.Selected)
		}
	}
	if s.vmRunning() {
		if selectExit {
			var prefs core.Preferences
			if s.deps.Prefs != nil {
				prefs = s.deps.Prefs.GetPreferences()
			}
			if prefs.AutoTimezone {
				if loc, locErr := probeLocationFunc(ctx, cfg); locErr == nil {
					nextCfg := AutoRegionSettings(cfg, prefs, loc)
					if nextCfg.Timezone != cfg.Timezone && s.deps.Env != nil {
						// Execute beforeCheck while the VM is still running and the gate is
						// closed, BEFORE writing the new timezone or restarting the VM (since
						// StartEnvironment will reopen the gate via CheckNetworkIfWanted).
						if beforeCheck != nil && !beforeCheckDone {
							if err := beforeCheck(ctx); err != nil {
								return nil, err
							}
						}
						if err := core.WritePrivate(configPath, nextCfg); err != nil {
							return nil, err
						}
						if _, err := applySafetyIntent(); err != nil {
							return nil, err
						}
						committed = true
						cfg = nextCfg
						s.setMessage("新节点所在时区已变化，正在重启环境以同步隔离环境配置…")
						return func() error {
							notifyExitNodeChanged()
							if err := s.deps.Env.StopEnvironment(); err != nil {
								return err
							}
							return s.deps.Env.StartEnvironment(false)
						}, nil
					}
				}
			}
		}
		client, err := s.gateClient()
		if err != nil {
			return nil, err
		}
		state, err := client.SyncProxyRevision(ctx)
		if err != nil {
			return nil, err
		}
		if s.deps.Safety != nil {
			s.deps.Safety.PublishGate(state)
		}
		if beforeCheck != nil && !beforeCheckDone {
			if err := beforeCheck(ctx); err != nil {
				return nil, err
			}
		}
		paused, err := applySafetyIntent()
		if err != nil {
			return nil, err
		}
		committed = true
		return func() error {
			notifyExitNodeChanged()
			if paused || !runSafetyCheck {
				return nil
			}
			s.setMessage("节点已应用，正在重新检查环境出口…")
			if s.deps.Safety != nil {
				return s.deps.Safety.RunSafetyCheck()
			}
			return nil
		}, nil
	}
	if beforeCheck != nil && !beforeCheckDone {
		if err := beforeCheck(ctx); err != nil {
			return nil, err
		}
	}
	if _, err := applySafetyIntent(); err != nil {
		return nil, err
	}
	committed = true
	if restartVM {
		if s.deps.Env == nil {
			return nil, errors.New("环境生命周期服务未就绪")
		}
		return func() error {
			return s.deps.Env.StartEnvironment(selectExit)
		}, nil
	}
	s.setMessage("节点已应用；启动 LadyBox 环境后完成联网检查")
	return nil, nil
}

// SyncDedicatedListeners atomically reconciles "acct-*" dedicated listeners in
// proxy/sources.json under mutateMu. If Mihomo is currently running, it hot-reloads
// listeners via ReloadListeners and rolls back sources.json on reload failure so
// sources.json never diverges from running config.yaml and callers never publish
// routes to unopened listener ports.
func (s *Service) SyncDedicatedListeners(ctx context.Context, desired []managedproxy.DedicatedListener) (map[string]managedproxy.DedicatedListener, managedproxy.Store, error) {
	if ctx == nil {
		ctx = s.operationContext()
	}
	s.mutateMu.Lock()
	defer s.mutateMu.Unlock()

	profile := s.profile()
	previous, err := managedproxy.Load(profile)
	if err != nil {
		return nil, managedproxy.Store{}, err
	}
	store, err := managedproxy.Load(profile)
	if err != nil {
		return nil, managedproxy.Store{}, err
	}

	beforeListeners, _ := json.Marshal(store.Listeners)
	desiredIDs := make(map[string]bool, len(desired))
	resolved := make(map[string]managedproxy.DedicatedListener, len(desired))
	for _, spec := range desired {
		node, ok := store.FindByIDOrName(spec.NodeID)
		if !ok {
			continue
		}
		dl, err := store.EnsureDedicatedListener(spec.ID, spec.Label, node.ID, spec.Port)
		if err != nil {
			continue
		}
		desiredIDs[dl.ID] = true
		resolved[dl.ID] = dl
	}

	if len(store.Listeners) > 0 {
		kept := store.Listeners[:0]
		for _, l := range store.Listeners {
			if strings.HasPrefix(l.ID, "acct-") && !desiredIDs[l.ID] {
				continue
			}
			kept = append(kept, l)
		}
		store.Listeners = kept
	}

	afterListeners, _ := json.Marshal(store.Listeners)
	if string(beforeListeners) != string(afterListeners) {
		checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		coreRunning := previous.Selected != "" && (proxyCoreRunning(checkCtx, profile, previous) ||
			managedproxy.API(checkCtx, profile, "GET", "/version", nil, nil) == nil)
		cancel()

		if err := store.Save(profile); err != nil {
			return nil, managedproxy.Store{}, fmt.Errorf("save dedicated listeners: %w", err)
		}
		if coreRunning {
			if reloadErr := reloadProxyCoreListeners(ctx, profile, store); reloadErr != nil {
				_ = previous.Save(profile)
				return nil, managedproxy.Store{}, fmt.Errorf("reload dedicated listeners: %w", reloadErr)
			}
		}
	}
	return resolved, store, nil
}
