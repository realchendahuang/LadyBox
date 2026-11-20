package remote

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"runtime"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

// DesktopLocalController abstracts probing, attaching to, and gracefully releasing the local workbench process.
type DesktopLocalController interface {
	Status(context.Context) (DesktopLocalStatus, error)
	Connect(context.Context) (*remotehost.Session, error)
	Release(context.Context, DesktopLocalStatus, bool) error
	ReleaseOwnedIdle(context.Context, DesktopLocalStatus) (bool, error)
}

// DesktopLocalStatus summarizes the current local workbench lock, VM ownership, and live terminal workload.
type DesktopLocalStatus struct {
	Available      bool   `json:"available"`
	Known          bool   `json:"known"`
	ServiceRunning bool   `json:"service_running"`
	Running        bool   `json:"running"`
	Busy           bool   `json:"busy"`
	LiveTerminals  int    `json:"live_terminals"`
	ControllerID   string `json:"controller_id,omitempty"`
	Message        string `json:"message,omitempty"`
}

var (
	// ErrViewChanged indicates the selected connection generation is stale or closed.
	ErrViewChanged = errors.New("工作环境已切换，请刷新后重试")
	// ErrCandidateChanged indicates the pending candidate connection is stale or missing.
	ErrCandidateChanged = errors.New("候选连接已取消或发生变化，请重新选择")
)

// SwitchRequest describes a desktop gateway connection preparation, commit, cancel, or release operation.
type SwitchRequest struct {
	ConnectionID      string `json:"connection_id"`
	CandidateID       string `json:"candidate_id,omitempty"`
	Mode              string `json:"mode,omitempty"`
	HostID            string `json:"host_id,omitempty"`
	Deploy            bool   `json:"deploy,omitempty"`
	Passphrase        string `json:"passphrase,omitempty"`
	LocalAction       string `json:"local_action,omitempty"`
	LocalControllerID string `json:"local_controller_id,omitempty"`
}

// One target per connection generation. An SSH candidate has its own manager,
// so opening a second host never closes or reroutes the current workbench.
type desktopTarget struct {
	id, mode string
	remote   *remotehost.Manager
	ctx      context.Context
	cancel   context.CancelFunc
	localEG  errgroup.Group
	mu       sync.Mutex
	session  *remotehost.Session
	localErr error
}

func (t *desktopTarget) state() remotehost.ConnectionState {
	if t.remote != nil {
		return t.remote.Snapshot()
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	state := remotehost.ConnectionState{
		State:        "connecting",
		ConnectionID: t.id,
		Phase:        "local_connect",
		Message:      "正在连接本机工作台",
	}
	switch {
	case t.localErr != nil:
		state.State, state.Phase, state.ErrorCode, state.Message = "failed", "", "local_unavailable", t.localErr.Error()
	case t.session != nil && t.session.Context.Err() == nil:
		manifest := t.session.Manifest
		state.State, state.Phase, state.Message = "connected", "", "已连接本机环境"
		state.InstanceID, state.Manifest = manifest.InstanceID, &manifest
	case t.session != nil || t.ctx.Err() != nil:
		state.State, state.Phase, state.ErrorCode, state.Message = "failed", "", "connection_lost", "本机工作台连接已断开，请重新连接"
	}
	return state
}

func (t *desktopTarget) acquire() (*remotehost.Session, error) {
	if t.remote != nil {
		return t.remote.Acquire(t.id)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.session == nil || t.ctx.Err() != nil || t.session.Context.Err() != nil {
		return nil, errors.New("本机工作台尚未连接")
	}
	return t.session, nil
}

func (t *desktopTarget) close() {
	if t == nil {
		return
	}
	t.cancel()
	if t.remote != nil {
		_ = t.remote.Close()
		return
	}
	_ = t.localEG.Wait()
	t.mu.Lock()
	s := t.session
	t.mu.Unlock()
	if s != nil {
		_ = s.Close()
	}
}

func (t *desktopTarget) candidate() *core.DesktopCandidate {
	if t == nil {
		return nil
	}
	return &core.DesktopCandidate{ID: t.id, Mode: t.mode, Connection: t.state()}
}

// DesktopGateway coordinates candidate handshakes and atomic switching between local and remote environments.
type DesktopGateway struct {
	// A slow stop can serialize selection changes, but status and requests for
	// the current workbench must remain available while it finishes.
	change          sync.Mutex
	mu              sync.RWMutex
	store           *remotehost.Store
	local           DesktopLocalController
	logger          *slog.Logger
	generation      string
	active, pending *desktopTarget
	closed          bool
	departing       bool
}

func newDesktopGateway(store *remotehost.Store, local DesktopLocalController, logger *slog.Logger) *DesktopGateway {
	if logger == nil {
		logger = core.NewDomainLogger(nil, "remote")
	}
	return &DesktopGateway{
		store:      store,
		local:      local,
		logger:     logger,
		generation: core.RandomToken(),
	}
}

// Generation returns the gateway's active instance generation identifier.
func (d *DesktopGateway) Generation() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.generation
}

// SetActiveSessionForTest installs a connected local desktop target for integration tests.
func (d *DesktopGateway) SetActiveSessionForTest(ctx context.Context, session *remotehost.Session) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	cctx, cancel := context.WithCancel(ctx)
	d.active = &desktopTarget{
		id:      d.generation,
		mode:    "local",
		ctx:     cctx,
		cancel:  cancel,
		session: session,
	}
	return d.generation
}

// Context returns a snapshot of the gateway's active and pending connection state.
func (d *DesktopGateway) Context() core.ClientContext {
	d.mu.RLock()
	generation, active, pending := d.generation, d.active, d.pending
	d.mu.RUnlock()
	c := core.ClientContext{
		DesktopGateway: true,
		Mode:           "none",
		ConnectionID:   generation,
		ClientPlatform: runtime.GOOS,
		State:          remotehost.ConnectionState{State: "disconnected"},
		Candidate:      pending.candidate(),
	}
	if active == nil {
		return c
	}
	c.Mode, c.State = active.mode, active.state()
	c.HostID, c.InstanceID = c.State.HostID, c.State.InstanceID
	if active.mode == "local" {
		c.Name, c.ServerPlatform = "本机环境", runtime.GOOS
	} else {
		c.ServerPlatform = "linux"
		if p, err := d.store.Get(c.HostID); err == nil {
			c.Name = p.Name
			c.ServerPlatform = p.Platform
			if p.HostKey != nil {
				c.HostFingerprint = p.HostKey.Fingerprint
			}
		}
	}
	if c.State.Manifest != nil {
		c.ServerPlatform = c.State.Manifest.Platform
	}
	return c
}

func (d *DesktopGateway) checkGeneration(id string) error {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed || id == "" || id != d.generation {
		return ErrViewChanged
	}
	return nil
}

// Prepare initiates a candidate connection while keeping the active view intact.
func (d *DesktopGateway) Prepare(in SwitchRequest) (*core.DesktopCandidate, error) {
	d.change.Lock()
	defer d.change.Unlock()
	if err := d.checkGeneration(in.ConnectionID); err != nil {
		return nil, err
	}
	if d.pending != nil {
		return nil, errors.New("请先取消当前候选连接")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t := &desktopTarget{mode: in.Mode, ctx: ctx, cancel: cancel}
	switch in.Mode {
	case "remote":
		t.remote = remotehost.NewManager(d.store)
		secret := []byte(in.Passphrase)
		st, err := t.remote.Connect(in.HostID, remotehost.ConnectSecrets{Passphrase: secret, Deploy: in.Deploy})
		clear(secret)
		if err != nil {
			t.close()
			return nil, err
		}
		t.id = st.ConnectionID
	case "local":
		if d.active != nil && d.active.mode == "local" && d.active.state().State == "connected" {
			t.close()
			return nil, errors.New("已连接当前本机工作台")
		}
		t.id = core.RandomToken()
		if d.local == nil {
			t.close()
			return nil, errors.New("本机运行组件不可用")
		}
		t.localEG.Go(func() error {
			session, err := d.local.Connect(ctx)
			t.mu.Lock()
			t.session, t.localErr = session, err
			t.mu.Unlock()
			return nil
		})
	default:
		t.close()
		return nil, errors.New("请选择本机或远程主机")
	}
	d.mu.Lock()
	d.pending = t
	d.mu.Unlock()
	return t.candidate(), nil
}

func (d *DesktopGateway) matchesCandidate(in SwitchRequest) (*desktopTarget, error) {
	if err := d.checkGeneration(in.ConnectionID); err != nil {
		return nil, err
	}
	if d.pending == nil || in.CandidateID == "" || in.CandidateID != d.pending.id {
		return nil, ErrCandidateChanged
	}
	return d.pending, nil
}

// CancelCandidate discards the pending candidate connection without disturbing the active view.
func (d *DesktopGateway) CancelCandidate(in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	t, err := d.matchesCandidate(in)
	if err != nil {
		return err
	}
	d.mu.Lock()
	d.pending = nil
	d.mu.Unlock()
	d.discard(t)
	return nil
}

// A cancelled local candidate may have started an idle controller. Its owner
// can release that exact fresh process after rechecking its private launch ID.
func (d *DesktopGateway) discard(t *desktopTarget) {
	t.close()
	if t == nil || t.mode != "local" || t.session == nil {
		return
	}
	if owner, ok := d.local.(interface {
		ReleaseUnused(context.Context, *remotehost.Session) error
	}); ok {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := owner.ReleaseUnused(ctx, t.session); err != nil {
			d.logger.Warn("取消本机候选后未能确认空闲服务已释放", slog.Any("err", err))
		}
	}
}

func (d *DesktopGateway) stopLocal(ctx context.Context, expected string) error {
	if d.local == nil || expected == "" {
		return errors.New("无法确认本机后台身份，请刷新本机状态")
	}
	st, err := d.local.Status(ctx)
	if err != nil {
		return err
	}
	if !st.Known || st.ControllerID != expected {
		return errors.New("本机后台已变化，请刷新状态后再停止")
	}
	return d.local.Release(ctx, st, true)
}

// StopLocalCard stops the local workbench directly from the selector card.
func (d *DesktopGateway) StopLocalCard(ctx context.Context, in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	if err := d.checkGeneration(in.ConnectionID); err != nil {
		return err
	}
	selected := d.active != nil && d.active.mode == "local"
	if selected {
		resume := d.freezeView()
		defer resume()
	}
	if err := d.stopLocal(ctx, in.LocalControllerID); err != nil {
		return err
	}
	if selected {
		d.clearSelection()
	}
	return nil
}

func (d *DesktopGateway) leaveLocal(ctx context.Context, in SwitchRequest, _ *desktopTarget) error {
	switch in.LocalAction {
	case "stop":
		return d.stopLocal(ctx, in.LocalControllerID)
	case "keep":
		return nil
	case "", "auto":
		if d.local == nil {
			return nil
		}
		st, err := d.local.Status(ctx)
		if err != nil || !st.Known || st.Running || st.Busy || st.LiveTerminals > 0 {
			return errors.New("本机环境可能仍有任务，请选择保留运行或停止本机")
		}
		if !st.ServiceRunning {
			return nil
		}
		_, err = d.local.ReleaseOwnedIdle(ctx, st)
		return err
	default:
		return errors.New("本机处理方式无效")
	}
}

// Commit promotes the pending candidate to become the active connection generation.
func (d *DesktopGateway) Commit(ctx context.Context, in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	t, err := d.matchesCandidate(in)
	if err != nil {
		return err
	}
	if _, err = t.acquire(); err != nil {
		return errors.New("候选工作台尚未连接，当前工作台已保留")
	}
	old := d.active
	if old != nil && old.mode == "local" {
		resume := d.freezeView()
		defer resume()
	}
	if t.mode == "remote" {
		if err = d.leaveLocal(ctx, in, old); err != nil {
			return err
		}
	}
	if _, err = t.acquire(); err != nil {
		return errors.New("候选工作台连接已中断，请重新连接")
	}
	d.mu.Lock()
	d.generation, d.active, d.pending = t.id, t, nil
	d.mu.Unlock()
	old.close()
	return nil
}

// While a confirmed switch releases or suspends the old controller, another
// window must not start new work through that view. A failed commit reopens
// admission to the same generation.
func (d *DesktopGateway) freezeView() func() {
	d.mu.Lock()
	d.departing = true
	d.mu.Unlock()
	return func() {
		d.mu.Lock()
		d.departing = false
		d.mu.Unlock()
	}
}

// Disconnect clears the active and pending gateway selection for the matching connection generation.
func (d *DesktopGateway) Disconnect(_ context.Context, in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	if err := d.checkGeneration(in.ConnectionID); err != nil {
		return err
	}
	d.clearSelection()
	return nil
}

// Called with change locked. Invalidate before closing transports so stale
// callbacks cannot submit commands to a newly chosen target.
func (d *DesktopGateway) clearSelection() {
	d.mu.Lock()
	old, pending := d.active, d.pending
	d.active, d.pending, d.generation = nil, nil, core.RandomToken()
	d.mu.Unlock()
	d.discard(old)
	d.discard(pending)
}

func (d *DesktopGateway) acquire(id string) (*remotehost.Session, bool, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed || d.active == nil {
		return nil, false, ErrViewChanged
	}
	if d.departing || id == "" || id != d.generation {
		return nil, d.active.mode == "remote", ErrViewChanged
	}
	session, err := d.active.acquire()
	return session, d.active.mode == "remote", err
}

func (d *DesktopGateway) close() {
	d.change.Lock()
	defer d.change.Unlock()
	if d.closed {
		return
	}
	d.mu.Lock()
	d.closed = true
	d.mu.Unlock()
	d.clearSelection()
}

// SetActiveRemoteForTest installs an active remote session directly for cross-package integration tests.
func (d *DesktopGateway) SetActiveRemoteForTest(id string, session *remotehost.Session) {
	ctx, cancel := context.WithCancel(session.Context)
	d.mu.Lock()
	d.generation = id
	d.active = &desktopTarget{id: id, mode: "remote", ctx: ctx, cancel: cancel, session: session}
	d.mu.Unlock()
}

func (d *DesktopGateway) localStatusHandler(c *gin.Context) {
	if d.local == nil {
		c.JSON(http.StatusOK, DesktopLocalStatus{Known: true})
		return
	}
	st, err := d.local.Status(c.Request.Context())
	if err != nil {
		core.AbortError(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	c.JSON(http.StatusOK, st)
}

func (d *DesktopGateway) switchActionHandler(action string) gin.HandlerFunc {
	return func(c *gin.Context) {
		var in SwitchRequest
		if !core.ReadJSON(c, &in) {
			return
		}
		switch action {
		case "candidate":
			candidate, err := d.Prepare(in)
			if err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
			c.JSON(http.StatusAccepted, candidate)
			return
		case "commit":
			if err := d.Commit(c.Request.Context(), in); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
		case "cancel":
			if err := d.CancelCandidate(in); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
		case "disconnect":
			if err := d.Disconnect(c.Request.Context(), in); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
		case "local-stop":
			if err := d.StopLocalCard(c.Request.Context(), in); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
		default:
			core.AbortError(c, http.StatusNotFound, "Not found")
			return
		}
		c.JSON(http.StatusOK, d.Context())
	}
}
