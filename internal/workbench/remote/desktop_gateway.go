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
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

// DesktopLocalController abstracts probing, attaching to, and gracefully releasing the local workbench process.
type DesktopLocalController interface {
	Status(context.Context) (DesktopLocalStatus, error)
	Connect(context.Context) (*Session, error)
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
	LocalAction       string `json:"local_action,omitempty"`
	LocalControllerID string `json:"local_controller_id,omitempty"`
}

type desktopTarget struct {
	id, mode       string
	prevGeneration string
	ctx            context.Context
	cancel         context.CancelFunc
	localEG        errgroup.Group
	mu             sync.Mutex
	session        *Session
	localErr       error
	waiters        int // guarded by DesktopGateway.change
}

func (t *desktopTarget) state() core.ConnectionState {
	t.mu.Lock()
	defer t.mu.Unlock()
	state := core.ConnectionState{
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

func (t *desktopTarget) acquire() (*Session, error) {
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

// DesktopGateway coordinates candidate handshakes and atomic switching to the local workbench.
type DesktopGateway struct {
	// A slow stop can serialize selection changes, but status and requests for
	// the current workbench must remain available while it finishes.
	change             sync.Mutex
	mu                 sync.RWMutex
	local              DesktopLocalController
	onSelectionChanged func()
	logger             *slog.Logger
	ctx                context.Context
	cancel             context.CancelFunc
	generation         string
	active, pending    *desktopTarget
	closed             bool
	departing          bool
}

func newDesktopGateway(local DesktopLocalController, onSelectionChanged func(), logger *slog.Logger) *DesktopGateway {
	if logger == nil {
		logger = core.NewDomainLogger(nil, "remote")
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &DesktopGateway{
		local:              local,
		onSelectionChanged: onSelectionChanged,
		logger:             logger,
		ctx:                ctx,
		cancel:             cancel,
		generation:         core.RandomToken(),
	}
}

// SetOnSelectionChanged registers a callback invoked whenever the gateway disconnects or switches its active workload.
func (d *DesktopGateway) SetOnSelectionChanged(fn func()) {
	d.mu.Lock()
	d.onSelectionChanged = fn
	d.mu.Unlock()
}

// Generation returns the gateway's active instance generation identifier.
func (d *DesktopGateway) Generation() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.generation
}

// SetActiveSessionForTest installs a connected local desktop target for integration tests.
func (d *DesktopGateway) SetActiveSessionForTest(ctx context.Context, session *Session) string {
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
		State:          core.ConnectionState{State: "disconnected"},
		Candidate:      pending.candidate(),
	}
	if active == nil {
		return c
	}
	c.Mode, c.State = active.mode, active.state()
	c.InstanceID = c.State.InstanceID
	c.Name, c.ServerPlatform = "本机环境", runtime.GOOS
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

// Prepare initiates a local candidate connection while keeping the active view intact.
// Concurrent windows requesting the same in-flight target reuse the existing candidate
// instead of cancelling each other or failing with 409.
func (d *DesktopGateway) Prepare(in SwitchRequest) (*core.DesktopCandidate, error) {
	d.change.Lock()
	defer d.change.Unlock()
	if err := d.checkGeneration(in.ConnectionID); err != nil {
		return nil, err
	}
	if in.Mode != "local" {
		return nil, errors.New("当前仅支持连接本机工作环境")
	}
	if d.pending != nil {
		if d.pending.mode == in.Mode {
			if st := d.pending.state().State; st == "connecting" || st == "connected" {
				d.pending.waiters++
				return d.pending.candidate(), nil
			}
		}
		return nil, errors.New("请先取消当前候选连接")
	}
	d.mu.RLock()
	active := d.active
	d.mu.RUnlock()
	if active != nil && active.mode == "local" && active.state().State == "connected" {
		return nil, errors.New("已连接当前本机工作台")
	}
	ctx, cancel := context.WithCancel(d.ctx)
	t := &desktopTarget{id: core.RandomToken(), mode: "local", prevGeneration: in.ConnectionID, ctx: ctx, cancel: cancel, waiters: 1}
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

// CancelCandidate decrements the pending candidate's waiter refcount and discards
// the candidate only once no waiters remain (or if it has already failed), without
// disturbing the active view.
func (d *DesktopGateway) CancelCandidate(in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	t, err := d.matchesCandidate(in)
	if err != nil {
		return err
	}
	if t.waiters > 0 {
		t.waiters--
	}
	if t.waiters > 0 && t.state().State != "failed" {
		return nil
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
	if d.ctx.Err() != nil {
		return
	}
	if owner, ok := d.local.(interface {
		ReleaseUnused(context.Context, *Session) error
	}); ok {
		ctx, cancel := context.WithTimeout(d.ctx, 15*time.Second)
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

// Commit promotes the pending local candidate to become the active connection generation.
func (d *DesktopGateway) Commit(_ context.Context, in SwitchRequest) error {
	d.change.Lock()
	defer d.change.Unlock()
	t, err := d.matchesCandidate(in)
	if err != nil {
		d.mu.RLock()
		alreadyCommitted := !d.closed &&
			d.active != nil &&
			d.pending == nil &&
			in.CandidateID != "" &&
			d.generation == in.CandidateID &&
			d.active.id == in.CandidateID &&
			in.ConnectionID != "" &&
			d.active.prevGeneration == in.ConnectionID
		active := d.active
		d.mu.RUnlock()
		if alreadyCommitted {
			if _, acqErr := active.acquire(); acqErr != nil {
				return errors.New("候选工作台连接已中断，请重新连接")
			}
			return nil
		}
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
	if _, err = t.acquire(); err != nil {
		return errors.New("候选工作台连接已中断，请重新连接")
	}
	d.mu.Lock()
	d.generation, d.active, d.pending = t.id, t, nil
	onChange := d.onSelectionChanged
	d.mu.Unlock()
	if onChange != nil {
		onChange()
	}
	old.close()
	return nil
}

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
	onChange := d.onSelectionChanged
	d.mu.Unlock()
	if onChange != nil {
		onChange()
	}
	d.discard(old)
	d.discard(pending)
}

func (d *DesktopGateway) acquire(id string) (*Session, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed || d.active == nil {
		return nil, ErrViewChanged
	}
	if d.departing || id == "" || id != d.generation {
		return nil, ErrViewChanged
	}
	return d.active.acquire()
}

// ReleaseOwnedIdle releases a desktop-launched local controller when it has no
// active VM, job, or live terminal workload. Running workloads (such as "keep
// running and quit") are preserved untouched.
func (d *DesktopGateway) ReleaseOwnedIdle(ctx context.Context) (bool, error) {
	d.change.Lock()
	defer d.change.Unlock()
	if d.local == nil {
		return false, nil
	}
	for attempt := 0; attempt < 2; attempt++ {
		st, err := d.local.Status(ctx)
		if err != nil {
			return false, err
		}
		if !st.Known || !st.ServiceRunning || st.Busy || st.Running || st.LiveTerminals > 0 {
			return false, nil
		}
		released, err := d.local.ReleaseOwnedIdle(ctx, st)
		if err == nil {
			return released, nil
		}
		if attempt == 0 && ctx.Err() == nil {
			select {
			case <-ctx.Done():
				return false, ctx.Err()
			case <-time.After(200 * time.Millisecond):
			}
			continue
		}
		return false, err
	}
	return false, nil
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
	d.cancel()
	if cleaner, ok := d.local.(interface{ CancelBackgroundCleanup() }); ok {
		cleaner.CancelBackgroundCleanup()
	}
	d.clearSelection()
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
