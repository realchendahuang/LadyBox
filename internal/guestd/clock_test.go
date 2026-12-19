package guestd

import (
	"context"
	"testing"
)

func TestHandleClockSlewThresholdAt2000Ms(t *testing.T) {
	origNow, origSlew, origStep := clockNowMsFn, clockSlewFn, clockStepFn
	defer func() {
		clockNowMsFn, clockSlewFn, clockStepFn = origNow, origSlew, origStep
	}()

	const baseNowMs int64 = 1_750_000_000_000
	clockNowMsFn = func() int64 { return baseNowMs }

	var slewCalls, stepCalls int
	clockSlewFn = func(ctx context.Context, deltaMs int64) error {
		slewCalls++
		return nil
	}
	clockStepFn = func(ctx context.Context, hostUnixMs int64) error {
		stepCalls++
		return nil
	}

	if clockMaxSlewDeltaMs != 2000 {
		t.Fatalf("clockMaxSlewDeltaMs = %d, want 2000", clockMaxSlewDeltaMs)
	}

	// 1. Drift < 1500ms -> noop.
	res, err := handleClockSlew(context.Background(), ClockSlewRequest{HostUnixMs: baseNowMs + 800})
	if err != nil || res.Method != "noop" || slewCalls != 0 || stepCalls != 0 {
		t.Fatalf("small drift = (%+v, %v) slew=%d step=%d, want noop", res, err, slewCalls, stepCalls)
	}

	// 2. Drift in [1500ms, 2000ms] -> smooth adjtime slew.
	res, err = handleClockSlew(context.Background(), ClockSlewRequest{HostUnixMs: baseNowMs + 2000})
	if err != nil || res.Method != "slew" || slewCalls != 1 || stepCalls != 0 {
		t.Fatalf("2000ms drift = (%+v, %v) slew=%d step=%d, want slew", res, err, slewCalls, stepCalls)
	}

	// 3. Drift > 2000ms (e.g. post-sleep 2500ms or 15s) -> immediate step, never slow 500ppm slew.
	res, err = handleClockSlew(context.Background(), ClockSlewRequest{HostUnixMs: baseNowMs + 2500})
	if err != nil || res.Method != "step" || slewCalls != 1 || stepCalls != 1 {
		t.Fatalf("2500ms drift = (%+v, %v) slew=%d step=%d, want step", res, err, slewCalls, stepCalls)
	}

	// 4. Negative drift < -2000ms -> immediate step.
	res, err = handleClockSlew(context.Background(), ClockSlewRequest{HostUnixMs: baseNowMs - 5000})
	if err != nil || res.Method != "step" || slewCalls != 1 || stepCalls != 2 {
		t.Fatalf("-5000ms drift = (%+v, %v) slew=%d step=%d, want step", res, err, slewCalls, stepCalls)
	}
}
