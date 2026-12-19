package guestd

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"time"
)

const (
	clockNoopToleranceMs = 1500
	clockMaxSlewDeltaMs  = 2000
)

var (
	clockNowMsFn = func() int64 { return time.Now().UnixMilli() }
	clockSlewFn  = platformSlewClock
	clockStepFn  = stepClockWithDate
)

// handleClockSlew smoothly slews guest system time toward hostUnixMs via POSIX adjtime()
// when drift is within 2s (preventing abrupt timestamp jumps for small NTP drift while
// avoiding multi-hour 500ppm convergence lag), stepping immediately with millisecond
// precision whenever post-sleep drift exceeds 2s.
func handleClockSlew(ctx context.Context, req ClockSlewRequest) (ClockSlewResult, error) {
	if req.HostUnixMs <= 0 {
		return ClockSlewResult{}, errors.New("host_unix_ms must be positive")
	}
	nowMs := clockNowMsFn()
	deltaMs := req.HostUnixMs - nowMs
	absMs := deltaMs
	if absMs < 0 {
		absMs = -absMs
	}
	if absMs < clockNoopToleranceMs {
		return ClockSlewResult{DeltaMs: deltaMs, Method: "noop"}, nil
	}
	if absMs <= clockMaxSlewDeltaMs {
		if err := clockSlewFn(ctx, deltaMs); err == nil {
			return ClockSlewResult{DeltaMs: deltaMs, Method: "slew"}, nil
		}
	}
	if err := clockStepFn(ctx, req.HostUnixMs); err != nil {
		return ClockSlewResult{DeltaMs: deltaMs, Method: "step"}, err
	}
	return ClockSlewResult{DeltaMs: deltaMs, Method: "step"}, nil
}

func stepClockWithDate(ctx context.Context, hostUnixMs int64) error {
	// Large drift (e.g. after laptop lid sleep) or adjtime unavailable: step once
	// with millisecond precision, falling back to integer seconds if needed.
	sec := hostUnixMs / 1000
	ms := hostUnixMs % 1000
	if ms < 0 {
		sec--
		ms += 1000
	}
	cmd := exec.CommandContext(ctx, "sudo", "-n", "date", "-u", "-s", fmt.Sprintf("@%d.%03d", sec, ms))
	if _, err := cmd.CombinedOutput(); err == nil {
		return nil
	}
	cmd = exec.CommandContext(ctx, "sudo", "-n", "date", "-u", "-s", fmt.Sprintf("@%d", sec))
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("clock step failed: %w (%s)", err, string(out))
	}
	return nil
}
