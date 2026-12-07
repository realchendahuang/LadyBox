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
	clockMaxSlewDeltaMs  = 30000
)

// handleClockSlew smoothly slews guest system time toward hostUnixMs via POSIX adjtime()
// when drift is within 30s (preventing abrupt timestamp jumps in active browser/TLS sessions),
// falling back to a step update only for large post-sleep leaps (>30s).
func handleClockSlew(ctx context.Context, req ClockSlewRequest) (ClockSlewResult, error) {
	if req.HostUnixMs <= 0 {
		return ClockSlewResult{}, errors.New("host_unix_ms must be positive")
	}
	nowMs := time.Now().UnixMilli()
	deltaMs := req.HostUnixMs - nowMs
	absMs := deltaMs
	if absMs < 0 {
		absMs = -absMs
	}
	if absMs < clockNoopToleranceMs {
		return ClockSlewResult{DeltaMs: deltaMs, Method: "noop"}, nil
	}
	if absMs <= clockMaxSlewDeltaMs {
		if err := platformSlewClock(ctx, deltaMs); err == nil {
			return ClockSlewResult{DeltaMs: deltaMs, Method: "slew"}, nil
		}
	}
	// Large drift (e.g. after laptop lid sleep) or adjtime unavailable: step once
	// with millisecond precision, falling back to integer seconds if needed.
	sec := req.HostUnixMs / 1000
	ms := req.HostUnixMs % 1000
	if ms < 0 {
		sec--
		ms += 1000
	}
	cmd := exec.CommandContext(ctx, "sudo", "-n", "date", "-u", "-s", fmt.Sprintf("@%d.%03d", sec, ms))
	if _, err := cmd.CombinedOutput(); err == nil {
		return ClockSlewResult{DeltaMs: deltaMs, Method: "step"}, nil
	}
	cmd = exec.CommandContext(ctx, "sudo", "-n", "date", "-u", "-s", fmt.Sprintf("@%d", sec))
	if out, err := cmd.CombinedOutput(); err != nil {
		return ClockSlewResult{DeltaMs: deltaMs, Method: "step"}, fmt.Errorf("clock step failed: %w (%s)", err, string(out))
	}
	return ClockSlewResult{DeltaMs: deltaMs, Method: "step"}, nil
}
