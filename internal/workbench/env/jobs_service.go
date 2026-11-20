package env

import (
	"context"
	"fmt"
	"io"
)

// Busy reports whether a workbench job is currently running.
func (s *Service) Busy() bool { return s.jobs.snapshot().Running }

// Snapshot returns a copy of the latest job state.
func (s *Service) Snapshot() Job { return s.jobs.snapshot() }

// SubmitJob queues a single-flight background workbench job using Service locks
// and safety network intent hooks.
func (s *Service) SubmitJob(kind string, run func() error) (Job, error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return Job{}, errJobsClosed
	}
	if s.storageRecoveryError != "" && kind != "storage-recovery" {
		err := fmt.Errorf("环境存储待恢复，请在设置中恢复后继续。%s", s.storageRecoveryError)
		s.mu.Unlock()
		return Job{}, err
	}
	macos := s.macosGuest != nil
	s.mu.Unlock()

	var pauseVersion uint64
	if s.deps.Safety != nil {
		pauseVersion = s.deps.Safety.PauseVersion()
	}
	intentFailed := false
	job, err := s.jobs.submit(&s.op, kind, pauseVersion, func() error {
		if (kind == "safety" || (!macos && (kind == "start" || kind == "restore"))) && s.deps.Safety != nil {
			if err := s.deps.Safety.SaveNetworkIntent(false); err != nil {
				intentFailed = true
				return err
			}
		}
		if s.deps.Safety != nil {
			s.deps.Safety.CancelMonitor()
		}
		return nil
	}, nil, run)
	if intentFailed {
		_ = s.closeProxyGate("网络恢复意图无法保存，外网保持关闭")
	}
	return job, err
}

// SubmitStopJob queues a stop/logout job with an optional post-stop hook joined
// if a stop is already active.
func (s *Service) SubmitStopJob(kind string, afterSuccess, run func() error) (Job, error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return Job{}, errJobsClosed
	}
	s.mu.Unlock()
	return s.jobs.submit(&s.op, kind, 0, func() error {
		if s.deps.Safety != nil {
			s.deps.Safety.CancelMonitor()
		}
		return nil
	}, afterSuccess, run)
}

// SetMessage updates the status message of the currently active job.
func (s *Service) SetMessage(message string) { s.jobs.execution().message(message) }

// OperationContext returns the active job context or falls back to the service lifetime context.
func (s *Service) OperationContext() context.Context {
	execution := s.jobs.execution()
	if execution.id != "" {
		return execution.ctx
	}
	return s.LifetimeContext()
}

// ExecutionWriter returns the streaming log writer for the active job.
func (s *Service) ExecutionWriter() io.Writer {
	return s.jobs.execution()
}

// CancelRunningJob requests cancellation of the active job without clearing it.
func (s *Service) CancelRunningJob() { s.jobs.cancelRunning() }

// SetJobForTest seeds the current job snapshot in integration tests.
func (s *Service) SetJobForTest(job Job) {
	s.jobs.mu.Lock()
	s.jobs.state = job
	s.jobs.mu.Unlock()
}

// CloseJobs cancels and drains the job manager in integration tests.
func (s *Service) CloseJobs() { s.jobs.close() }
