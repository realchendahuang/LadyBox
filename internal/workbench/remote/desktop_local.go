package remote

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type desktopLocalHostBrowserSyncer interface {
	SyncHostBrowser(ctx context.Context, rawURL, token, mode string) error
}

// DesktopLocal implements DesktopLocalController against a local controller profile and binary.
type DesktopLocal struct {
	config, profile, executable string
	mu                          sync.Mutex
	ownedLaunch                 string
	hostBrowserURL              string
	hostBrowserToken            string
	hostBrowserMode             string
	cleanupCtx                  context.Context
	cleanupCancel               context.CancelFunc
}

// NewDesktopLocalController constructs a local workbench controller adapter for configPath and fullExecutable.
func NewDesktopLocalController(configPath, fullExecutable string) DesktopLocalController {
	cleanupCtx, cleanupCancel := context.WithCancel(context.Background())
	hbURL, hbToken, hbMode := envHostBrowserTuple()
	return &DesktopLocal{
		config:           configPath,
		profile:          filepath.Dir(configPath),
		executable:       fullExecutable,
		hostBrowserURL:   hbURL,
		hostBrowserToken: hbToken,
		hostBrowserMode:  hbMode,
		cleanupCtx:       cleanupCtx,
		cleanupCancel:    cleanupCancel,
	}
}

// SyncHostBrowser stores the latest host Electron browser endpoint and pushes it
// immediately to any already-running local workload controller for hot-reconnect.
func (d *DesktopLocal) SyncHostBrowser(ctx context.Context, rawURL, token, mode string) error {
	rawURL = strings.TrimSpace(rawURL)
	token = strings.TrimSpace(token)
	mode = strings.TrimSpace(mode)
	if rawURL == "" || token == "" {
		return nil
	}
	if mode == "" {
		mode = "electron"
	}
	d.mu.Lock()
	d.hostBrowserURL = rawURL
	d.hostBrowserToken = token
	d.hostBrowserMode = mode
	d.mu.Unlock()

	c, err := core.OpenController(d.profile)
	if errors.Is(err, core.ErrControllerUnavailable) {
		return nil
	}
	if err != nil {
		return err
	}
	defer c.Close()
	syncCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err = localControl(syncCtx, c, "host-browser", DesktopLocalRequest{
		HostBrowserURL:   rawURL,
		HostBrowserToken: token,
		HostBrowserMode:  mode,
	})
	return err
}

func (d *DesktopLocal) hostBrowserConfig() (rawURL, token, mode string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.hostBrowserURL, d.hostBrowserToken, d.hostBrowserMode
}

// CancelBackgroundCleanup cancels any in-flight asynchronous failed-launch cleanup loops.
func (d *DesktopLocal) CancelBackgroundCleanup() {
	d.mu.Lock()
	cancel := d.cleanupCancel
	d.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (d *DesktopLocal) cleanupBaseContext() context.Context {
	d.mu.Lock()
	ctx := d.cleanupCtx
	d.mu.Unlock()
	if ctx != nil {
		return ctx
	}
	return context.Background()
}

func (d *DesktopLocal) available() bool {
	info, err := os.Stat(d.executable)
	return filepath.IsAbs(d.executable) && err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0
}

func localControl(ctx context.Context, c *core.ControllerClient, action string, input DesktopLocalRequest) (DesktopLocalReply, error) {
	var reply DesktopLocalReply
	input.Token = c.Record.Token
	status, err := c.CallContext(ctx, http.MethodPost, "/api/desktop-local/"+action, input, &reply)
	if err != nil {
		return reply, err
	}
	switch status {
	case http.StatusOK:
		if action == "status" && (reply.OwnerID != core.LocalControllerID(c.Record.Token) ||
			reply.Identity.PID != c.Record.PID ||
			reply.Identity.Protocol != core.ControlProtocol ||
			!reply.Identity.Matches(c.Record.Controller) ||
			!core.IsValidRemoteInstanceID(reply.InstanceID)) {
			return reply, errors.New("无法确认本机控制服务身份")
		}
		return reply, nil
	case http.StatusLocked:
		return reply, errors.New("旧版后台账户尚未解锁，请先在原窗口解锁后再切换")
	case http.StatusNotFound:
		return reply, errors.New("当前本机后台版本不支持环境切换，请先在原工作台保存任务并完成后台更新")
	case http.StatusConflict:
		return reply, errors.New("本机仍有操作或状态已变化，请重新确认")
	default:
		return reply, errors.New("本机控制服务未接受此操作")
	}
}

// offlineStatus uses only existing private records. A live lock, orphan VM,
// or proxy without a reachable controller is unknown, never a released state.
func (d *DesktopLocal) offlineStatus(ctx context.Context, available bool) DesktopLocalStatus {
	st := DesktopLocalStatus{Available: available, Message: "本机状态待确认，请返回本机检查已有后台"}
	free, err := core.ControllerLockStatus(d.profile)
	if err != nil {
		st.Message = "无法检查本机控制锁或修复旧版权限，请检查配置目录的访问权限：" + err.Error()
		return st
	}
	if !free {
		st.ServiceRunning = true
		return st
	}
	running, err := core.ControllerVMState(d.profile)
	if err != nil || running {
		st.Running = running
		return st
	}
	if managedproxy.ConfirmStopped(ctx, d.profile) != nil {
		return st
	}
	st.Known, st.Message = true, ""
	return st
}

// Status reports the local controller availability, active workload, and identity.
func (d *DesktopLocal) Status(ctx context.Context) (DesktopLocalStatus, error) {
	available := d.available()
	free, lockErr := core.ControllerLockStatus(d.profile)
	if free || lockErr != nil {
		return d.offlineStatus(ctx, available), nil
	}
	c, err := core.OpenController(d.profile)
	if errors.Is(err, core.ErrControllerUnavailable) {
		return d.offlineStatus(ctx, available), nil
	}
	if err != nil {
		return DesktopLocalStatus{Available: available, Message: "本机后台记录无效，请检查本机配置"}, nil
	}
	defer c.Close()
	view, err := localControl(ctx, c, "status", DesktopLocalRequest{})
	if err != nil {
		if !core.ProcessExists(c.Record.PID) {
			return d.offlineStatus(ctx, available), nil
		}
		return DesktopLocalStatus{Available: available, ServiceRunning: true, Message: "无法确认已有本机后台的状态或版本"}, nil
	}
	view.Available = available
	return view.DesktopLocalStatus, nil
}

// Connect starts or attaches to the local workbench controller and returns an authenticated client session.
func (d *DesktopLocal) Connect(ctx context.Context) (_ *Session, returned error) {
	st, err := d.Status(ctx)
	if err != nil {
		return nil, err
	}
	if !st.Available {
		return nil, errors.New("此安装缺少本机运行组件")
	}
	if !st.Known && st.ServiceRunning && st.ControllerID == "" {
		wait, cancel := context.WithTimeout(ctx, 12*time.Second)
		c, waitErr := core.WaitControllerReady(wait, d.profile)
		cancel()
		if c != nil {
			c.Close()
		}
		if waitErr != nil && !errors.Is(waitErr, core.ErrControllerUnavailable) {
			return nil, waitErr
		}
		st, err = d.Status(ctx)
		if err != nil {
			return nil, err
		}
	}
	if !st.Known && st.ServiceRunning && st.ControllerID == "" {
		handed, err := d.handoffOldLocal(ctx)
		if err != nil {
			return nil, err
		}
		if handed {
			st, err = d.Status(ctx)
			if err != nil || !st.Known || st.ServiceRunning {
				return nil, errors.New("已有本机服务尚未完全退出，请刷新状态后重试")
			}
		}
	}
	// Explicit local selection may reattach an orphan workload to its owner.
	// A live or inaccessible lock with no reachable service cannot be taken over.
	if !st.Known && !st.ServiceRunning && !core.ControllerLockFree(d.profile) {
		return nil, errors.New(st.Message)
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	var launchID string
	if !st.ServiceRunning {
		launchID = core.RandomToken()
		extraEnv := []string{"CAGE_DESKTOP_START_ID=" + launchID}
		if hbURL, hbToken, hbMode := d.hostBrowserConfig(); hbURL != "" && hbToken != "" {
			extraEnv = append(extraEnv,
				"CAGE_HOST_BROWSER_URL="+hbURL,
				"CAGE_HOST_BROWSER_TOKEN="+hbToken,
				"CAGE_HOST_BROWSER_MODE="+hbMode,
			)
		}
		if err = core.StartControllerExecutable(d.config, d.executable, extraEnv...); err != nil {
			return nil, err
		}
		defer func() {
			if returned != nil {
				go d.releaseFailedLaunch(launchID)
			}
		}()
	}
	bootstrap, cancel := context.WithTimeout(ctx, localBootstrapTimeout)
	defer cancel()
	for {
		c, err := core.OpenController(d.profile)
		if err == nil {
			view, probeErr := localControl(bootstrap, c, "status", DesktopLocalRequest{})
			if probeErr == nil {
				defer c.Close()
				if st.ControllerID != "" && view.ControllerID != st.ControllerID {
					return nil, errors.New("本机后台已变化，请重新选择")
				}
				if hbURL, hbToken, hbMode := d.hostBrowserConfig(); hbURL != "" && hbToken != "" {
					_, _ = localControl(bootstrap, c, "host-browser", DesktopLocalRequest{
						HostBrowserURL:   hbURL,
						HostBrowserToken: hbToken,
						HostBrowserMode:  hbMode,
					})
				}
				life := ctx
				if launchID != "" && view.LaunchID == launchID {
					life = context.WithValue(ctx, localLaunchKey{}, launchID)
				}
				session, err := d.localSession(life, bootstrap, c, view)
				if err == nil {
					if launchID != "" && view.LaunchID == launchID {
						d.mu.Lock()
						d.ownedLaunch = launchID
						d.mu.Unlock()
					} else if launchID == "" && view.LaunchID != "" {
						// Adopt an existing desktop-launched local controller (e.g. kept
						// running across a previous "keep running and quit" exit) while
						// never adopting independently started CLI controllers.
						d.mu.Lock()
						d.ownedLaunch = view.LaunchID
						d.mu.Unlock()
					}
				}
				return session, err
			}
			c.Close()
			if launchID == "" {
				return nil, probeErr
			}
		} else if launchID == "" && !errors.Is(err, core.ErrControllerUnavailable) {
			return nil, err
		}
		select {
		case <-bootstrap.Done():
			return nil, errors.New("无法连接本机控制服务，请检查本机状态")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

type localLaunchKey struct{}

// ReleaseOwnedIdle shuts down an idle local controller only if it was started by a desktop gateway.
func (d *DesktopLocal) ReleaseOwnedIdle(ctx context.Context, expected DesktopLocalStatus) (bool, error) {
	d.mu.Lock()
	id := d.ownedLaunch
	d.mu.Unlock()
	if id == "" {
		return false, nil
	}
	c, err := core.OpenController(d.profile)
	if errors.Is(err, core.ErrControllerUnavailable) {
		d.mu.Lock()
		if d.ownedLaunch == id {
			d.ownedLaunch = ""
		}
		d.mu.Unlock()
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer c.Close()
	view, err := localControl(ctx, c, "status", DesktopLocalRequest{})
	if err != nil {
		return false, err
	}
	if view.LaunchID != id {
		return false, nil
	}
	if !expected.Known || !view.Known || view.ControllerID != expected.ControllerID || view.Busy || view.Running || view.LiveTerminals > 0 {
		return false, errors.New("本机后台或任务状态已变化，请重新确认")
	}
	if err := d.Release(ctx, expected, false); err != nil {
		return false, err
	}
	d.mu.Lock()
	if d.ownedLaunch == id {
		d.ownedLaunch = ""
	}
	d.mu.Unlock()
	return true, nil
}

// ReleaseUnused handles a prepared local view that the user never entered.
// A previous controller, including an idle one, belongs to its original owner.
func (d *DesktopLocal) ReleaseUnused(ctx context.Context, session *Session) error {
	if session == nil || session.Context == nil {
		return nil
	}
	id, _ := session.Context.Value(localLaunchKey{}).(string)
	if id == "" {
		return nil
	}
	c, err := core.OpenController(d.profile)
	if errors.Is(err, core.ErrControllerUnavailable) {
		return nil
	}
	if err != nil {
		return err
	}
	defer c.Close()
	view, err := localControl(ctx, c, "status", DesktopLocalRequest{})
	if err != nil {
		return err
	}
	if view.LaunchID != id || !view.Known || view.Busy || view.Running || view.LiveTerminals > 0 {
		return nil
	}
	return d.Release(ctx, view.DesktopLocalStatus, false)
}

// The process started for a cancelled handshake may publish its record after
// cancellation. Only hand off a controller bearing this launcher's own nonce,
// and run asynchronously bound to the gateway's cleanup lifecycle so Connect()
// never stalls CancelCandidate/Disconnect/close under DesktopGateway.change.
func (d *DesktopLocal) releaseFailedLaunch(id string) {
	ctx, cancel := context.WithTimeout(d.cleanupBaseContext(), localBootstrapTimeout)
	defer cancel()
	for ctx.Err() == nil {
		d.mu.Lock()
		adopted := d.ownedLaunch == id
		d.mu.Unlock()
		if adopted {
			return
		}
		c, err := core.OpenController(d.profile)
		if err == nil {
			view, err := localControl(ctx, c, "status", DesktopLocalRequest{})
			c.Close()
			if err == nil {
				d.mu.Lock()
				adopted = d.ownedLaunch == id
				d.mu.Unlock()
				if !adopted && view.LaunchID == id && view.Known && !view.Busy && !view.Running && view.LiveTerminals == 0 {
					_ = d.Release(ctx, view.DesktopLocalStatus, false)
				}
				return
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(150 * time.Millisecond):
		}
	}
}

func (d *DesktopLocal) localSession(life, bootstrap context.Context, c *core.ControllerClient, view DesktopLocalReply) (*Session, error) {
	var launch core.LaunchResponse
	status, err := c.CallContext(bootstrap, http.MethodPost, "/api/launch", map[string]string{"token": c.Record.Token}, &launch)
	if err != nil || status != http.StatusOK || launch.Controller != view.Identity {
		return nil, errors.New("本机后台身份已变化，请重新选择")
	}
	u, err := url.Parse(launch.URL)
	if err != nil || u.Scheme+"://"+u.Host != c.Origin || u.User != nil || u.Fragment == "" {
		return nil, errors.New("本机连接入口无效")
	}
	status, err = c.CallContext(bootstrap, http.MethodPost, "/api/session", map[string]string{"token": u.Fragment}, nil)
	if err != nil || status != http.StatusOK {
		return nil, errors.New("本机会话认证失败")
	}
	var m RemoteEntry
	status, err = c.CallContext(bootstrap, http.MethodGet, "/api/remote/manifest", nil, &m)
	if err != nil || status != http.StatusOK || m.InstanceID != view.InstanceID || m.APIProtocol != core.RemoteAPIProtocol || m.Origin != c.Origin || m.Platform != "darwin" {
		return nil, errors.New("本机工作台版本或环境身份不符")
	}
	manifest := core.PublicManifest{
		APIProtocol:  m.APIProtocol,
		InstanceID:   m.InstanceID,
		Version:      m.Version,
		Platform:     m.Platform,
		Runtime:      m.Runtime,
		Capabilities: m.Capabilities,
	}
	c.Client.Jar.SetCookies(u, []*http.Cookie{{
		Name:     core.SessionCookieName(c.Origin) + "-desktop",
		Value:    core.TrustedViewProof(c.Record.Token),
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	}})
	return LocalSession(life, c.Origin, manifest, c.Client.Jar)
}

// Release instructs the running local controller to optionally stop active workloads and exit cleanly.
func (d *DesktopLocal) Release(ctx context.Context, expected DesktopLocalStatus, stop bool) error {
	if !expected.Known || !expected.ServiceRunning || expected.ControllerID == "" {
		return errors.New("请先确认本机控制服务身份")
	}
	c, err := core.OpenController(d.profile)
	if err != nil {
		return errors.New("本机控制服务已变化，请刷新后重试")
	}
	defer c.Close()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	request := DesktopLocalRequest{
		ControllerID: expected.ControllerID,
		Stop:         stop,
		Running:      expected.Running,
		Terminals:    expected.LiveTerminals,
	}
	reply, err := localControl(ctx, c, "release", request)
	if err != nil {
		return err
	}
	if reply.JobRunning {
		jobID := reply.JobID
		if jobID == "" || !stop {
			return errors.New("本机停止作业身份无效")
		}
		for {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(150 * time.Millisecond):
			}
			view, err := localControl(ctx, c, "status", DesktopLocalRequest{})
			if err != nil {
				return err
			}
			if view.JobID != jobID || view.JobFailed {
				return errors.New("本机停止作业已变化或失败，请回到本机确认状态")
			}
			if view.JobRunning {
				continue
			}
			if !view.Known || view.Busy || view.Running || view.LiveTerminals != 0 {
				return errors.New("本机工作尚未完全停止")
			}
			_, err = localControl(ctx, c, "release", DesktopLocalRequest{ControllerID: view.ControllerID, JobID: jobID})
			if err != nil {
				return err
			}
			break
		}
	}
	if err = c.WaitForExit(); err != nil {
		return err
	}
	for core.ProcessExists(c.Record.PID) {
		select {
		case <-ctx.Done():
			return errors.New("本机控制进程仍未退出")
		case <-time.After(75 * time.Millisecond):
		}
	}
	// Unlike a cold selector probe, this explicit release may query an existing
	// local VM runtime to verify that its workload actually stopped.
	if _, err := os.Lstat(filepath.Join(d.profile, "control.json")); !os.IsNotExist(err) || !core.ControllerLockFree(d.profile) {
		return errors.New("本机控制服务状态已变化，请重新确认")
	}
	if running, err := core.ControllerVMState(d.profile); err != nil || running || managedproxy.ConfirmStopped(ctx, d.profile) != nil {
		return errors.New("本机资源状态待确认")
	}
	return nil
}
