package core

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/remotehost"
)

// WindowsVMProbeTimeout bounds Hyper-V probes for a bound Windows guest.
const WindowsVMProbeTimeout = 15 * time.Second

const (
	controllerRequestTimeout        = 5 * time.Second
	controllerVMRequestTimeout      = WindowsVMProbeTimeout + 5*time.Second
	controllerReleaseRequestTimeout = 2*WindowsVMProbeTimeout + 5*time.Second
	// LocalBootstrapTimeout bounds starting and connecting a local controller.
	LocalBootstrapTimeout = controllerVMRequestTimeout + 12*time.Second
)

// ErrControllerUnavailable indicates no active controller control.json or lock is reachable.
var ErrControllerUnavailable = errors.New("control service is unavailable")

// ControlFile describes the on-disk control.json record written by a running workbench server.
type ControlFile struct {
	Port       int                `json:"port"`
	Token      string             `json:"token"`
	PID        int                `json:"pid"`
	Controller ControllerIdentity `json:"controller"`
}

// LaunchResponse is returned by POST /api/launch to native launchers and CLI helpers.
type LaunchResponse struct {
	ConfigPath     string             `json:"config_path,omitempty"`
	ClientOnly     bool               `json:"client_only,omitempty"`
	DesktopGateway bool               `json:"desktop_gateway,omitempty"`
	URL            string             `json:"url"`
	Controller     ControllerIdentity `json:"controller"`
}

// DesktopCandidate describes a pending connection switch target in the desktop gateway.
type DesktopCandidate struct {
	ID         string                     `json:"id"`
	Mode       string                     `json:"mode"`
	Connection remotehost.ConnectionState `json:"connection"`
}

// ClientContext is returned by GET /api/client/context describing local/remote scope.
type ClientContext struct {
	DesktopGateway  bool                       `json:"desktop_gateway,omitempty"`
	Candidate       *DesktopCandidate          `json:"candidate,omitempty"`
	ClientOnly      bool                       `json:"client_only"`
	Mode            string                     `json:"mode"`
	ClientPlatform  string                     `json:"client_platform"`
	ConnectionID    string                     `json:"connection_id"`
	State           remotehost.ConnectionState `json:"connection"`
	InstanceID      string                     `json:"instance_id,omitempty"`
	HostID          string                     `json:"host_id,omitempty"`
	HostFingerprint string                     `json:"host_fingerprint,omitempty"`
	ServerPlatform  string                     `json:"server_platform"`
	Name            string                     `json:"name,omitempty"`
}

// DesktopConfigPath returns the desktop-entry profile's config.json path for fullConfig.
func DesktopConfigPath(fullConfig string) string {
	return filepath.Join(filepath.Dir(fullConfig), "desktop-entry", "config.json")
}

// LocalControllerID derives the public opaque owner ID from the controller token.
func LocalControllerID(token string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte("desktop-local\x00"+token)))
}

// OpenControllerLock opens profile/control.lock verifying regular file identity.
func OpenControllerLock(profile string, flags int) (*os.File, error) {
	path := filepath.Join(profile, "control.lock")
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return nil, errors.New("控制锁必须是普通文件")
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	f, err := os.OpenFile(path, flags, 0600)
	if err != nil {
		return nil, err
	}
	opened, statErr := f.Stat()
	current, pathErr := os.Lstat(path)
	if statErr != nil || pathErr != nil || !current.Mode().IsRegular() || !os.SameFile(opened, current) {
		_ = f.Close()
		return nil, errors.New("控制锁路径已变化，请重试")
	}
	return f, nil
}

// LockControllerForStart acquires f's lock with brief retry while probes settle.
func LockControllerForStart(f *os.File) error {
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := LockController(f)
		if err == nil || !ControllerLockContended(err) || !time.Now().Before(deadline) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// ControllerLockStatus reports whether profile's controller lock is currently free.
func ControllerLockStatus(profile string) (free bool, err error) {
	f, err := OpenControllerLock(profile, os.O_RDWR)
	if err != nil {
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, err
	}
	defer f.Close()
	if err := LockController(f); err != nil {
		if ControllerLockContended(err) {
			return false, nil
		}
		return false, err
	}
	defer func() { _ = UnlockController(f) }()
	if err := host.ProtectFile(f.Name()); err != nil {
		return false, err
	}
	if err := host.CheckPrivateFile(f.Name()); err != nil {
		return false, err
	}
	return true, nil
}

// ControllerLockFree reports whether profile has no active controller lock holder.
func ControllerLockFree(profile string) bool {
	free, err := ControllerLockStatus(profile)
	return free && err == nil
}

// ControllerRequestBudget extends HTTP client timeout for handlers performing VM probes.
func ControllerRequestBudget(path string) time.Duration {
	switch path {
	case "/api/desktop-local/status", "/api/handoff":
		return controllerVMRequestTimeout
	case "/api/desktop-local/release":
		return controllerReleaseRequestTimeout
	}
	return 0
}

// ControllerClient communicates over authenticated loopback HTTP with a running controller.
type ControllerClient struct {
	Profile      string
	Origin       string
	ConnectionID string
	Record       ControlFile
	Launch       LaunchResponse
	Client       *http.Client
}

type connectionTransport struct {
	base http.RoundTripper
	id   string
}

func (t connectionTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	cp := r.Clone(r.Context())
	cp.Header.Set(ConnectionHeader, t.id)
	return t.base.RoundTrip(cp)
}

func (t connectionTransport) CloseIdleConnections() {
	if closer, ok := t.base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

// OpenController reads profile/control.json and returns an initialized ControllerClient.
func OpenController(profile string) (*ControllerClient, error) {
	path := filepath.Join(profile, "control.json")
	if err := host.CheckPrivateFile(path); err != nil {
		if os.IsNotExist(err) {
			return nil, ErrControllerUnavailable
		}
		return nil, err
	}
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, ErrControllerUnavailable
	}
	if err != nil {
		return nil, err
	}
	var record ControlFile
	if json.Unmarshal(b, &record) != nil || record.Port < 1024 || record.Port > 65535 || len(record.Token) != 64 || record.PID < 1 {
		return nil, errors.New("后台记录无效，请保留现有环境并检查私有配置。")
	}
	jar, _ := cookiejar.New(nil)
	return &ControllerClient{
		Profile: profile,
		Record:  record,
		Origin:  fmt.Sprintf("http://localhost:%d", record.Port),
		Client: &http.Client{
			Timeout:       controllerRequestTimeout,
			Jar:           jar,
			Transport:     &http.Transport{Proxy: nil},
			CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect refused") },
		},
	}, nil
}

// ConnectController connects to profile's controller and exchanges its launcher token for a session URL.
func ConnectController(profile string) (*ControllerClient, error) {
	if ControllerLockFree(profile) {
		return nil, ErrControllerUnavailable
	}
	c, err := OpenController(profile)
	if err != nil {
		if ControllerLockFree(profile) {
			return nil, ErrControllerUnavailable
		}
		return nil, err
	}
	record := c.Record
	status, err := c.Call("POST", "/api/launch", map[string]string{"token": record.Token}, &c.Launch)
	if err != nil {
		c.Close()
		var networkError *url.Error
		if errors.As(err, &networkError) {
			return nil, ErrControllerUnavailable
		}
		return nil, err
	}
	if status != http.StatusOK {
		c.Close()
		if status == http.StatusServiceUnavailable {
			return nil, ErrControllerUnavailable
		}
		if ControllerLockFree(profile) {
			return nil, ErrControllerUnavailable
		}
		return nil, errors.New("无法认证已有后台，未尝试终止或替换它。")
	}
	u, err := url.Parse(c.Launch.URL)
	if err != nil || u.Scheme != "http" || u.Host != fmt.Sprintf("localhost:%d", record.Port) || u.User != nil || u.Fragment == "" {
		c.Close()
		return nil, errors.New("后台返回了无效入口，未连接旧工作台。")
	}
	if c.Launch.Controller.Protocol != 0 && c.Launch.Controller.PID != record.PID {
		c.Close()
		return nil, errors.New("后台身份已变化，请重试连接。")
	}
	return c, nil
}

// WaitControllerReady polls until profile's controller is reachable or its lock is released.
func WaitControllerReady(ctx context.Context, profile string) (*ControllerClient, error) {
	for {
		c, err := ConnectController(profile)
		if !errors.Is(err, ErrControllerUnavailable) {
			return c, err
		}
		free, lockErr := ControllerLockStatus(profile)
		if lockErr != nil {
			return nil, lockErr
		}
		if free {
			return nil, ErrControllerUnavailable
		}
		select {
		case <-ctx.Done():
			return nil, errors.New("本机后台尚未退出或仍未响应，请稍后重试")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Close closes idle connections held by the underlying HTTP client.
func (c *ControllerClient) Close() {
	c.Client.CloseIdleConnections()
}

// SetTrustedViewCookie sets the desktop launcher view proof cookie in c's jar.
func (c *ControllerClient) SetTrustedViewCookie(origin *url.URL) {
	c.Client.Jar.SetCookies(origin, []*http.Cookie{{
		Name:     CookieName + "_" + origin.Port() + "-desktop",
		Value:    TrustedViewProof(c.Record.Token),
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	}})
}

// Call performs a JSON HTTP call against the connected controller.
func (c *ControllerClient) Call(method, path string, input, output any) (int, error) {
	return c.CallContext(context.Background(), method, path, input, output)
}

// CallContext performs a context-bounded JSON HTTP call against the connected controller.
func (c *ControllerClient) CallContext(ctx context.Context, method, path string, input, output any) (int, error) {
	var body []byte
	var err error
	if input != nil {
		body, err = json.Marshal(input)
		if err != nil {
			return 0, err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.Origin+path, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Origin", c.Origin)
	req.Header.Set("Content-Type", "application/json")
	if c.ConnectionID != "" {
		req.Header.Set(ConnectionHeader, c.ConnectionID)
	}
	client := c.Client
	if budget := ControllerRequestBudget(path); client.Timeout != 0 && client.Timeout < budget {
		longer := *client
		longer.Timeout = budget
		client = &longer
	}
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusOK && output != nil {
		if err = json.NewDecoder(io.LimitReader(res.Body, 256<<10)).Decode(output); err != nil {
			return res.StatusCode, errors.New("后台响应无效，未继续更新。")
		}
	}
	return res.StatusCode, nil
}

// BindConnection verifies and binds c to the expected connection generation.
func (c *ControllerClient) BindConnection(expected string) (ClientContext, error) {
	var current ClientContext
	status, err := c.Call("GET", "/api/client/context", nil, &current)
	if err == nil && status == http.StatusNotFound && expected == "" {
		return ClientContext{Mode: "local", ConnectionID: "local"}, nil
	}
	if err != nil || status != http.StatusOK {
		return current, errors.New("无法核对当前文件传递连接")
	}
	if current.DesktopGateway && (expected == "" || current.Mode == "none") {
		return current, errors.New("请先选择工作环境，再重新进行文件操作")
	}
	if current.Mode == "remote" && (expected == "" || current.State.State != "connected") {
		return current, errors.New("远程连接不可用，请重新连接后选择文件")
	}
	if expected != "" && expected != current.ConnectionID {
		return current, errors.New("连接已经切换，请在当前主机重新选择文件")
	}
	c.ConnectionID = current.ConnectionID
	c.Client.Transport = connectionTransport{base: c.Client.Transport, id: current.ConnectionID}
	return current, nil
}

// WaitForExit waits until the controller releases profile/control.lock.
func (c *ControllerClient) WaitForExit() error {
	f, err := OpenControllerLock(c.Profile, os.O_RDWR)
	if err != nil {
		return errors.New("无法确认后台已退出，未继续更新。")
	}
	defer f.Close()
	for i := 0; i < 100; i++ {
		if LockController(f) == nil {
			_ = UnlockController(f)
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("后台尚未退出，未强制结束进程。请稍后重试更新。")
}

// ControllerVMState reports whether profile has any active live guest VM or container owner.
func ControllerVMState(profile string) (bool, error) {
	owners, err := ControllerVMOwners(profile)
	return len(owners) != 0, err
}

// ControllerHasVM is an alias for ControllerVMState.
func ControllerHasVM(profile string) (bool, error) {
	return ControllerVMState(profile)
}

// ControllerVMOwners enumerates active VM or container process owners recorded under profile.
func ControllerVMOwners(profile string) ([]string, error) {
	binding, err := guestos.LoadWindowsProfile(profile)
	if err != nil {
		return nil, err
	}
	if binding != nil {
		if binding.Remote() {
			return nil, nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), WindowsVMProbeTimeout)
		defer cancel()
		state, err := guestos.WindowsVMResources(ctx, profile, 0, 0)
		if err != nil {
			return nil, err
		}
		if state.State == "" {
			return nil, errors.New("无法确认已绑定 Windows 客机的运行状态，现有环境保持不变")
		}
		if state.State == "Off" || state.State == "Saved" {
			return nil, nil
		}
		return []string{fmt.Sprintf("windows/%s/%s", binding.VMID, state.State)}, nil
	}
	if containerenv.Configured(profile) {
		environment, err := containerenv.Load(profile)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		state, err := environment.State(ctx)
		if err != nil || !state.Running {
			return nil, err
		}
		return []string{fmt.Sprintf("%s/%d", state.ContainerID, state.PID)}, nil
	}
	records, err := filepath.Glob(filepath.Join(profile, "state", "lima", "*", "cage-running.json"))
	if err != nil {
		return nil, err
	}
	var owners []string
	for _, path := range records {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var record struct {
			PID     int    `json:"pid"`
			Started string `json:"started"`
		}
		if json.Unmarshal(b, &record) != nil || record.PID <= 0 {
			return nil, errors.New("环境进程记录无效")
		}
		if ProcessExists(record.PID) && cage.ProcessStartMatches(record.PID, record.Started) {
			owners = append(owners, fmt.Sprintf("%s/%d", filepath.Base(filepath.Dir(path)), record.PID))
		}
	}
	return owners, nil
}

// IdentifyLegacyController verifies a legacy controller PID's executable, start time, cwd,
// and loopback TCP listener before allowing an explicit stop-and-update takeover on macOS.
func IdentifyLegacyController(profile string, record ControlFile) (LegacyProcessIdentity, error) {
	refused := errors.New("无法确认旧后台进程身份，未停止任何进程。请保留现有环境并重试更新。")
	if runtime.GOOS != "darwin" || record.PID <= 1 || record.PID == os.Getpid() {
		return LegacyProcessIdentity{}, refused
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	read := func(binary string, args ...string) (string, error) {
		b, err := exec.CommandContext(ctx, binary, args...).Output()
		return strings.TrimSpace(string(b)), err
	}
	pid := strconv.Itoa(record.PID)
	uid, err := read("/bin/ps", "-p", pid, "-o", "uid=")
	if err != nil || uid != strconv.Itoa(os.Getuid()) {
		return LegacyProcessIdentity{}, refused
	}
	started, err := read("/bin/ps", "-p", pid, "-o", "lstart=")
	if err != nil || started == "" {
		return LegacyProcessIdentity{}, refused
	}
	executable, err := read("/bin/ps", "-p", pid, "-o", "comm=")
	if err != nil || !filepath.IsAbs(executable) || filepath.Base(executable) != "cage" {
		return LegacyProcessIdentity{}, refused
	}
	command, err := read("/bin/ps", "-ww", "-p", pid, "-o", "command=")
	if err != nil || command != executable+" serve" {
		return LegacyProcessIdentity{}, refused
	}
	cwd, err := read("/usr/sbin/lsof", "-a", "-p", pid, "-d", "cwd", "-Fn")
	realProfile, pathErr := filepath.EvalSymlinks(profile)
	if err != nil || pathErr != nil || !strings.Contains("\n"+cwd+"\n", "\nn"+realProfile+"\n") {
		return LegacyProcessIdentity{}, refused
	}
	listener, err := read("/usr/sbin/lsof", "-nP", "-a", "-p", pid, fmt.Sprintf("-iTCP:%d", record.Port), "-sTCP:LISTEN", "-Fn")
	if err != nil || !strings.Contains("\n"+listener+"\n", fmt.Sprintf("\nn127.0.0.1:%d\n", record.Port)) {
		return LegacyProcessIdentity{}, refused
	}
	finalStart, err := read("/bin/ps", "-p", pid, "-o", "lstart=")
	if err != nil || finalStart != started {
		return LegacyProcessIdentity{}, refused
	}
	return LegacyProcessIdentity{PID: record.PID, Executable: executable, Started: started}, nil
}

// StartController launches the detached local workbench controller executable for configPath.
func StartController(configPath string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return StartControllerExecutable(configPath, exe)
}

// StartControllerExecutable launches exe as a detached controller for configPath with optional extraEnv.
func StartControllerExecutable(configPath, exe string, extraEnv ...string) error {
	profile := filepath.Dir(configPath)
	if err := host.EnsurePrivateDir(profile); err != nil {
		return err
	}
	cmd := exec.Command(exe, "log-relay", "controller")
	cmd.Dir = profile
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+configPath)
	cmd.Env = append(cmd.Env, extraEnv...)
	DetachController(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
