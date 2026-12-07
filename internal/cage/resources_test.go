package cage

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
)

func TestResourceLimitsUseExistingHostShare(t *testing.T) {
	oldMem, oldCPU := host.MemGiB, host.CPUs
	t.Cleanup(func() { host.MemGiB, host.CPUs = oldMem, oldCPU })
	for _, tc := range []struct{ memory, cpu, wantMemory, wantCPU int }{{24, 10, 12, 5}, {8, 4, 4, 2}, {4, 2, 2, 1}, {0, 0, 4, 2}} {
		host.MemGiB = func() int { return tc.memory }
		host.CPUs = func() int { return tc.cpu }
		t.Setenv("AGENT_VM_HOST_SHARE", "2")
		memory, cpus := ResourceLimits()
		if memory != tc.wantMemory || cpus != tc.wantCPU {
			t.Fatal(tc, memory, cpus)
		}
	}
}

func TestResourceFailuresKeepDiagnosticCausePrivate(t *testing.T) {
	profile := t.TempDir()
	previous := diagnostics.Default()
	diagnostics.SetDefault(diagnostics.New(profile))
	t.Cleanup(func() { diagnostics.SetDefault(previous) })
	dir := t.TempDir()
	var attempts int
	stop := StartResourceManager(context.Background(), dir, 4<<30, 2, func(context.Context, string) ([]byte, error) {
		attempts++
		if attempts <= 2 {
			return nil, errors.New("resource probe execution failed: exit status 255; stderr=getsockname failed: Not a socket; token=private-probe-token")
		}
		return []byte("invalid metrics"), nil
	}, func(context.Context, uint64) error { t.Error("failed sample changed memory target"); return nil })
	defer stop()
	deadline := time.Now().Add(9 * time.Second)
	var log []byte
	for time.Now().Before(deadline) {
		log, _ = os.ReadFile(filepath.Join(profile, "logs", "events.jsonl"))
		if strings.Contains(string(log), "incomplete guest resource observation") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !strings.Contains(string(log), "Not a socket") || !strings.Contains(string(log), "incomplete guest resource observation") {
		t.Fatalf("failure causes missing from diagnostics: %s", log)
	}
	if strings.Contains(string(log), "private-probe-token") || strings.Count(string(log), "Not a socket") != 1 {
		t.Fatalf("secret leaked or repeated failure flooded log: %s", log)
	}
	status, err := ReadResourceStatus(dir)
	if err != nil || !strings.Contains(status.Error, "自动回收内存已暂停") || strings.Contains(status.Error, "Not a socket") || strings.Contains(status.Error, "private-probe-token") {
		t.Fatalf("technical detail escaped to resource status: %+v %v", status, err)
	}
}

func TestMemoryPolicyBurstIdleAndHostPressure(t *testing.T) {
	now := time.Now()
	gib := uint64(1 << 30)
	p := memoryPolicy{maximum: 12 * gib, target: 4 * gib}
	busy := ResourceSample{Total: 4*gib - 128<<20, Available: 128 << 20}
	if got := p.next(now, busy, false); got != 12*gib {
		t.Fatalf("burst gets %d", got)
	}
	if got := p.next(now, busy, true); got != 4*gib {
		t.Fatalf("host pressure grows to %d", got)
	}
	p.target = p.maximum
	idle := ResourceSample{Total: 12*gib - 128<<20, Available: 10 * gib}
	if got := p.next(now, idle, false); got != p.maximum {
		t.Fatal("immediate shrink", got)
	}
	if got := p.next(now.Add(29*time.Second), idle, false); got != p.maximum {
		t.Fatal("premature shrink", got)
	}
	next := p.next(now.Add(31*time.Second), idle, false)
	if next >= p.maximum-256<<20 || next < 2*gib {
		t.Fatalf("reclamation step %d", next)
	}
	p.target = next
	if got := p.next(now.Add(33*time.Second), idle, false); got != next {
		t.Fatal("repeated shrink before guest acknowledgement", got)
	}
	idle.Total -= p.maximum - next
	idle.Available -= p.maximum - next
	idle.Balloon = p.maximum - next
	if got := p.next(now.Add(35*time.Second), idle, false); got >= next {
		t.Fatal("no reclamation after acknowledgement", got)
	}
	// Repeated active workloads must reset the idle interval.
	p.next(now.Add(36*time.Second), busy, false)
	if got := p.next(now.Add(37*time.Second), idle, false); got != p.target {
		t.Fatal("shrunk after burst", got)
	}
}

func TestResourcesRejectIncompleteOrImpossibleObservation(t *testing.T) {
	valid := "MemTotal: 4000000\nMemAvailable: 2000000\nSwapTotal: 1000\nSwapFree: 500\noom_kill 3\nsome avg10=0.50 avg60=0.0 total=2\ncpu 10 0 5 20 2 0 0 0 0 0\nboot 12345678-1234-1234-1234-123456789012\n"
	s, err := parseResources([]byte(valid))
	if err != nil || s.Available != 2000000<<10 || s.OOMKills != 3 || s.Stall != .5 {
		t.Fatal(s, err)
	}
	balloon, err := parseResources([]byte(valid + "balloon_inflate 131072\nballoon_deflate 65536\npage_size 4096\n"))
	if err != nil || balloon.Balloon != 256<<20 {
		t.Fatal("balloon acknowledgement lost", balloon, err)
	}
	for _, invalid := range []string{strings.Replace(valid, "MemAvailable: 2000000", "MemAvailable: 5000000", 1), strings.Replace(valid, "MemAvailable: 2000000\n", "", 1), strings.Replace(valid, "oom_kill 3\n", "", 1), strings.Replace(valid, "SwapFree: 500", "SwapFree: 1001", 1)} {
		if _, err := parseResources([]byte(invalid)); err == nil {
			t.Fatal("accepted invalid sample")
		}
	}
}

func TestResourceManagerCancellationAndFreshness(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	stop := StartResourceManager(ctx, t.TempDir(), 4<<30, 2, func(context.Context, string) ([]byte, error) {
		t.Error("read after cancellation")
		return nil, fmt.Errorf("unused")
	}, func(context.Context, uint64) error { t.Error("change after cancellation"); return nil })
	done := make(chan struct{})
	go func() { stop(); stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("stop did not join")
	}
	dir := t.TempDir()
	for _, age := range []time.Duration{0, 11 * time.Second} {
		if err := writeResourceStatus(dir, ResourceStatus{Version: 1, UpdatedAt: time.Now().Add(-age)}); err != nil {
			t.Fatal(err)
		}
		_, err := ReadResourceStatus(dir)
		if (err != nil) != (age > 0) {
			t.Fatal(age, err)
		}
	}
}

func TestAutomaticAllocationIsCappedButManualKeepsHostShare(t *testing.T) {
	oldMem, oldCPU := host.MemGiB, host.CPUs
	t.Cleanup(func() { host.MemGiB, host.CPUs = oldMem, oldCPU })
	t.Setenv("AGENT_VM_HOST_SHARE", "2")
	host.CPUs = func() int { return 10 }
	for _, tc := range []struct{ host, automatic, share int }{{64, 8, 32}, {24, 8, 12}, {16, 8, 8}, {8, 4, 4}, {4, 2, 2}} {
		host.MemGiB = func() int { return tc.host }
		memory, _, err := ResourceAllocation{Automatic: true}.Limits()
		if err != nil || memory != tc.automatic {
			t.Fatalf("automatic on %d GiB host: %d %v", tc.host, memory, err)
		}
		if share, _ := ResourceLimits(); share != tc.share {
			t.Fatalf("share on %d GiB host: %d", tc.host, share)
		}
		memory, _, err = ResourceAllocation{MemoryGiB: tc.share, CPUs: 2}.Limits()
		if err != nil || memory != tc.share {
			t.Fatalf("manual allocation up to the host share rejected: %d %v", memory, err)
		}
	}
}

func TestMemoryPolicyGrowsGraduallyAndReclaimsQuickly(t *testing.T) {
	now := time.Now()
	gib := uint64(1 << 30)
	maximum := 32 * gib
	p := memoryPolicy{maximum: maximum, target: 3 * gib}
	// A short stall is not an out-of-memory emergency: it must not buy the whole budget.
	brief := ResourceSample{Total: 3*gib - 128<<20, Available: 600 << 20, Stall: 1.5}
	if got := p.next(now, brief, false); got <= p.target || got >= maximum/2 {
		t.Fatalf("brief stall changed the target to %d", got)
	}
	// Sustained pressure still reaches the maximum within a few probes.
	probes := 0
	for p.target < maximum && probes < 20 {
		p.target = p.next(now, ResourceSample{Total: p.target - 128<<20, Available: 600 << 20, Stall: 1.5}, false)
		probes++
	}
	if p.target != maximum || probes > 8 {
		t.Fatalf("sustained pressure reached %d after %d probes", p.target, probes)
	}
	// An idle guest that booted at the maximum returns its memory within about a minute
	// (30 s idle window plus 2 s probes), assuming the guest acknowledges each step.
	balloon, elapsed := uint64(0), 0
	for ; elapsed <= 120 && p.target > 3*gib; elapsed += 2 {
		total := maximum - balloon
		target := p.next(now.Add(time.Duration(elapsed)*time.Second), ResourceSample{Total: total, Available: total - gib, Balloon: balloon}, false)
		p.target, balloon = target, maximum-target
	}
	if p.target > 3*gib || elapsed > 90 {
		t.Fatalf("idle reclamation left %d after %d seconds", p.target, elapsed)
	}
}

func TestResourceManagerHandlesResumedVMWithPreInflatedBalloon(t *testing.T) {
	dir := t.TempDir()
	gib := uint64(1 << 30)
	maximum := 8 * gib
	// Simulate a VM resumed from suspend where virtio-balloon already inflated 5 GiB
	// and Linux reduced /proc/meminfo MemTotal from ~7.8 GiB down to ~2.8 GiB.
	const sampleRaw = "MemTotal: 2936012\nMemAvailable: 2097152\nSwapTotal: 0\nSwapFree: 0\noom_kill 0\nballoon_inflate 1310720\nballoon_deflate 0\nsome avg10=0.00 avg60=0.00 avg300=0.00 total=0\ncpu 100 0 50 900 10 0 0 0 0 0\nboot 12345678-1234-1234-1234-123456789012\npage_size 4096\n"

	parsed, err := ParseResources([]byte(sampleRaw))
	if err != nil {
		t.Fatalf("ParseResources failed: %v", err)
	}
	if parsed.Balloon != 5*gib {
		t.Fatalf("expected 5 GiB balloon, got %d", parsed.Balloon)
	}

	stop := StartResourceManager(context.Background(), dir, maximum, 4, func(_ context.Context, probeScript string) ([]byte, error) {
		if probeScript != ResourceProbeScript {
			t.Errorf("unexpected probe script passed to callback")
		}
		return []byte(sampleRaw), nil
	}, func(context.Context, uint64) error { return nil })
	defer stop()

	deadline := time.Now().Add(6 * time.Second)
	var status ResourceStatus
	var readErr error
	for time.Now().Before(deadline) {
		status, readErr = ReadResourceStatus(dir)
		if readErr == nil && status.Guest != nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if readErr != nil || status.Error != "" || status.Guest == nil {
		t.Fatalf("resumed VM with pre-inflated balloon failed resource probe: status=%+v err=%v", status, readErr)
	}
	if status.Guest.Total != parsed.Total || status.Guest.Balloon != 5*gib {
		t.Fatalf("unexpected guest memory after resume: %+v", status.Guest)
	}
}

func TestMemoryPolicyWarnAndCriticalFastReclamationWithSafetyFloor(t *testing.T) {
	now := time.Now()
	const (
		mib = uint64(1 << 20)
		gib = uint64(1 << 30)
	)
	maximum := 8 * gib
	// Guest uses 1.5 GiB out of ~7.75 GiB (6.25 GiB available), balloon = 0.
	idleGuest := ResourceSample{
		Total:     8*gib - 256*mib,
		Available: 6*gib + 256*mib,
		Balloon:   0,
		Stall:     0,
	}

	// 1. Warn (2): bypasses 30s idleSince window immediately and reclaims >= max(512MiB, (target-desired)/2).
	pWarn := memoryPolicy{maximum: maximum, target: maximum}
	warnTarget := pWarn.nextWithLevel(now, idleGuest, host.MemoryPressureWarn)
	if warnTarget >= maximum-512*mib || warnTarget > 5*gib+512*mib {
		t.Fatalf("expected Warn pressure to reclaim at least half of excess immediately, got target=%d", warnTarget)
	}
	// Safety redlines under Warn: Stall >= 10 or Available < 384MiB must NOT shrink.
	stalled := idleGuest
	stalled.Stall = 10.0
	if got := pWarn.nextWithLevel(now, stalled, host.MemoryPressureWarn); got != maximum {
		t.Fatalf("Warn shrunk despite Stall=10: got %d", got)
	}
	lowAvail := ResourceSample{Total: 2 * gib, Available: 320 * mib, Balloon: 6 * gib}
	pWarnLow := memoryPolicy{maximum: maximum, target: 2 * gib}
	if got := pWarnLow.nextWithLevel(now, lowAvail, host.MemoryPressureWarn); got != 2*gib {
		t.Fatalf("Warn shrunk below 384MiB guest available floor: got %d", got)
	}

	// 2. Critical (4): single-step convergence to compact floor max(1GiB, used + max(384MiB, used/6)),
	// bounded by Available >= 256MiB (8192 - (6400 - 256) = 2048 MiB when kernel reserves 256 MiB,
	// or 1920 MiB when MemTotal == maximum).
	pCrit := memoryPolicy{maximum: maximum, target: maximum}
	critTarget := pCrit.nextWithLevel(now, idleGuest, host.MemoryPressureCritical)
	if critTarget != 2*gib {
		t.Fatalf("Critical compact target with 256MiB kernel reserve = %d MiB, want %d MiB", critTarget>>20, (2*gib)>>20)
	}
	fullGuest := ResourceSample{Total: maximum, Available: 6*gib + 512*mib} // used = 1.5 GiB
	if got := pCrit.nextWithLevel(now, fullGuest, host.MemoryPressureCritical); got != gib+512*mib+384*mib {
		t.Fatalf("Critical compact target = %d MiB, want 1920 MiB", got>>20)
	}

	// Safety redlines under Critical: Available < 256MiB or Stall >= 10 must NOT shrink.
	critLow := ResourceSample{Total: 2 * gib, Available: 200 * mib, Balloon: 6 * gib}
	pCritLow := memoryPolicy{maximum: maximum, target: 2 * gib}
	if got := pCritLow.nextWithLevel(now, critLow, host.MemoryPressureCritical); got != 2*gib {
		t.Fatalf("Critical shrunk below 256MiB OOM safety floor: got %d", got)
	}
	if got := pCrit.nextWithLevel(now, stalled, host.MemoryPressureCritical); got != maximum {
		t.Fatalf("Critical shrunk despite Stall=10: got %d", got)
	}
}

func TestResourceManagerEventDrivenWakeupAndCriticalHook(t *testing.T) {
	dir := t.TempDir()
	const (
		mib     = uint64(1 << 20)
		gib     = uint64(1 << 30)
		maximum = 8 * gib
	)
	// Total = 8064 MiB (~7.875 GiB), Available = 6528 MiB (~6.375 GiB) -> used = 1536 MiB (1.5 GiB).
	const sampleRaw = "MemTotal: 8257536\nMemAvailable: 6684672\nSwapTotal: 0\nSwapFree: 0\noom_kill 0\nballoon_inflate 0\nballoon_deflate 0\nsome avg10=0.00 avg60=0.00 avg300=0.00 total=0\ncpu 100 0 50 900 10 0 0 0 0 0\nboot 12345678-1234-1234-1234-123456789012\npage_size 4096\n"

	evCh := make(chan int, 2)
	var curLevel atomic.Int32
	curLevel.Store(host.MemoryPressureNormal)
	targets := make(chan uint64, 4)
	hookCalls := make(chan struct{}, 2)

	stop := StartResourceManagerWithOptions(
		context.Background(),
		dir,
		maximum,
		4,
		func(context.Context, string) ([]byte, error) {
			return []byte(sampleRaw), nil
		},
		func(_ context.Context, target uint64) error {
			select {
			case targets <- target:
			default:
			}
			return nil
		},
		WithMemoryPressureSource(
			func() int { return int(curLevel.Load()) },
			func(ctx context.Context) <-chan int {
				out := make(chan int, 2)
				go func() {
					defer close(out)
					for {
						select {
						case <-ctx.Done():
							return
						case v := <-evCh:
							out <- v
						}
					}
				}()
				return out
			},
		),
		WithCriticalCompactHook(func(context.Context) error {
			select {
			case hookCalls <- struct{}{}:
			default:
			}
			return nil
		}),
	)
	defer stop()

	// Emit Critical (4) immediately without waiting for the 2s probe timer or 30s idle window!
	curLevel.Store(host.MemoryPressureCritical)
	evCh <- host.MemoryPressureCritical

	select {
	case <-hookCalls:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("critical compact hook was not invoked immediately upon event")
	}

	select {
	case got := <-targets:
		// Total=8064MiB, Available=6528MiB -> max safe reclaim keeping >=256MiB available is 6272MiB -> 8192-6272 = 1920MiB.
		want := gib + 512*mib + 384*mib // 1920 MiB
		if got != want {
			t.Fatalf("event-driven critical target = %d MiB, want %d MiB", got>>20, want>>20)
		}
	case <-time.After(800 * time.Millisecond):
		t.Fatal("StartResourceManager did not tighten balloon immediately on Critical event")
	}

	var status ResourceStatus
	var err error
	for range 40 {
		status, err = ReadResourceStatus(dir)
		if err == nil && status.HostPressureLevel == host.MemoryPressureCritical {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if err != nil || !status.HostPressure || status.HostPressureLevel != host.MemoryPressureCritical {
		t.Fatalf("unexpected resource status after critical event: %+v err=%v", status, err)
	}
}
