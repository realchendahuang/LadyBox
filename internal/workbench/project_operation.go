package workbench

import (
	"context"
	"time"
)

const (
	projectNetworkWait    = 15 * time.Second
	projectOperationRetry = 10 * time.Millisecond
)

// Permit a project request to wait out a periodic network check. Other
// operation conflicts keep their immediate busy response.
func (s *Server) lockProjectOperation(ctx context.Context) bool {
	lifetime := s.lifetimeContext()
	if ctx.Err() != nil || lifetime.Err() != nil {
		return false
	}
	s.mu.Lock()
	if s.op.TryLock() {
		s.mu.Unlock()
		if ctx.Err() != nil || lifetime.Err() != nil {
			s.op.Unlock()
			return false
		}
		return true
	}
	done := s.networkMonitorDone
	if done == nil || !s.ready || s.closing || s.busy() {
		s.mu.Unlock()
		return false
	}
	s.projectOperationWaiters++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.projectOperationWaiters--
		s.mu.Unlock()
	}()

	wait, cancel := context.WithTimeout(ctx, projectNetworkWait)
	defer cancel()
	select {
	case <-wait.Done():
		return false
	case <-lifetime.Done():
		return false
	case <-done:
	}
	// A peer project request or the environment monitor may acquire the lock
	// first. Retry within the original deadline, without extending the wait.
	retry := time.NewTicker(projectOperationRetry)
	defer retry.Stop()
	for {
		if wait.Err() != nil || lifetime.Err() != nil {
			return false
		}
		s.mu.Lock()
		eligible := s.ready && !s.closing && !s.busy()
		acquired := eligible && s.op.TryLock()
		s.mu.Unlock()
		if !eligible {
			return false
		}
		if acquired {
			if wait.Err() != nil || lifetime.Err() != nil {
				s.op.Unlock()
				return false
			}
			return true
		}
		select {
		case <-wait.Done():
			return false
		case <-lifetime.Done():
			return false
		case <-retry.C:
		}
	}
}
