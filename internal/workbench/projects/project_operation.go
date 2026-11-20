package projects

import (
	"context"
	"time"
)

const (
	projectNetworkWait    = 15 * time.Second
	projectOperationRetry = 10 * time.Millisecond
)

// LockProjectOperation acquires the runtime operation lock while permitting project requests
// to wait out a periodic network check. Other operation conflicts return immediately.
func (s *Service) LockProjectOperation(ctx context.Context) bool {
	if s.deps.Runtime == nil {
		return false
	}
	lifetime := s.lifetimeContext()
	if ctx.Err() != nil || lifetime.Err() != nil {
		return false
	}
	if s.deps.Runtime.OpTryLock() {
		if ctx.Err() != nil || lifetime.Err() != nil {
			s.deps.Runtime.OpUnlock()
			return false
		}
		return true
	}
	done := s.deps.Runtime.NetworkMonitorDone()
	if done == nil || !s.ready() || s.closing() || s.busy() {
		return false
	}
	s.deps.Runtime.IncProjectOperationWaiters()
	defer s.deps.Runtime.DecProjectOperationWaiters()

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
		if !s.ready() || s.closing() || s.busy() {
			return false
		}
		if s.deps.Runtime.OpTryLock() {
			if wait.Err() != nil || lifetime.Err() != nil {
				s.deps.Runtime.OpUnlock()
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
