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
	if s.closing() || s.networkPaused || !s.vmRunning() {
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

func (s *Service) dueRecoveryAttempt(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.recovery.Scheduled || s.networkPaused || s.closing() || !s.vmRunning() {
		return false
	}
	if s.recovery.NextAttempt.After(now) {
		return false
	}
	s.recovery.NextAttempt = now.Add(networkRecoveryBackoff[len(networkRecoveryBackoff)-1])
	return true
}

// RecoverNetwork schedules an immediate safety recheck when transient outage recovery is pending.
func (s *Service) RecoverNetwork() {
	if !s.dueRecoveryAttempt(time.Now()) {
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.RebindProxyInterface()
	}
	var err error
	if s.macOSProfile() != nil {
		err = s.CheckMacOSNetwork()
	} else {
		err = s.RunSafetyCheck()
	}
	if err != nil {
		s.logger.Warn("automatic network recovery check failed",
			slog.String("source", "network-monitor"),
			slog.Any("err", err),
		)
		s.mu.Lock()
		gate := s.gate
		s.mu.Unlock()
		if gate != nil {
			s.scheduleNetworkRecovery(*gate)
		}
		s.publishSafety()
	}
}
