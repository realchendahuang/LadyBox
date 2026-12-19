package safety

import (
	"fmt"
	"log/slog"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
)

type networkRecoveryState struct {
	RunID         string
	Epoch         uint64
	Configuration string
	Scheduled     bool
	Attempted     int
	NextAttempt   time.Time
}

var networkRecoveryBackoff = []time.Duration{
	5 * time.Second,
	15 * time.Second,
	30 * time.Second,
	60 * time.Second,
}

func (s *Service) clearNetworkRecoveryLocked() {
	s.recovery = networkRecoveryState{}
}

func (s *Service) scheduleNetworkRecovery(gate cage.GateStatus) {
	s.mu.Lock()
	if s.closing() || s.networkPaused || s.hardRevoked || !s.vmRunning() {
		s.mu.Unlock()
		return
	}
	now := time.Now()
	sameEpoch := s.recovery.Scheduled && s.recovery.RunID == gate.RunID && s.recovery.Epoch == gate.Epoch && s.recovery.Configuration == gate.Configuration
	attempt := 0
	if sameEpoch {
		attempt = s.recovery.Attempted
	}
	if attempt >= len(networkRecoveryBackoff) {
		attempt = len(networkRecoveryBackoff) - 1
	}
	delay := networkRecoveryBackoff[attempt]
	s.recovery = networkRecoveryState{
		RunID:         gate.RunID,
		Epoch:         gate.Epoch,
		Configuration: gate.Configuration,
		Scheduled:     true,
		Attempted:     attempt + 1,
		NextAttempt:   now.Add(delay),
	}
	s.mu.Unlock()
}

func (s *Service) networkRecoveryMessageLocked(now time.Time) string {
	if !s.recovery.Scheduled || s.networkPaused {
		return ""
	}
	if !s.recovery.NextAttempt.After(now) {
		return "正在准备重新检测外网…"
	}
	seconds := int((s.recovery.NextAttempt.Sub(now) + time.Second - 1) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	return fmt.Sprintf("将在 %d 秒后自动重新检测外网", seconds)
}

func (s *Service) ensureNetworkRecoveryScheduled(gate cage.GateStatus) {
	s.mu.Lock()
	if s.hardRevoked {
		s.mu.Unlock()
		return
	}
	alreadyScheduled := s.recovery.Scheduled && s.recovery.RunID == gate.RunID && s.recovery.Configuration == gate.Configuration
	s.mu.Unlock()
	if alreadyScheduled {
		return
	}
	s.scheduleNetworkRecovery(gate)
	s.publishSafety()
}

func (s *Service) scheduleNetworkRecoveryWithAttempt(gate cage.GateStatus, prevAttempt int) {
	s.mu.Lock()
	if s.closing() || s.networkPaused || s.hardRevoked || !s.vmRunning() {
		s.mu.Unlock()
		return
	}
	now := time.Now()
	attempt := prevAttempt
	if attempt >= len(networkRecoveryBackoff) {
		attempt = len(networkRecoveryBackoff) - 1
	}
	delay := networkRecoveryBackoff[attempt]
	s.recovery = networkRecoveryState{
		RunID:         gate.RunID,
		Epoch:         gate.Epoch,
		Configuration: gate.Configuration,
		Scheduled:     true,
		Attempted:     attempt + 1,
		NextAttempt:   now.Add(delay),
	}
	s.mu.Unlock()
}

func (s *Service) dueRecoveryAttempt(now time.Time) (bool, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.recovery.Scheduled || s.networkPaused || s.hardRevoked || s.closing() || !s.vmRunning() {
		return false, 0
	}
	if s.recovery.NextAttempt.After(now) {
		return false, 0
	}
	attempt := s.recovery.Attempted
	s.recovery.NextAttempt = now.Add(networkRecoveryBackoff[len(networkRecoveryBackoff)-1])
	return true, attempt
}

// RecoverNetwork runs one rebound + safety verification cycle when transient outage recovery is due.
func (s *Service) RecoverNetwork() {
	due, attempt := s.dueRecoveryAttempt(time.Now())
	if !due {
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.RebindProxyInterface()
	}
	if err := s.RunSafetyCheck(); err != nil {
		s.logger.Warn("automatic network recovery check failed",
			slog.String("source", "network-monitor"),
			slog.Any("err", err),
		)
		s.mu.Lock()
		gate := s.gate
		hardRevoked := s.hardRevoked
		s.mu.Unlock()
		if gate != nil && !hardRevoked {
			s.scheduleNetworkRecoveryWithAttempt(*gate, attempt)
		}
		s.publishSafety()
	}
}
