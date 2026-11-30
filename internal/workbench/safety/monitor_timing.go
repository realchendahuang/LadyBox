package safety

import (
	"log/slog"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
)

const slowMonitorTickMs = 2000

type stageTiming struct {
	name string
	ms   int64
}

type monitorTiming struct {
	logger       *slog.Logger
	monitor      string
	start        time.Time
	stageStart   time.Time
	verifiedAge  time.Duration
	hasAge       bool
	gateMode     string
	skips        int
	result       string
	err          error
	stages       []stageTiming
	stateTracker func(monitor, stateKey string) (changed bool)
}

func newMonitorTiming(logger *slog.Logger, monitor string) *monitorTiming {
	now := time.Now()
	return &monitorTiming{
		logger:     logger,
		monitor:    monitor,
		start:      now,
		stageStart: now,
		result:     "ok",
	}
}

func (s *Service) newMonitorTiming(monitor string) *monitorTiming {
	t := newMonitorTiming(s.logger, monitor)
	t.stateTracker = s.trackMonitorState
	return t
}

func (s *Service) trackMonitorState(monitor, stateKey string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastMonitorState == nil {
		s.lastMonitorState = make(map[string]string)
	}
	prev, seen := s.lastMonitorState[monitor]
	s.lastMonitorState[monitor] = stateKey
	return seen && prev != stateKey
}

func (m *monitorTiming) setGateMode(mode string) {
	if m == nil {
		return
	}
	m.gateMode = mode
}

func (m *monitorTiming) stage(name string) {
	if m == nil {
		return
	}
	now := time.Now()
	ms := now.Sub(m.stageStart).Milliseconds()
	if ms < 0 {
		ms = 0
	}
	m.stages = append(m.stages, stageTiming{name: name, ms: ms})
	m.stageStart = now
}

func (m *monitorTiming) setVerifiedAge(age time.Duration) {
	if m == nil {
		return
	}
	if age < 0 {
		age = 0
	}
	m.verifiedAge = age
	m.hasAge = true
}

func (m *monitorTiming) record(result string, skips int, err error) {
	if m == nil || m.logger == nil {
		return
	}
	if result != "" {
		m.result = result
	}
	m.skips = skips
	m.err = err

	totalMs := max(time.Since(m.start).Milliseconds(), 0)
	stateKey := m.result + "|" + m.gateMode
	stateChanged := false
	if m.stateTracker != nil {
		stateChanged = m.stateTracker(m.monitor, stateKey)
	}
	if m.err == nil && m.result == "ok" && m.skips == 0 && totalMs < slowMonitorTickMs && !stateChanged {
		return
	}

	attrs := make([]any, 0, len(m.stages)+6)
	attrs = append(attrs,
		slog.String("source", "network-monitor"),
		slog.String("monitor", m.monitor),
		slog.String("result", m.result),
		slog.Int("consecutive_lock_skips", m.skips),
		slog.Int64("total_ms", totalMs),
	)
	if m.hasAge {
		attrs = append(attrs, slog.Int64("verified_age_ms", m.verifiedAge.Milliseconds()))
	}
	for _, st := range m.stages {
		attrs = append(attrs, slog.Int64(st.name+"_ms", st.ms))
	}
	if m.err != nil {
		attrs = append(attrs, slog.String("error", diagnostics.Redact(m.err.Error())))
		m.logger.Warn("", attrs...)
		return
	}
	m.logger.Info("", attrs...)
}
