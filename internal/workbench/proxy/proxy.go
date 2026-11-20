package proxy

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var (
	validateProxyCore = managedproxy.Validate
	startProxyCore    = managedproxy.Start
	fetchProxySource  = managedproxy.Fetch
)

// Deps provides narrow cross-domain interfaces required by the proxy domain service.
type Deps struct {
	Runtime       core.RuntimeContext
	Jobs          core.JobLauncher
	Prefs         core.PreferencesProvider
	Guest         core.GuestExecutor
	Env           core.EnvLifecycle
	Safety        core.SafetyController
	Logger        *slog.Logger
	OnNetworkLost func(bool)
}

// Service owns managed proxy configuration, subscription imports, route chains,
// interface monitoring, and exit geolocation helpers.
type Service struct {
	deps        Deps
	logger      *slog.Logger
	mu          sync.Mutex
	networkLost bool
}

var _ core.ProxyGateController = (*Service)(nil)

// New constructs a proxy Service with a structured domain logger.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "proxy")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// Close releases proxy service resources.
func (s *Service) Close() error {
	return nil
}

// IsNetworkLost reports whether the host uplink physical interface was lost on the last monitor tick.
func (s *Service) IsNetworkLost() bool {
	s.mu.Lock()
	lost := s.networkLost
	s.mu.Unlock()
	if lost {
		return true
	}
	if s.deps.Safety != nil && s.deps.Safety.ProxyNetworkLost() {
		return true
	}
	return false
}

func (s *Service) setNetworkLost(lost bool) {
	s.mu.Lock()
	s.networkLost = lost
	s.mu.Unlock()
	if s.deps.OnNetworkLost != nil {
		s.deps.OnNetworkLost(lost)
	}
}

func (s *Service) profile() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) configPath() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.ConfigPath()
	}
	return ""
}

func (s *Service) vmRunning() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsVMRunning()
}

func (s *Service) closing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return context.Background()
}

func (s *Service) operationContext() context.Context {
	if s.deps.Jobs != nil {
		return s.deps.Jobs.OperationContext()
	}
	return s.lifetimeContext()
}

func (s *Service) setMessage(msg string) {
	if s.deps.Jobs != nil {
		s.deps.Jobs.SetMessage(msg)
	}
}

func (s *Service) gateClient() (*cage.GateClient, error) {
	if s.deps.Safety != nil {
		return s.deps.Safety.GateClient()
	}
	if s.deps.Guest != nil {
		return cage.OpenGateClient(s.deps.Guest.InstanceDir())
	}
	return nil, errors.New("安全控制门未就绪")
}

// ProxyInput is the typed request payload for proxy mutations.
type ProxyInput struct {
	ID           string   `json:"id,omitempty"`
	Name         string   `json:"name,omitempty"`
	URL          string   `json:"url,omitempty"`
	Content      string   `json:"content,omitempty"`
	Interval     int      `json:"interval_hours,omitempty"`
	HostDownload bool     `json:"host_download,omitempty"`
	NodeID       string   `json:"node_id,omitempty"`
	NodeIDs      []string `json:"node_ids,omitempty"`
	Port         int      `json:"port,omitempty"`
}

// NodeSummary describes a proxy node without secret credentials.
type NodeSummary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
}

// SourceSummary describes a proxy subscription source without secret URLs.
type SourceSummary struct {
	ID            string                   `json:"id"`
	Name          string                   `json:"name"`
	Remote        bool                     `json:"remote"`
	Host          string                   `json:"host"`
	IntervalHours int                      `json:"interval_hours"`
	UpdatedAt     time.Time                `json:"updated_at"`
	Error         string                   `json:"error"`
	Usage         string                   `json:"usage"`
	Nodes         []NodeSummary            `json:"nodes"`
	Skipped       []managedproxy.NodeIssue `json:"skipped"`
}

// StatusResponse is the JSON payload returned by GET /api/proxy.
type StatusResponse struct {
	Route         []string        `json:"route"`
	RouteError    string          `json:"route_error"`
	Sources       []SourceSummary `json:"sources"`
	Selected      string          `json:"selected"`
	Port          int             `json:"port"`
	Running       bool            `json:"running"`
	Active        bool            `json:"active"`
	State         string          `json:"state"`
	StateLabel    string          `json:"state_label"`
	NetworkOpen   bool            `json:"network_open"`
	CoreAvailable bool            `json:"core_available"`
	Version       string          `json:"version"`
	Revision      string          `json:"revision"`
	BootstrapDNS  string          `json:"bootstrap_dns"`
	UDPBlocked    bool            `json:"udp_blocked"`
	IPv6Blocked   bool            `json:"ipv6_blocked"`
}

// DelayRequest requests a latency probe for a single proxy node.
type DelayRequest struct {
	NodeID string `json:"node_id"`
}

// DelayResponse returns the measured latency in milliseconds.
type DelayResponse struct {
	Delay int `json:"delay"`
}

// ConnectionItem summarizes one active connection through the managed proxy core.
type ConnectionItem struct {
	ID       string `json:"id"`
	Host     string `json:"host"`
	Port     string `json:"port"`
	Network  string `json:"network"`
	Upload   int64  `json:"upload"`
	Download int64  `json:"download"`
}

// ConnectionsResponse returns active proxy core connections and traffic totals.
type ConnectionsResponse struct {
	Connections   []ConnectionItem `json:"connections"`
	UploadTotal   int64            `json:"uploadTotal"`
	DownloadTotal int64            `json:"downloadTotal"`
}

// LogsResponse returns sanitized proxy lifecycle log lines.
type LogsResponse struct {
	Lines []string `json:"lines"`
}

// RegisterRoutes mounts all /api/proxy endpoints onto the OpenAPI registry.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	grp := reg.Group("/api/proxy")
	grp.GET("", openapi.Operation{
		OperationID: "getProxyStatus",
		Summary:     "Read proxy sources, selected node/chain, and core readiness",
		Tags:        []string{"proxy"},
		Response:    StatusResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.proxyStatus)

	grp.POST("/delay", openapi.Operation{
		OperationID: "measureProxyDelay",
		Summary:     "Measure latency for a proxy node through the active core",
		Tags:        []string{"proxy"},
		Request:     DelayRequest{},
		Response:    DelayResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnsupportedMediaType},
	}, s.proxyDelay)

	grp.GET("/connections", openapi.Operation{
		OperationID: "listProxyConnections",
		Summary:     "Inspect live connections in the proxy core",
		Tags:        []string{"proxy"},
		Response:    ConnectionsResponse{},
	}, s.proxyConnections)

	grp.GET("/logs", openapi.Operation{
		OperationID: "getProxyLogs",
		Summary:     "Read sanitized proxy diagnostic log lines",
		Tags:        []string{"proxy"},
		Response:    LogsResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.proxyLogs)

	grp.POST("/:action", openapi.Operation{
		OperationID: "mutateProxy",
		Summary:     "Mutate proxy sources, route, node selection, or running state",
		Tags:        []string{"proxy"},
		Request:     ProxyInput{},
		Response:    core.Job{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusUnsupportedMediaType, http.StatusServiceUnavailable},
	}, s.proxyMutation)
}

func (s *Service) proxyStatus(c *gin.Context) {
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	sources := make([]SourceSummary, 0, len(p.Sources))
	for _, src := range p.Sources {
		nodes := make([]NodeSummary, 0, len(src.Nodes))
		for _, n := range src.Nodes {
			nodes = append(nodes, NodeSummary{ID: n.ID, Name: n.Name, Type: n.Type})
		}
		host := ""
		if u, e := url.Parse(src.URL); e == nil {
			host = u.Hostname()
		}
		sources = append(sources, SourceSummary{
			ID:            src.ID,
			Name:          src.Name,
			Remote:        src.URL != "",
			Host:          host,
			IntervalHours: src.Interval,
			UpdatedAt:     src.Updated,
			Error:         src.Error,
			Usage:         src.Usage,
			Nodes:         nodes,
			Skipped:       src.Skipped,
		})
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Second)
	defer cancel()
	_, appliedErr := managedproxy.Applied(profile, cfg.ProxyURL, cfg.ProxyRevision)
	active := appliedErr == nil
	running := managedproxy.Running(ctx, profile, p)
	state, label := "unconfigured", "尚未配置"
	_, selected := p.Find(p.Selected)
	if selected {
		state, label = "unapplied", "尚未应用"
	}
	if active {
		state, label = "stopped", "代理已停止"
		if running {
			state, label = "prepared", "待启动环境"
			if s.vmRunning() {
				state, label = "paused", "外网未放行"
				if client, e := s.gateClient(); e == nil {
					if gate, e := client.Status(ctx); e == nil {
						if gate.Mode == cage.GateChecking {
							state, label = "checking", "正在检查"
						} else if gate.Mode == cage.GateOpen && gate.Report != nil && gate.Report.Authorizes(gate.RunID, cfg.Fingerprint(), time.Now().Round(0)) == nil && time.Now().Round(0).Before(gate.Until) {
							state, label = "ready", "已联网"
						}
					}
				}
			}
		}
	}
	var version struct {
		Version string `json:"version"`
	}
	if running {
		_ = managedproxy.API(ctx, profile, "GET", "/version", nil, &version)
	}
	_, coreErr := managedproxy.CorePath()
	route, routeErr := p.Route()
	if route == nil {
		route = append([]string{}, p.Chain...)
	}
	routeError := ""
	if routeErr != nil && selected {
		routeError = routeErr.Error()
	}
	c.JSON(http.StatusOK, StatusResponse{
		Route:         route,
		RouteError:    routeError,
		Sources:       sources,
		Selected:      p.Selected,
		Port:          p.Port,
		Running:       running,
		Active:        active,
		State:         state,
		StateLabel:    label,
		NetworkOpen:   state == "ready",
		CoreAvailable: coreErr == nil,
		Version:       version.Version,
		Revision:      p.Revision,
		BootstrapDNS:  strings.Join(managedproxy.BootstrapDNSURLs(), "、"),
		UDPBlocked:    true,
		IPv6Blocked:   true,
	})
}

func (s *Service) proxyMutation(c *gin.Context) {
	var input ProxyInput
	if !core.ReadJSON(c, &input, 12<<20) {
		return
	}
	action := c.Param("action")
	allowed := map[string]bool{
		"import":  true,
		"refresh": true,
		"edit":    true,
		"delete":  true,
		"select":  true,
		"restart": true,
		"stop":    true,
		"route":   true,
	}
	if !allowed[action] {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	if s.deps.Jobs == nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_unavailable", "任务调度服务尚未就绪")
		return
	}
	var pauseVersion uint64
	if s.deps.Safety != nil {
		pauseVersion = s.deps.Safety.PauseVersion()
	}
	s.deps.Jobs.Launch(c, "proxy", func() error {
		return s.changeProxy(action, input, &pauseVersion)
	})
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
		if selectExit {
			var prefs core.Preferences
			if s.deps.Prefs != nil {
				prefs = s.deps.Prefs.GetPreferences()
			}
			if prefs.AutoTimezone || prefs.AutoLanguage {
				if loc, locErr := ProbeLocation(ctx, cfg); locErr == nil {
					nextCfg := AutoRegionSettings(cfg, prefs, loc)
					if nextCfg.Timezone != cfg.Timezone || nextCfg.Locale != cfg.Locale || nextCfg.BrowserLanguage != cfg.BrowserLanguage {
						timezoneChanged := nextCfg.Timezone != cfg.Timezone
						if err := core.WritePrivate(configPath, nextCfg); err != nil {
							return err
						}
						cfg = nextCfg
						if s.deps.Env != nil {
							if s.deps.Runtime == nil || s.deps.Runtime.MacOSProfile() == nil || timezoneChanged {
								s.setMessage("新节点所在时区或语言已变化，正在重启环境以同步客机配置…")
								if err := s.deps.Env.StopEnvironment(); err != nil {
									return err
								}
								return s.deps.Env.StartEnvironment(false)
							}
							if err := s.deps.Env.SyncMacOSRegion(ctx, cfg); err != nil {
								return err
							}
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

func (s *Service) proxyDelay(c *gin.Context) {
	var in DelayRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if _, ok := p.Find(in.NodeID); !ok {
		core.RequestError(c, s.logger, errors.New("节点不存在"))
		return
	}
	var v DelayResponse
	err = managedproxy.API(c.Request.Context(), profile, "GET", "/proxies/"+url.PathEscape(in.NodeID)+"/delay?timeout=5000&url="+url.QueryEscape("https://www.gstatic.com/generate_204"), nil, &v)
	if err != nil {
		core.RequestError(c, s.logger, errors.New("节点未载入核心或测速失败；请先应用节点以载入当前列表"))
		return
	}
	c.JSON(http.StatusOK, v)
}

func (s *Service) proxyConnections(c *gin.Context) {
	var response struct {
		Upload      int64 `json:"uploadTotal"`
		Download    int64 `json:"downloadTotal"`
		Connections []struct {
			ID       string `json:"id"`
			Upload   int64  `json:"upload"`
			Download int64  `json:"download"`
			Metadata struct {
				Network string `json:"network"`
				Host    string `json:"host"`
				IP      string `json:"destinationIP"`
				Port    string `json:"destinationPort"`
			} `json:"metadata"`
		} `json:"connections"`
	}
	if err := managedproxy.API(c.Request.Context(), s.profile(), "GET", "/connections", nil, &response); err != nil {
		c.JSON(http.StatusOK, ConnectionsResponse{Connections: []ConnectionItem{}})
		return
	}
	items := make([]ConnectionItem, 0, min(len(response.Connections), 100))
	for i, conn := range response.Connections {
		if i >= 100 {
			break
		}
		host := conn.Metadata.Host
		if host == "" {
			host = conn.Metadata.IP
		}
		items = append(items, ConnectionItem{
			ID:       conn.ID,
			Host:     host,
			Port:     conn.Metadata.Port,
			Network:  conn.Metadata.Network,
			Upload:   conn.Upload,
			Download: conn.Download,
		})
	}
	c.JSON(http.StatusOK, ConnectionsResponse{
		Connections:   items,
		UploadTotal:   response.Upload,
		DownloadTotal: response.Download,
	})
}

func (s *Service) proxyLogs(c *gin.Context) {
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	// Whitelisted lifecycle messages avoid publishing upstream raw log lines,
	// which can contain subscription secrets, credentials and host paths.
	lines := []string{
		"客机公网 UDP、IPv6、ICMP：阻断",
		"业务 DNS：经选定节点转发",
		"代理基础设施 DNS：" + strings.Join(managedproxy.BootstrapDNSURLs(), "、") + "（主机网络，并行查询）",
	}
	if managedproxy.Running(c.Request.Context(), profile, p) {
		lines = append(lines, "内置核心运行中；已读回当前节点选择")
	} else {
		lines = append(lines, "内置核心未就绪；不会直连回退")
	}
	for _, src := range p.Sources {
		lines = append(lines, src.Updated.Format("2006-01-02 15:04")+" · "+src.Name+" · "+src.Error)
	}
	if s.deps.Safety != nil {
		if issue := s.deps.Safety.CurrentNetworkError(); issue != "" {
			lines = append(lines, issue)
		}
	}
	c.JSON(http.StatusOK, LogsResponse{Lines: lines})
}

// RefreshProxySubscriptions checks remote proxy subscriptions due for refresh and queues one update job.
func (s *Service) RefreshProxySubscriptions(ctx context.Context) {
	if ctx != nil && ctx.Err() != nil {
		return
	}
	if s.deps.Jobs != nil && s.deps.Jobs.Busy() {
		return
	}
	p, err := managedproxy.Load(s.profile())
	if err != nil {
		return
	}
	for _, src := range p.Sources {
		if src.URL != "" && src.Interval > 0 && time.Since(src.Updated) >= time.Duration(src.Interval)*time.Hour && time.Since(src.Attempted) > 15*time.Minute {
			// Automatic refresh never opts into a host-network fallback.
			if s.deps.Jobs != nil {
				id := src.ID
				_, _ = s.deps.Jobs.SubmitJob("proxy-update", func() error {
					return s.changeProxy("refresh", ProxyInput{ID: id}, nil)
				})
			}
			return
		}
	}
}

// CheckProxyHealth verifies the managed proxy core remains healthy while a VM is running,
// closing the gate and recording a monitor error if the core stopped unexpectedly.
func (s *Service) CheckProxyHealth(ctx context.Context) error {
	if s.closing() {
		return nil
	}
	if s.deps.Jobs != nil {
		job := s.deps.Jobs.Snapshot()
		if job.Running && job.Kind == "proxy" {
			return nil
		}
	}
	if !s.vmRunning() {
		return nil
	}
	profile := s.profile()
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		_ = s.CloseProxyGate("代理配置无法读取，外网保持关闭")
		return err
	}
	p, err := managedproxy.Load(profile)
	base := ctx
	if base == nil {
		base = s.lifetimeContext()
	}
	checkCtx, cancel := context.WithTimeout(base, 2*time.Second)
	defer cancel()
	if err == nil && cfg.RequireManagedProxy(profile) == nil && managedproxy.Running(checkCtx, profile, p) {
		return nil
	}
	_ = s.CloseProxyGate("内置代理已中断或节点状态变化，请重试应用节点")
	if s.deps.Safety != nil {
		s.deps.Safety.SetMonitorError("内置代理未就绪；外网保持关闭")
	}
	return nil
}

// AutoRegionSettings implements core.ProxyGateController by delegating to AutoRegionSettings.
func (s *Service) AutoRegionSettings(cfg cage.Config, prefs core.Preferences, loc core.Location) cage.Config {
	return AutoRegionSettings(cfg, prefs, loc)
}

// ProbeLocation implements core.ProxyGateController by delegating to ProbeLocation.
func (s *Service) ProbeLocation(ctx context.Context, cfg cage.Config) (core.Location, error) {
	return ProbeLocation(ctx, cfg)
}

// ProbeLocationForIP implements core.ProxyGateController by delegating to ProbeLocationForIP.
func (s *Service) ProbeLocationForIP(ctx context.Context, cfg cage.Config, ip string) (core.Location, error) {
	return ProbeLocationForIP(ctx, cfg, ip)
}

// IncompleteExitSamples implements core.ProxyGateController by delegating to IncompleteExitSamples.
func (s *Service) IncompleteExitSamples(hostIP string, hostErr error, terminal core.NetworkObservation, terminalErr error, browser core.NetworkObservation, browserErr error) string {
	return IncompleteExitSamples(hostIP, hostErr, terminal, terminalErr, browser, browserErr)
}
