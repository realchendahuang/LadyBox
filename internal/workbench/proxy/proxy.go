package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var (
	validateProxyCore        = managedproxy.Validate
	startProxyCore           = managedproxy.Start
	stopProxyCore            = managedproxy.Stop
	reloadProxyCoreNodes     = managedproxy.ReloadNodes
	reloadProxyCoreListeners = managedproxy.ReloadListeners
	proxyCoreRunning         = managedproxy.Running
	fetchProxySource         = managedproxy.Fetch
)

// Deps provides narrow cross-domain interfaces required by the proxy domain service.
type Deps struct {
	Runtime           core.RuntimeContext
	Jobs              core.JobLauncher
	Prefs             core.PreferencesProvider
	Guest             core.GuestExecutor
	Env               core.EnvLifecycle
	Safety            core.SafetyController
	Logger            *slog.Logger
	OnNetworkLost     func(bool)
	OnExitNodeChanged func(ctx context.Context, prevNode, nextNode string)
}

// Service owns managed proxy configuration, subscription imports, route chains,
// interface monitoring, and exit geolocation helpers.
type Service struct {
	deps        Deps
	logger      *slog.Logger
	mu          sync.Mutex
	mutateMu    sync.Mutex
	networkLost bool
	lastUplink  managedproxy.UplinkSnapshot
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
	ID               string   `json:"id,omitempty"`
	Name             string   `json:"name,omitempty"`
	URL              string   `json:"url,omitempty"`
	Content          string   `json:"content,omitempty"`
	Interval         int      `json:"interval_hours,omitempty"`
	HostDownload     bool     `json:"host_download,omitempty"`
	AllowDropMissing bool     `json:"allow_drop_missing,omitempty"`
	NodeID           string   `json:"node_id,omitempty"`
	NodeIDs          []string `json:"node_ids,omitempty"`
	Port             int      `json:"port,omitempty"`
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
	Total         int              `json:"total"`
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

	grp.POST("/purity", openapi.Operation{
		OperationID: "probeProxyPurity",
		Summary:     "Probe Claude reachability, exit consistency, and residential/hosting IP purity for a proxy node",
		Tags:        []string{"proxy"},
		Request:     PurityRequest{},
		Response:    PurityReport{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnsupportedMediaType},
	}, s.proxyPurity)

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
		switch {
		case managedproxy.IsHTTPStatus(err, http.StatusNotFound):
			core.AbortErrorCode(c, http.StatusBadRequest, "node_not_loaded", "节点未载入核心，请先点击应用代理以载入最新节点列表")
		case managedproxy.IsTransportError(err):
			core.AbortErrorCode(c, http.StatusBadRequest, "core_not_running", "代理核心未运行，请先应用代理节点启动核心")
		default:
			core.AbortErrorCode(c, http.StatusBadRequest, "delay_failed", "节点测速超时或不可用")
		}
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
		c.JSON(http.StatusOK, ConnectionsResponse{Connections: []ConnectionItem{}, Total: 0})
		return
	}
	total := len(response.Connections)
	items := make([]ConnectionItem, 0, min(total, 100))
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
		Total:         total,
		UploadTotal:   response.Upload,
		DownloadTotal: response.Download,
	})
}

const maxProxyDiagnosticLogLines = 50

func readRecentProxyDiagnosticLogs(profile string, limit int) []string {
	if limit <= 0 || profile == "" {
		return nil
	}
	logsDir := filepath.Join(profile, "logs")
	entries, err := os.ReadDir(logsDir)
	if err != nil {
		return nil
	}
	type logFile struct {
		path    string
		modTime time.Time
	}
	var files []logFile
	for _, entry := range entries {
		name := entry.Name()
		if name != "events.jsonl" && !(strings.HasPrefix(name, "events-") && strings.HasSuffix(name, ".jsonl")) {
			continue
		}
		path := filepath.Join(logsDir, name)
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		files = append(files, logFile{path: path, modTime: st.ModTime()})
	}
	// Walk newest files first so we stop as soon as we have collected `limit` events.
	sort.Slice(files, func(i, j int) bool { return files[i].modTime.After(files[j].modTime) })

	var chunks [][]string
	collected := 0
	for _, lf := range files {
		if collected >= limit {
			break
		}
		f, err := os.Open(lf.path)
		if err != nil {
			continue
		}
		var fileLines []string
		scan := bufio.NewScanner(io.LimitReader(f, diagnostics.FileBytes+diagnostics.MaxMessage*8))
		scan.Buffer(make([]byte, 4096), diagnostics.MaxMessage*8)
		for scan.Scan() {
			var ev diagnostics.Event
			if json.Unmarshal(scan.Bytes(), &ev) != nil {
				continue
			}
			if ev.Source != "proxy" && ev.Source != "proxy-validation" {
				continue
			}
			msg := strings.TrimSpace(diagnostics.Redact(ev.Message))
			if msg == "" {
				continue
			}
			ts := ev.Time
			if parsed, err := time.Parse(time.RFC3339Nano, ev.Time); err == nil {
				ts = parsed.Local().Format("2006-01-02 15:04:05")
			}
			level := strings.TrimSpace(ev.Level)
			if level == "" {
				level = "info"
			}
			fileLines = append(fileLines, fmt.Sprintf("%s [%s/%s] %s", ts, ev.Source, level, msg))
		}
		_ = f.Close()
		if len(fileLines) == 0 {
			continue
		}
		need := limit - collected
		if len(fileLines) > need {
			fileLines = fileLines[len(fileLines)-need:]
		}
		chunks = append(chunks, fileLines)
		collected += len(fileLines)
	}
	if collected == 0 {
		return nil
	}
	out := make([]string, 0, collected)
	for i := len(chunks) - 1; i >= 0; i-- {
		out = append(out, chunks[i]...)
	}
	return out
}

func (s *Service) proxyLogs(c *gin.Context) {
	profile := s.profile()
	p, err := managedproxy.Load(profile)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	// Whitelisted lifecycle messages plus redacted core/validation diagnostic events.
	lines := []string{
		"隔离环境公网 UDP、IPv6、ICMP：阻断",
		"业务 DNS：经选定节点转发",
		"代理基础设施 DNS：" + strings.Join(managedproxy.BootstrapDNSURLs(), "、") + "（主机网络，并行查询）",
	}
	if managedproxy.Running(c.Request.Context(), profile, p) {
		lines = append(lines, "内置核心运行中；已读回当前节点选择")
	} else {
		lines = append(lines, "内置核心未就绪；不会直连回退")
	}
	for _, src := range p.Sources {
		line := src.Updated.Format("2006-01-02 15:04") + " · " + src.Name
		if errText := strings.TrimSpace(src.Error); errText != "" {
			line += " · " + errText
		}
		lines = append(lines, line)
	}
	if s.deps.Safety != nil {
		if issue := s.deps.Safety.CurrentNetworkError(); issue != "" {
			lines = append(lines, issue)
		}
	}
	if recent := readRecentProxyDiagnosticLogs(profile, maxProxyDiagnosticLogLines); len(recent) > 0 {
		lines = append(lines, recent...)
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
		if job.Running && (job.Kind == "proxy" || job.Kind == "proxy-network" || job.Kind == "proxy-update") {
			return nil
		}
	}
	if !s.mutateMu.TryLock() {
		return nil
	}
	defer s.mutateMu.Unlock()
	if !s.vmRunning() {
		return nil
	}
	if s.deps.Safety != nil && s.deps.Safety.NetworkPaused() {
		return nil
	}
	profile := s.profile()
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		_ = s.CloseProxyGate("代理配置无法读取，外网保持关闭")
		return err
	}
	p, err := managedproxy.Load(profile)
	if err == nil && cfg.ProxyRevision == "" && p.Selected == "" {
		// Intentional offline mode without a configured proxy: keep the gate
		// closed without clobbering its reason or raising a proxy-crash error.
		if s.deps.Safety != nil {
			if gate := s.deps.Safety.SafetySnapshot().Gate; gate != nil && gate.Mode != cage.GateClosed {
				_ = s.CloseProxyGate("未配置代理，隔离环境当前以离线模式运行；需要联网或登录账号时请先配置代理")
			}
		}
		return nil
	}
	base := ctx
	if base == nil {
		base = s.lifetimeContext()
	}
	checkCtx, cancel := context.WithTimeout(base, 2*time.Second)
	defer cancel()
	if err == nil && cfg.RequireManagedProxy(profile) == nil && managedproxy.Running(checkCtx, profile, p) {
		return nil
	}
	// Only close the gate if it is not already closed, avoiding repeated epoch
	// increments on every 5s tick that would reset network recovery backoff.
	gateClosed := false
	if s.deps.Safety != nil {
		if gate := s.deps.Safety.SafetySnapshot().Gate; gate != nil && gate.Mode == cage.GateClosed {
			gateClosed = true
		}
	}
	if !gateClosed {
		_ = s.CloseProxyGate("内置代理已中断或节点状态变化，请重试应用节点")
	}
	if s.deps.Safety != nil {
		if hr, ok := s.deps.Safety.(core.HardRevokeController); ok {
			hr.ClearHardRevoke()
		}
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
