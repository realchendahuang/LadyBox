package env

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Job re-exports core.Job for workbench environment tasks.
type Job = core.Job

var (
	errJobBusy    = core.ErrJobBusy
	errJobsClosed = core.ErrJobsClosed
)

// jobManager owns accepted work independently of HTTP requests. The operation
// lock is shared with synchronous workbench operations and monitoring.
type jobManager struct {
	mu           sync.Mutex
	store        *diagnostics.Store
	log          *slog.Logger
	onChange     func()
	state        Job
	cancel       context.CancelFunc
	active       *jobExecution
	afterSuccess func() error
	closed       bool
	workers      errgroup.Group
}

func (m *jobManager) logger() *slog.Logger {
	if m.log != nil {
		return m.log
	}
	return core.NewDomainLogger(m.store, "workbench.jobs")
}

func (m *jobManager) emitChange() {
	if m.onChange != nil {
		m.onChange()
	}
}

func isStopJob(kind string) bool {
	return kind == "stop" || kind == "logout"
}

// submit admits a single-flight job and runs it on an errgroup worker.
// Neither prepare nor afterSuccess may call this manager.
func (m *jobManager) submit(operation sync.Locker, kind string, pauseVersion uint64, prepare func() error, afterSuccess func() error, run func() error) (Job, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Job{}, errJobsClosed
	}
	if m.state.Running {
		if isStopJob(kind) && isStopJob(m.state.Kind) {
			// Logout can join a pending stop and request account locking once
			// that same stop succeeds. A plain repeated stop cannot undo it.
			if kind == "logout" {
				m.state.Kind = "logout"
			}
			if afterSuccess != nil {
				m.afterSuccess = afterSuccess
			}
			snapshot := m.state
			m.mu.Unlock()
			return snapshot, nil
		}
		if !isStopJob(kind) {
			runningKind := m.state.Kind
			m.mu.Unlock()
			return Job{}, fmt.Errorf("%w：当前正在%s。请等待完成，或先停止当前操作。", errJobBusy, jobName(runningKind))
		}
	}
	if prepare != nil {
		if err := prepare(); err != nil {
			m.mu.Unlock()
			return Job{}, err
		}
	}
	if m.cancel != nil {
		m.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.afterSuccess = afterSuccess
	m.state = Job{ID: core.RandomToken()[:12], Kind: kind, Running: true, Message: "正在准备…"}
	execution := &jobExecution{owner: m, id: m.state.ID, ctx: ctx, pauseVersion: pauseVersion}
	store := m.store
	if store == nil {
		store = diagnostics.Default()
	}
	execution.log = diagnostics.NewStreamWithConsumer(store, "task/"+kind, "info", func(line string) {
		if m.state.ID == execution.id {
			m.state.Log += line
			if len(m.state.Log) > 24000 {
				m.state.Log = m.state.Log[len(m.state.Log)-24000:]
			}
		}
	}, func(line string) bool {
		if m.state.ID == execution.id && m.state.SetupProgress != nil {
			if p := parseSetupProgress(line); p != nil {
				previous := m.state.SetupProgress
				if p.System == "" {
					p.System = previous.System
				}
				now := time.Now()
				if p.Operation != "verify" && p.Label == previous.Label && p.Total == previous.Total && p.Received != nil && previous.Received != nil && *p.Received >= *previous.Received && !execution.progressUpdated.IsZero() {
					p.BytesPerSecond = float64(*p.Received-*previous.Received) / now.Sub(execution.progressUpdated).Seconds()
				}
				execution.progressUpdated = now
				m.state.SetupProgress = p
				execution.progressDirty = true
				if strings.HasPrefix(line, "CAGE_") {
					return true
				}
			}
		}
		return false
	})
	m.logger().Info("job started", slog.String("source", "task"), slog.String("kind", kind), slog.String("job_id", execution.id))
	snapshot := m.state
	m.workers.Go(func() error {
		defer cancel()
		operation.Lock()
		defer operation.Unlock()
		m.mu.Lock()
		if m.state.ID != execution.id {
			m.mu.Unlock()
			return nil
		}
		if ctx.Err() != nil {
			m.finishLocked(execution, ctx.Err())
			m.mu.Unlock()
			m.emitChange()
			return nil
		}
		m.active = execution
		m.mu.Unlock()
		err := func() error {
			defer func() {
				if failure := recover(); failure != nil {
					m.logger().Error("job panicked", slog.String("source", "task"), slog.String("kind", kind), slog.Any("panic", failure), slog.String("stack", string(debug.Stack())))
					panic(failure)
				}
			}()
			return run()
		}()
		m.mu.Lock()
		m.finishLocked(execution, err)
		m.mu.Unlock()
		m.emitChange()
		return nil
	})
	m.mu.Unlock()
	m.emitChange()
	return snapshot, nil
}

func (m *jobManager) finishLocked(execution *jobExecution, err error) {
	if execution.log != nil {
		_ = execution.log.Close()
	}
	if m.active == execution {
		m.active = nil
	}
	if m.state.ID != execution.id {
		return
	}
	if err == nil {
		err = execution.ctx.Err()
	}
	if err == nil && m.afterSuccess != nil {
		err = m.afterSuccess()
	}
	m.cancel, m.afterSuccess = nil, nil
	m.state.Running = false
	switch {
	case errors.Is(err, context.Canceled):
		m.state.Canceled = true
		m.state.Message = "已取消"
		if m.state.SettingsSaved {
			m.state.Message = "设置已保存，后续操作已取消"
		}
		m.logger().Info("job canceled", slog.String("source", "task"), slog.String("kind", m.state.Kind))
	case err != nil:
		m.state.Error = usererror.Display(jobName(m.state.Kind), err, "打开“操作详情”查看失败记录；仍无法处理时，"+failureHelp).Error()
		var projectFailure *core.ProjectShareError
		if errors.As(err, &projectFailure) {
			m.state.Recovery = projectFailure.Recovery
			m.state.Workspace = projectFailure.Path
		}
		m.state.Message = jobName(m.state.Kind) + "失败"
		var networkFailure core.NetworkCheckError
		if (m.state.Kind == "start" || m.state.Kind == "restart") && errors.As(err, &networkFailure) {
			m.state.Message = "环境已启动，联网检查未通过"
		} else if m.state.SettingsSaved {
			m.state.Message = "设置已保存，等待环境恢复"
			if errors.As(err, &networkFailure) {
				m.state.Message = "设置已保存，环境已启动，联网检查未通过"
			}
		}
		m.logger().Error("job failed", slog.String("source", "task"), slog.String("kind", m.state.Kind), slog.Any("error", err), slog.Any("cause", errors.Unwrap(err)))
	default:
		m.state.Message = "已完成"
		m.logger().Info("job completed", slog.String("source", "task"), slog.String("kind", m.state.Kind))
	}
}

func jobName(kind string) string {
	names := map[string]string{
		"start": "启动环境", "stop": "停止环境", "idle-suspend": "空闲自动休眠", "restart": "重启环境", "logout": "退出登录", "setup": "准备环境", "settings": "应用设置", "project": "连接项目目录", "storage": "迁移环境目录", "restore": "恢复配置", "snapshot-restore": "恢复环境快照", "resources": "应用资源配置", "safety": "检查联网条件", "network-recovery": "恢复联网", "proxy": "应用代理节点", "proxy-network": "恢复代理连接", "environment-update": "更新环境组件", "environment-tools": "更新环境工具",
	}
	if name := names[kind]; name != "" {
		return name
	}
	return "本次操作"
}

func (m *jobManager) snapshot() Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

// execution returns the operation that is actually running, including an old
// operation that has been cancelled by a stop but has not returned yet.
func (m *jobManager) execution() *jobExecution {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != nil {
		return m.active
	}
	return &jobExecution{owner: m, ctx: context.Background()}
}

func (m *jobManager) cancelRunning() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !isStopJob(m.state.Kind) && m.cancel != nil {
		m.cancel()
	}
	if m.active != nil {
		return m.active.id
	}
	return ""
}

// close seals admission before waiting, so no worker can be added concurrently
// with Wait. Superseded workers are included even while waiting for operation.
func (m *jobManager) close() {
	m.mu.Lock()
	m.closed = true
	if m.cancel != nil {
		m.cancel()
	}
	m.mu.Unlock()
	_ = m.workers.Wait()
}

type jobExecution struct {
	owner           *jobManager
	id              string
	ctx             context.Context
	pauseVersion    uint64
	log             *diagnostics.Stream
	progressUpdated time.Time
	progressDirty   bool
}

func (e *jobExecution) message(msg string) {
	e.owner.mu.Lock()
	changed := false
	if e.id != "" && e.owner.state.ID == e.id && e.owner.state.Running {
		if e.owner.state.SettingsSaved {
			msg = "设置已保存，" + msg
		}
		e.owner.state.Message = msg
		changed = true
	}
	e.owner.mu.Unlock()
	if changed {
		e.owner.emitChange()
	}
}

func (e *jobExecution) settingsSaved() {
	e.owner.mu.Lock()
	changed := false
	if e.id != "" && e.owner.state.ID == e.id && e.owner.state.Running {
		e.owner.state.SettingsSaved = true
		changed = true
	}
	e.owner.mu.Unlock()
	if changed {
		e.owner.emitChange()
	}
}

func (e *jobExecution) Write(data []byte) (int, error) {
	e.owner.mu.Lock()
	dirty := false
	if e.id != "" && e.owner.state.ID == e.id && e.owner.state.Running {
		if e.log != nil {
			_, _ = e.log.Write(data)
		}
		dirty = e.progressDirty
		e.progressDirty = false
	}
	e.owner.mu.Unlock()
	if dirty {
		e.owner.emitChange()
	}
	return len(data), nil
}
