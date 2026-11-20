package safety

import (
	"log/slog"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
)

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
	skips        int
	result       string
	err          error
	stages       []stageTiming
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

	attrs := make([]any, 0, len(m.stages)+6)
	attrs = append(attrs,
		slog.String("source", "network-monitor"),
		slog.String("monitor", m.monitor),
		slog.String("result", m.result),
		slog.Int("consecutive_lock_skips", m.skips),
		slog.Int64("total_ms", max(time.Since(m.start).Milliseconds(), 0)),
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
