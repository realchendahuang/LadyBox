package managedproxy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"go.yaml.in/yaml/v3"
)

// Preserve causes for errors.Is/As without exposing private socket paths,
// request URLs, credentials or response contents in displayed/logged errors.
type coreError struct {
	stage string
	err   error
}

func (e *coreError) Error() string {
	message := "LadyBox 代理核心操作失败（" + e.stage + "）"
	var nested *coreError
	var errno syscall.Errno
	var network net.Error
	switch {
	case e.err == nil:
		return message
	case errors.As(e.err, &nested):
		return message + ": " + nested.Error()
	case errors.Is(e.err, context.Canceled):
		return message + ": context canceled"
	case errors.Is(e.err, context.DeadlineExceeded):
		return message + ": context deadline exceeded"
	case errors.As(e.err, &errno):
		return fmt.Sprintf("%s: errno %d", message, errno)
	case errors.As(e.err, &network) && network.Timeout():
		return message + ": timeout"
	default:
		return fmt.Sprintf("%s: %T", message, e.err)
	}
}

func (e *coreError) Unwrap() error { return e.err }

// IsHTTPStatus reports whether err represents a non-2xx HTTP response with the
// given status code from the managed proxy core's control API.
func IsHTTPStatus(err error, status int) bool {
	var ce *coreError
	return errors.As(err, &ce) && ce.stage == fmt.Sprintf("api.http-%d", status)
}

// IsTransportError reports whether err indicates the managed proxy core's
// control socket could not be reached.
func IsTransportError(err error) bool {
	var ce *coreError
	return errors.As(err, &ce) && ce.stage == "api.transport"
}

func coreEnvironment(dir string) []string { return []string{"PATH=/usr/bin:/bin", "HOME=" + dir} }

// CorePath deliberately never searches PATH or another application's bundle.
func CorePath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	const name = "mihomo"
	for _, p := range []string{filepath.Join(filepath.Dir(exe), name), filepath.Join(filepath.Dir(exe), "..", "proxy-core", name)} {
		if st, e := os.Stat(p); e == nil && st.Mode().IsRegular() && st.Mode()&0111 != 0 {
			return filepath.Clean(p), nil
		}
	}
	return "", errors.New("LadyBox 随附代理核心缺失，请重新安装完整应用；开发构建请运行 scripts/fetch-proxy-core.sh")
}
func Validate(ctx context.Context, profile string, s Store) error {
	core, err := CorePath()
	if err != nil {
		return err
	}
	b, err := s.Runtime(profile)
	if err != nil {
		return err
	}
	dir := Dir(profile)
	if err = host.EnsurePrivateDir(dir); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "validate-*.yaml")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = host.ProtectFile(f.Name()); err != nil {
		f.Close()
		return err
	}
	if _, err = f.Write(b); err != nil {
		f.Close()
		return err
	}
	f.Close()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, core, "-t", "-d", dir, "-f", f.Name())
	cmd.Env = coreEnvironment(dir)
	output := diagnostics.New(profile).Stream("proxy-validation", "error")
	defer output.Close()
	cmd.Stdout, cmd.Stderr = output, output
	if e := cmd.Run(); e != nil {
		return errors.New("随附的 Mihomo 核心未通过配置校验，请核对节点协议和参数；可在设置的“维护与诊断”中导出诊断包查看校验记录；原配置已保留")
	}
	return nil
}
func configSecret(profile string) string {
	cfgPath := filepath.Join(Dir(profile), "config.yaml")
	if err := host.CheckPrivateFile(cfgPath); err == nil {
		if data, err := os.ReadFile(cfgPath); err == nil {
			var cfg struct {
				Secret string `yaml:"secret"`
			}
			if yaml.Unmarshal(data, &cfg) == nil && cfg.Secret != "" {
				return cfg.Secret
			}
		}
	}
	if s, err := Load(profile); err == nil {
		return s.Auth
	}
	return ""
}

func API(ctx context.Context, profile, method, path string, body any, reply any) error {
	sock, err := resolveVerifiedControlSocket(profile)
	if err != nil {
		return &coreError{stage: "api.transport", err: err}
	}
	tr := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if err := verifyControlSocket(sock); err != nil {
				return nil, err
			}
			conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", sock)
			if err != nil {
				return nil, err
			}
			if err := verifyPeerCred(conn); err != nil {
				_ = conn.Close()
				return nil, err
			}
			return conn, nil
		},
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect refused") }}
	var data []byte
	if body != nil {
		data, err = json.Marshal(body)
		if err != nil {
			return &coreError{stage: "api.encode", err: err}
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://cage-proxy"+path, bytes.NewReader(data))
	if err != nil {
		return &coreError{stage: "api.request", err: err}
	}
	req.Header.Set("Content-Type", "application/json")
	if secret := configSecret(profile); secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	res, err := client.Do(req)
	if err != nil {
		return &coreError{stage: "api.transport", err: err}
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return &coreError{stage: fmt.Sprintf("api.http-%d", res.StatusCode)}
	}
	if reply != nil {
		if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(reply); err != nil {
			return &coreError{stage: "api.decode", err: err}
		}
	}
	return nil
}
func Running(ctx context.Context, profile string, s Store) bool {
	return checkRunning(ctx, profile, s) == nil
}

// CloseAllConnections asks the running managed Mihomo core to tear down all
// active proxy tunnels (DELETE /connections) so uplink or exit-IP changes do
// not leave long-lived HTTP/2 or WebSocket sessions pinned to a stale tunnel.
func CloseAllConnections(ctx context.Context, profile string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	closeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return API(closeCtx, profile, http.MethodDelete, "/connections", nil, nil)
}

// ReloadNodes hot-reloads the running Mihomo core's node list via PUT /configs?force=false
// without resetting mixed-port, dedicated listeners, or active connections, while keeping
// the active exit route (Group selection) intact. It only proceeds when the core is already
// running and matches s's active runtime digest, then atomically updates config.yaml.
func ReloadNodes(ctx context.Context, profile string, s Store) error {
	if s.Selected == "" {
		return errors.New("当前未选择活动出口节点，无法热重载节点列表")
	}
	if _, err := s.Route(); err != nil {
		return err
	}
	configPath := filepath.Join(Dir(profile), "config.yaml")
	bound, err := BoundInterface(configPath)
	if err != nil || bound == "" {
		return &coreError{stage: "reload.bound-interface", err: err}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	reloadCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := checkRunning(reloadCtx, profile, s); err != nil {
		return err
	}
	expectedRuntime, err := s.Runtime(profile)
	if err != nil {
		return &coreError{stage: "reload.runtime", err: err}
	}
	boundYAML, err := BindInterface(expectedRuntime, bound)
	if err != nil {
		return &coreError{stage: "reload.bind-interface", err: err}
	}
	if err := API(reloadCtx, profile, "PUT", "/configs?force=false", map[string]string{"payload": string(boundYAML)}, nil); err != nil {
		return &coreError{stage: "reload.apply", err: err}
	}
	if err := Write(configPath, boundYAML); err != nil {
		return &coreError{stage: "reload.write", err: err}
	}
	return nil
}

// ReloadListeners hot-reloads the running Mihomo core via PUT /configs?force=true
// so newly added or updated dedicated per-account listeners (17900-17999) and their
// IN-NAME routing rules take effect immediately without restarting the core process.
func ReloadListeners(ctx context.Context, profile string, s Store) error {
	if s.Selected == "" {
		return errors.New("当前未选择活动出口节点，无法热重载独立出口监听")
	}
	if _, err := s.Route(); err != nil {
		return err
	}
	configPath := filepath.Join(Dir(profile), "config.yaml")
	bound, err := BoundInterface(configPath)
	if err != nil || bound == "" {
		return &coreError{stage: "reload.bound-interface", err: err}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	reloadCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	expectedRuntime, err := s.Runtime(profile)
	if err != nil {
		return &coreError{stage: "reload.runtime", err: err}
	}
	boundYAML, err := BindInterface(expectedRuntime, bound)
	if err != nil {
		return &coreError{stage: "reload.bind-interface", err: err}
	}
	if err := API(reloadCtx, profile, "PUT", "/configs?force=true", map[string]string{"payload": string(boundYAML)}, nil); err != nil {
		return &coreError{stage: "reload.apply", err: err}
	}
	if err := Write(configPath, boundYAML); err != nil {
		return &coreError{stage: "reload.write", err: err}
	}
	return nil
}

func activeRuntimeDigest(yamlData []byte, s Store) ([32]byte, error) {
	var doc map[string]any
	if err := yaml.Unmarshal(yamlData, &doc); err != nil || doc == nil {
		return [32]byte{}, errors.New("invalid runtime config")
	}
	route, err := s.Route()
	if err != nil {
		return [32]byte{}, err
	}
	activeIDs := make(map[string]bool, len(route)+len(s.Listeners))
	for _, id := range route {
		activeIDs[id] = true
	}
	for _, l := range s.Listeners {
		for id := l.NodeID; id != "" && !activeIDs[id]; {
			activeIDs[id] = true
			n, ok := s.Find(id)
			if !ok {
				break
			}
			id, _ = n.Config["dialer-proxy"].(string)
		}
	}
	activeProxies := make(map[string]any, len(activeIDs))
	if rawProxies, ok := doc["proxies"].([]any); ok {
		for _, item := range rawProxies {
			pm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			name, _ := pm["name"].(string)
			if activeIDs[name] {
				activeProxies[name] = pm
			}
		}
	}
	if len(activeProxies) != len(activeIDs) {
		return [32]byte{}, errors.New("active proxy missing from runtime config")
	}
	projection := make(map[string]any, len(doc))
	for k, v := range doc {
		if k == "proxies" {
			continue
		}
		projection[k] = v
	}
	projection["active-proxies"] = activeProxies
	canonical, err := yaml.Marshal(projection)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(canonical), nil
}

func checkRunning(ctx context.Context, profile string, s Store) error {
	var cfg struct {
		Port         int    `json:"mixed-port"`
		Interface    string `json:"interface-name"`
		UnifiedDelay bool   `json:"unified-delay"`
	}
	var group struct {
		Now string `json:"now"`
	}
	configPath := filepath.Join(Dir(profile), "config.yaml")
	if err := host.CheckPrivateFile(configPath); err != nil {
		return &coreError{stage: "readiness.config-read", err: err}
	}
	actualConfig, err := os.ReadFile(configPath)
	if err != nil {
		return &coreError{stage: "readiness.config-read", err: err}
	}
	var parsedBound struct {
		Interface string `yaml:"interface-name"`
	}
	if err := yaml.Unmarshal(actualConfig, &parsedBound); err != nil || parsedBound.Interface == "" {
		return &coreError{stage: "readiness.bound-interface", err: err}
	}
	bound := parsedBound.Interface
	expectedRuntime, err := s.Runtime(profile)
	if err != nil {
		return &coreError{stage: "readiness.runtime", err: err}
	}
	expectedConfig, err := BindInterface(expectedRuntime, bound)
	if err != nil {
		return &coreError{stage: "readiness.bind-interface", err: err}
	}
	actualDigest, err := activeRuntimeDigest(actualConfig, s)
	if err != nil {
		return &coreError{stage: "readiness.config-hash", err: err}
	}
	expectedDigest, err := activeRuntimeDigest(expectedConfig, s)
	if err != nil {
		return &coreError{stage: "readiness.config-hash", err: err}
	}
	if actualDigest != expectedDigest {
		return &coreError{stage: "readiness.config-hash"}
	}
	if err := API(ctx, profile, "GET", "/configs", nil, &cfg); err != nil {
		return &coreError{stage: "readiness.configs", err: err}
	}
	if cfg.Port != s.Port {
		return &coreError{stage: "readiness.port"}
	}
	if cfg.Interface != bound {
		return &coreError{stage: "readiness.interface"}
	}
	if !cfg.UnifiedDelay {
		return &coreError{stage: "readiness.unified-delay"}
	}
	if err := API(ctx, profile, "GET", "/proxies/"+Group, nil, &group); err != nil {
		return &coreError{stage: "readiness.group", err: err}
	}
	if group.Now != s.Selected {
		return &coreError{stage: "readiness.selection"}
	}
	return nil
}

const (
	launchctlBinary   = "/bin/launchctl"
	stopLaunchTimeout = 10 * time.Second
)

// launchctlRunner executes /bin/launchctl; overridden only via SetLaunchctlRunnerForTesting.
var (
	launchctlRunnerMu sync.RWMutex
	launchctlRunner   = func(ctx context.Context, args ...string) error {
		return exec.CommandContext(ctx, launchctlBinary, args...).Run()
	}
)

func runLaunchctl(ctx context.Context, args ...string) error {
	launchctlRunnerMu.RLock()
	runner := launchctlRunner
	launchctlRunnerMu.RUnlock()
	return runner(ctx, args...)
}

// SetLaunchctlRunnerForTesting overrides the /bin/launchctl execution hook for
// tests without weakening the production absolute-path boundary or introducing
// environment-variable hooks. Call the returned function to restore.
func SetLaunchctlRunnerForTesting(fn func(ctx context.Context, args ...string) error) func() {
	launchctlRunnerMu.Lock()
	prev := launchctlRunner
	if fn != nil {
		launchctlRunner = fn
	}
	launchctlRunnerMu.Unlock()
	return func() {
		launchctlRunnerMu.Lock()
		launchctlRunner = prev
		launchctlRunnerMu.Unlock()
	}
}

func isLaunchctlServiceNotFound(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == 113
}

func label(profile string) string {
	h := sha256.Sum256([]byte(profile))
	return fmt.Sprintf("local.ladybox.managed-proxy.%x", h[:8])
}
func servicePath(profile string) string { return filepath.Join(Dir(profile), "managed-service.plist") }

func Stop(profile string) error {
	return StopContext(context.Background(), profile)
}

func StopContext(ctx context.Context, profile string) error {
	if _, err := os.Lstat(servicePath(profile)); os.IsNotExist(err) {
		cleanupControlSocket(profile)
		return nil
	} else if err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	stopCtx, cancel := context.WithTimeout(ctx, stopLaunchTimeout)
	defer cancel()
	domain := "gui/" + strconv.Itoa(os.Getuid())
	if err := runLaunchctl(stopCtx, "print", domain+"/"+label(profile)); err != nil {
		if isLaunchctlServiceNotFound(err) {
			cleanupControlSocket(profile)
			return nil
		}
		if stopCtx.Err() != nil {
			return fmt.Errorf("停止 LadyBox 专属代理进程超时: %w", stopCtx.Err())
		}
		return errors.New("无法确认 LadyBox 专属代理进程状态")
	}
	if err := runLaunchctl(stopCtx, "bootout", domain, servicePath(profile)); err != nil {
		if isLaunchctlServiceNotFound(err) {
			cleanupControlSocket(profile)
			return nil
		}
		if stopCtx.Err() != nil {
			return fmt.Errorf("停止 LadyBox 专属代理进程超时: %w", stopCtx.Err())
		}
		return errors.New("未能停止 LadyBox 专属代理进程")
	}
	cleanupControlSocket(profile)
	return nil
}
func Start(ctx context.Context, profile string, s Store) error {
	name, err := PhysicalInterface(ctx)
	if err != nil {
		return err
	}
	path := filepath.Join(Dir(profile), "config.yaml")
	bound, boundErr := BoundInterface(path)
	if boundErr == nil && bound == name && Running(ctx, profile, s) {
		return nil
	}
	if boundErr != nil && !errors.Is(boundErr, os.ErrNotExist) {
		slog.Warn("failed to inspect existing managed proxy bound interface, restarting core",
			slog.String("error_type", fmt.Sprintf("%T", boundErr)))
	}
	if err := Validate(ctx, profile, s); err != nil {
		return err
	}
	if err := StopContext(ctx, profile); err != nil {
		return err
	}
	// Never attach to or kill an unknown listener, even if it uses our port.
	// Allow a brief release window after launchctl bootout so rapid node switches
	// do not race against asynchronous socket teardown, and check all listener ports.
	if err := waitPortsAvailable(ctx, s.Port, s.dedicatedPorts(), 1500*time.Millisecond); err != nil {
		return err
	}
	_, err = CorePath()
	if err != nil {
		return err
	}
	sockPath, err := PrepareSocket(profile)
	if err != nil {
		return err
	}
	started := false
	defer func() {
		if !started {
			cleanupControlSocket(profile)
		}
	}()
	b, err := s.Runtime(profile)
	if err != nil {
		return err
	}
	b, err = BindInterface(b, name)
	if err != nil {
		return err
	}
	if err = Write(path, b); err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	configPath := os.Getenv("LADYBOX_CONFIG")
	if configPath == "" {
		configPath = filepath.Join(profile, "config.json")
	}
	escape := func(s string) string { var b bytes.Buffer; _ = xml.EscapeText(&b, []byte(s)); return b.String() }
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>%s</string><key>ProgramArguments</key><array><string>%s</string><string>log-relay</string><string>proxy</string></array><key>EnvironmentVariables</key><dict><key>HOME</key><string>%s</string><key>PATH</key><string>/usr/bin:/bin</string><key>LADYBOX_CONFIG</key><string>%s</string></dict><key>Umask</key><integer>63</integer><key>RunAtLoad</key><true/></dict></plist>`, escape(label(profile)), escape(executable), escape(Dir(profile)), escape(configPath))

	if err = Write(servicePath(profile), []byte(plist)); err != nil {
		return err
	}
	if runLaunchctl(ctx, "bootstrap", "gui/"+strconv.Itoa(os.Getuid()), servicePath(profile)) != nil {
		return errors.New("无法启动 LadyBox 自带代理核心")
	}
	started = true
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.NewTimer(10 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case <-ctx.Done():
			_ = Stop(profile)
			return ctx.Err()
		case <-deadline.C:
			_ = Stop(profile)
			return errors.New("代理核心启动超时，请查看私有代理日志")
		case <-ticker.C:
			if _, statErr := os.Lstat(sockPath); statErr == nil {
				if err = protectControlSocket(sockPath); err != nil {
					_ = Stop(profile)
					return err
				}
				if Running(ctx, profile, s) {
					return nil
				}
			}
		}
	}
}

func (s Store) dedicatedPorts() []int {
	if len(s.Listeners) == 0 {
		return nil
	}
	ports := make([]int, 0, len(s.Listeners))
	for _, l := range s.Listeners {
		if l.Port > 0 && l.Port != s.Port {
			ports = append(ports, l.Port)
		}
	}
	return ports
}

func checkSinglePortAvailable(port int) bool {
	l, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = l.Close()
	return true
}

// waitPortsAvailable waits briefly (up to maxWait) for the primary and all dedicated
// listener ports to be released after stopping a previous core instance.
func waitPortsAvailable(ctx context.Context, mainPort int, extraPorts []int, maxWait time.Duration) error {
	deadline := time.Now().Add(maxWait)
	for {
		busyPort := 0
		if !checkSinglePortAvailable(mainPort) {
			busyPort = mainPort
		} else {
			for _, p := range extraPorts {
				if !checkSinglePortAvailable(p) {
					busyPort = p
					break
				}
			}
		}
		if busyPort == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			if busyPort == mainPort {
				return errors.New("LadyBox 代理端口已被占用，请更换独立端口")
			}
			return fmt.Errorf("LadyBox 独立出口端口 %d 已被占用，请更换独立端口", busyPort)
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}
