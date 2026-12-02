package cage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/usererror"
)

// ResourceLimits keeps the existing host-share policy while replacing the fixed
// 4 GiB / 2 CPU defaults. Zero hardware observations keep those legacy defaults.
func ResourceLimits() (memoryGiB, cpus int) {
	memoryGiB, cpus = host.MemGiB(), host.CPUs()
	if memoryGiB <= 0 {
		memoryGiB = 4
	}
	if cpus <= 0 {
		cpus = 2
	}
	return host.Cap("memory", memoryGiB, io.Discard), host.Cap("cpus", cpus, io.Discard)
}

// ResourceProbeScript is the legacy shell script passed to StartResourceManager's
// read callback for guests that do not yet expose the zero-fork resources.sample RPC.
const ResourceProbeScript = resourceProbe

const resourceProbe = `LC_ALL=C awk '
FILENAME=="/proc/meminfo" { if (/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/) print $1,$2 }
FILENAME=="/proc/vmstat" { if (/^(oom_kill|balloon_inflate|balloon_deflate) /) print $1,$2 }
FILENAME=="/proc/pressure/memory" { print }
FILENAME=="/proc/stat" && FNR==1 { print }
FILENAME=="/proc/sys/kernel/random/boot_id" && FNR==1 { print "boot",$1 }
' /proc/meminfo /proc/vmstat /proc/pressure/memory /proc/stat /proc/sys/kernel/random/boot_id
printf 'page_size '; getconf PAGESIZE`

type ResourceSample struct {
	Total             uint64  `json:"total_bytes"`
	Available         uint64  `json:"available_bytes"`
	SwapTotal         uint64  `json:"swap_total_bytes"`
	SwapFree          uint64  `json:"swap_free_bytes"`
	OOMKills          uint64  `json:"oom_kills"`
	Balloon           uint64  `json:"balloon_bytes"`
	Stall             float64 `json:"memory_stall_percent"`
	Boot              string  `json:"boot_id"`
	cpuTotal, cpuIdle uint64
}

func parseResources(data []byte) (ResourceSample, error) {
	return ParseResources(data)
}

// ParseResources parses the normalized guest procfs observation emitted by either
// guestd's zero-fork resources.sample RPC (Raw field) or ResourceProbeScript.
func ParseResources(data []byte) (ResourceSample, error) {
	var s ResourceSample
	var inflated, deflated, pageSize uint64
	seen := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		key := strings.TrimSuffix(f[0], ":")
		n, err := strconv.ParseUint(f[1], 10, 64)
		switch key {
		case "balloon_inflate", "balloon_deflate", "page_size":
			if err != nil || n > 1<<40 {
				return s, errors.New("invalid balloon observation")
			}
			if key == "balloon_inflate" {
				inflated = n
			}
			if key == "balloon_deflate" {
				deflated = n
			}
			if key == "page_size" {
				pageSize = n
			}
		case "MemTotal", "MemAvailable", "SwapTotal", "SwapFree", "oom_kill":
			if err != nil || n > 1<<40 {
				return s, errors.New("invalid guest resource observation")
			}
			seen[key] = true
			switch key {
			case "MemTotal":
				s.Total = n << 10
			case "MemAvailable":
				s.Available = n << 10
			case "SwapTotal":
				s.SwapTotal = n << 10
			case "SwapFree":
				s.SwapFree = n << 10
			case "oom_kill":
				s.OOMKills = n
			}
		case "some":
			for _, value := range f[1:] {
				if strings.HasPrefix(value, "avg10=") {
					s.Stall, _ = strconv.ParseFloat(strings.TrimPrefix(value, "avg10="), 64)
				}
			}
		case "boot":
			s.Boot = f[1]
		case "cpu":
			// guest/guest_nice are already included in user/nice.
			for i := 1; i < len(f) && i <= 8; i++ {
				v, e := strconv.ParseUint(f[i], 10, 64)
				if e != nil {
					return s, e
				}
				s.cpuTotal += v
				if i == 4 || i == 5 {
					s.cpuIdle += v
				}
			}
		}
	}
	if !seen["MemAvailable"] || !seen["oom_kill"] || s.Total < 256<<20 || s.Available > s.Total || s.SwapFree > s.SwapTotal || len(s.Boot) != 36 || math.IsNaN(s.Stall) || s.Stall < 0 || s.Stall > 100 {
		return s, errors.New("incomplete guest resource observation")
	}
	if inflated != 0 || deflated != 0 {
		if inflated < deflated || pageSize < 4096 || pageSize > 65536 || pageSize&(pageSize-1) != 0 {
			return s, errors.New("invalid balloon counters")
		}
		s.Balloon = (inflated - deflated) * pageSize
	}
	return s, nil
}

type ResourceStatus struct {
	Version           int             `json:"version"`
	PID               int             `json:"pid"`
	UpdatedAt         time.Time       `json:"updated_at"`
	ObservedAt        time.Time       `json:"observed_at"`
	Maximum           uint64          `json:"maximum_bytes"`
	Target            uint64          `json:"target_bytes"`
	CPUs              int             `json:"cpus"`
	CPUPercent        float64         `json:"cpu_percent"`
	Guest             *ResourceSample `json:"guest,omitempty"`
	Pressure          bool            `json:"pressure"`
	HostPressure      bool            `json:"host_pressure"`
	HostPressureLevel int             `json:"host_pressure_level,omitempty"`
	Error             string          `json:"error,omitempty"`
}

// memoryTarget grows immediately and reclaims after sustained headroom during
// normal operation, or reclaims proactively when macOS signals memory pressure.
// The requested target is not a measurement of the guest or host's resident RAM.
type memoryPolicy struct {
	maximum, target uint64
	idleSince       time.Time
}

func (p *memoryPolicy) next(now time.Time, s ResourceSample, hostPressure bool) uint64 {
	level := host.MemoryPressureNormal
	if hostPressure {
		level = host.MemoryPressureWarn
	}
	return p.nextWithLevel(now, s, level)
}

func (p *memoryPolicy) nextWithLevel(now time.Time, s ResourceSample, hostLevel int) uint64 {
	const (
		mib = uint64(1 << 20)
		gib = uint64(1 << 30)
	)
	align64 := func(v uint64) uint64 {
		return ((v + 64*mib - 1) / (64 * mib)) * (64 * mib)
	}
	used := s.Total - s.Available + s.SwapTotal - s.SwapFree
	reserve := max(gib, used/4)
	// Kernel bookkeeping and balloon pages are absent from MemTotal.
	desired := min(p.maximum, max(min(2*gib, p.maximum), ((used+reserve+256*mib+255*mib)/(256*mib))*(256*mib)))

	if hostLevel >= host.MemoryPressureCritical {
		p.idleSince = time.Time{}
		if s.Stall >= 10 || s.Available < 256*mib {
			return p.target
		}
		var pendingInflate uint64
		if p.maximum > p.target && s.Balloon < p.maximum-p.target {
			pendingInflate = (p.maximum - p.target) - s.Balloon
		}
		if s.Available <= 256*mib+pendingInflate {
			return p.target
		}
		compact := min(p.maximum, align64(max(gib, used+max(384*mib, used/6))))
		if compact >= p.target {
			return p.target
		}
		availBudget := s.Available - 256*mib - pendingInflate
		reclaim := (min(p.target-compact, availBudget) / (64 * mib)) * (64 * mib)
		if reclaim == 0 {
			return p.target
		}
		return max(compact, p.target-reclaim)
	}

	if hostLevel >= host.MemoryPressureWarn {
		p.idleSince = time.Time{}
		if s.Stall >= 10 || s.Available < 384*mib {
			return p.target
		}
		var pendingInflate uint64
		if p.maximum > p.target && s.Balloon < p.maximum-p.target {
			pendingInflate = (p.maximum - p.target) - s.Balloon
		}
		if s.Available <= 384*mib+pendingInflate || desired >= p.target {
			return p.target
		}
		step := max(512*mib, align64((p.target-desired)/2))
		availBudget := s.Available - 384*mib - pendingInflate
		reclaim := (min(p.target-desired, min(step, availBudget)) / (64 * mib)) * (64 * mib)
		if reclaim == 0 {
			return p.target
		}
		return max(desired, p.target-reclaim)
	}

	pressure := s.Available < max(512*mib, s.Total/8) || s.Stall >= 1
	// Only an imminent out-of-memory condition justifies the whole budget at once.
	severe := s.Available < max(256*mib, s.Total/16) || s.Stall >= 10
	if pressure || desired > p.target {
		p.idleSince = time.Time{}
		if severe {
			return p.maximum
		}
		if pressure {
			// Grow geometrically instead of jumping to the maximum: a short burst
			// then stops at a modest target, a sustained one still reaches the
			// maximum within a few two-second probes.
			grown := p.target + max(2*gib, p.target/2)
			return min(p.maximum, max(desired, (grown+256*mib-1)/(256*mib)*(256*mib)))
		}
		return desired
	}
	if desired+512*mib > p.target {
		p.idleSince = time.Time{}
		return p.target
	}
	if p.idleSince.IsZero() {
		p.idleSince = now
	}
	if now.Sub(p.idleSince) < 30*time.Second {
		return p.target
	}
	// Never request another reclamation until the guest reflects the prior one.
	if s.Balloon < p.maximum-p.target {
		return p.target
	}
	// Reclaim a quarter of the excess per probe (at least 256 MiB), so a VM that
	// booted at its maximum does not take minutes to return unused memory.
	step := max(256*mib, (p.target-desired)/4/(256*mib)*(256*mib))
	return max(desired, p.target-step)
}

func resourceStatusSignificantlyChanged(prev, next ResourceStatus) bool {
	if prev.Version == 0 {
		return true
	}
	if prev.Error != next.Error || prev.Target != next.Target || prev.Maximum != next.Maximum ||
		prev.CPUs != next.CPUs || prev.Pressure != next.Pressure || prev.HostPressure != next.HostPressure ||
		prev.HostPressureLevel != next.HostPressureLevel {
		return true
	}
	if math.Abs(prev.CPUPercent-next.CPUPercent) >= 1.5 {
		return true
	}
	if (prev.Guest == nil) != (next.Guest == nil) {
		return true
	}
	if prev.Guest != nil && next.Guest != nil {
		const memDeltaThreshold = uint64(8 << 20) // 8 MiB
		diffU64 := func(a, b uint64) uint64 {
			if a >= b {
				return a - b
			}
			return b - a
		}
		if prev.Guest.Boot != next.Guest.Boot ||
			prev.Guest.OOMKills != next.Guest.OOMKills ||
			diffU64(prev.Guest.Total, next.Guest.Total) >= memDeltaThreshold ||
			diffU64(prev.Guest.Available, next.Guest.Available) >= memDeltaThreshold ||
			diffU64(prev.Guest.Balloon, next.Guest.Balloon) >= memDeltaThreshold ||
			diffU64(prev.Guest.SwapFree, next.Guest.SwapFree) >= memDeltaThreshold ||
			math.Abs(prev.Guest.Stall-next.Guest.Stall) >= 0.5 {
			return true
		}
	}
	return false
}

// ResourceOption customizes optional host memory-pressure hooks for StartResourceManagerWithOptions.
type ResourceOption func(*resourceManagerConfig)

type resourceManagerConfig struct {
	pressureLevel       func() int
	subscribePressure   func(context.Context) <-chan int
	criticalCompactHook func(context.Context) error
}

// WithCriticalCompactHook registers an optional callback (such as guest page-cache
// dropping) invoked with a 30s cooldown when host memory pressure reaches Critical (4)
// before sampling and tightening the balloon target.
func WithCriticalCompactHook(hook func(context.Context) error) ResourceOption {
	return func(cfg *resourceManagerConfig) {
		cfg.criticalCompactHook = hook
	}
}

// WithMemoryPressureSource overrides the host memory-pressure level query and
// event subscription channel (primarily for deterministic testing).
func WithMemoryPressureSource(levelFn func() int, subscribeFn func(context.Context) <-chan int) ResourceOption {
	return func(cfg *resourceManagerConfig) {
		if levelFn != nil {
			cfg.pressureLevel = levelFn
		}
		if subscribeFn != nil {
			cfg.subscribePressure = subscribeFn
		}
	}
}

// StartResourceManager belongs to the VM hostagent, so closing a window cannot
// strand a small balloon target. The read callback receives ResourceProbeScript
// (a shell script fallback) and must return output formatted for ParseResources
// (e.g. from guestd's zero-fork resources.sample RPC Raw field). stop joins the
// loop before the driver stops.
func StartResourceManager(parent context.Context, dir string, maximum uint64, cpus int, read func(ctx context.Context, probeScript string) ([]byte, error), set func(context.Context, uint64) error) func() {
	return StartResourceManagerWithOptions(parent, dir, maximum, cpus, read, set)
}

// StartResourceManagerWithOptions starts the dynamic memory balloon manager with
// optional host memory-pressure hooks while preserving full backward compatibility.
func StartResourceManagerWithOptions(parent context.Context, dir string, maximum uint64, cpus int, read func(ctx context.Context, probeScript string) ([]byte, error), set func(context.Context, uint64) error, opts ...ResourceOption) func() {
	cfg := resourceManagerConfig{
		pressureLevel:     host.MemoryPressureLevel,
		subscribePressure: host.SubscribeMemoryPressure,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		const (
			activeProbeInterval     = 2 * time.Second
			idleProbeInterval       = 5 * time.Second
			maxWriteSkipAge         = 8 * time.Second
			criticalCompactCooldown = 30 * time.Second
		)
		p := memoryPolicy{maximum: maximum, target: maximum}
		status := ResourceStatus{Version: 1, PID: os.Getpid(), Maximum: maximum, Target: maximum, CPUs: cpus}
		var previous ResourceSample
		var bootTotal uint64
		var lastError string
		var lastWritten ResourceStatus
		var lastWrittenAt time.Time
		var lastCompactAt time.Time
		pressureCh := cfg.subscribePressure(ctx)
		timer := time.NewTimer(activeProbeInterval)
		defer timer.Stop()
		for {
			eventLevel := 0
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			case ev, ok := <-pressureCh:
				if !ok {
					pressureCh = nil
					continue
				}
				eventLevel = ev
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			}

			hostLevel := cfg.pressureLevel()
			if eventLevel > hostLevel {
				hostLevel = eventLevel
			}
			if hostLevel < host.MemoryPressureNormal {
				hostLevel = host.MemoryPressureNormal
			}
			if hostLevel >= host.MemoryPressureCritical && cfg.criticalCompactHook != nil {
				if lastCompactAt.IsZero() || time.Since(lastCompactAt) >= criticalCompactCooldown {
					compactCtx, compactCancel := context.WithTimeout(ctx, 3*time.Second)
					_ = cfg.criticalCompactHook(compactCtx)
					compactCancel()
					lastCompactAt = time.Now()
				}
			}

			probeCtx, finish := context.WithTimeout(ctx, 3*time.Second)
			data, err := read(probeCtx, resourceProbe)
			finish()
			var sample ResourceSample
			if err == nil {
				sample, err = parseResources(data)
				if err == nil && sample.Total > maximum {
					err = errors.New("guest memory exceeds VM capacity")
				}
				if err == nil {
					if previous.Boot != sample.Boot {
						if sample.Balloon > 0 && sample.Balloon <= maximum && sample.Total <= maximum-sample.Balloon {
							// Resumed VM or restarted hostagent where Linux virtio-balloon
							// already subtracted inflated balloon pages from MemTotal.
							bootTotal = sample.Total + sample.Balloon
						} else {
							bootTotal = sample.Total
						}
					}
					// Some Linux kernels keep MemTotal constant while balloon pages
					// count as used. Subtract them once, also accepting kernels that
					// reduce MemTotal. Balloon counters acknowledge each reclamation.
					if sample.Balloon >= bootTotal {
						err = errors.New("invalid balloon size")
					} else {
						sample.Total = min(sample.Total, bootTotal-sample.Balloon)
						if sample.Available > sample.Total {
							err = errors.New("inconsistent available memory")
						}
					}
				}
			}
			now := time.Now()
			detail := ""
			if curLevel := cfg.pressureLevel(); curLevel > hostLevel {
				hostLevel = curLevel
			}
			status.UpdatedAt = now
			status.HostPressureLevel = hostLevel
			status.HostPressure = hostLevel >= host.MemoryPressureWarn
			target := p.target
			if err != nil {
				p.idleSince = time.Time{}
				cause := usererror.Reason(err)
				if cause == "" {
					cause = "环境未能返回完整有效的内存与 CPU 数据"
				}
				status.Error = "读取资源用量失败：" + cause + "。自动回收内存已暂停；若持续出现，请在设置中导出诊断包。"
				detail = fmt.Sprintf("%s: %v", status.Error, err)
				// A stalled guest may itself be out of memory. Restore its budget
				// without relying on a command that needs guest RAM to execute.
				if !status.HostPressure {
					target = maximum
				}
			} else {
				status.Error = ""
				status.ObservedAt, status.Guest = now, &sample
				status.Pressure = sample.Available < max(uint64(512<<20), sample.Total/8) || sample.Stall >= 1
				if previous.Boot == sample.Boot && sample.cpuTotal > previous.cpuTotal && sample.cpuIdle >= previous.cpuIdle {
					total, idle := sample.cpuTotal-previous.cpuTotal, sample.cpuIdle-previous.cpuIdle
					status.CPUPercent = 100 * float64(total-min(idle, total)) / float64(total)
				}
				if previous.Boot == sample.Boot && sample.OOMKills > previous.OOMKills {
					diagnostics.Log("warn", "resources", fmt.Sprintf("guest OOM kills increased by %d; available=%d target=%d maximum=%d", sample.OOMKills-previous.OOMKills, sample.Available, p.target, maximum))
				}
				if previous.Boot != sample.Boot {
					p.idleSince = time.Time{}
				}
				target = p.nextWithLevel(now, sample, hostLevel)
				previous = sample
			}
			if ctx.Err() != nil {
				return
			}
			targetChanged := target != p.target
			if targetChanged {
				changeCtx, finish := context.WithTimeout(ctx, 3*time.Second)
				e := set(changeCtx, target)
				finish()
				if e != nil {
					status.Error = "调整环境内存失败：虚拟机没有接受新的内存目标，当前分配保持不变。请在设置中导出诊断包。"
					detail = fmt.Sprintf("%s: %v", status.Error, e)
				} else {
					p.target, status.Target = target, target
					diagnostics.Log("info", "resources", fmt.Sprintf("memory target=%d maximum=%d", target, maximum))
				}
			}
			if detail != lastError {
				if detail != "" {
					diagnostics.Log("warn", "resources", detail)
				}
				lastError = detail
			}
			shouldWrite := lastWrittenAt.IsZero() || now.Sub(lastWrittenAt) >= maxWriteSkipAge || resourceStatusSignificantlyChanged(lastWritten, status)
			if shouldWrite {
				if e := writeResourceStatus(dir, status); e != nil {
					if lastError != "status write failed" {
						diagnostics.Log("warn", "resources", "resource status write failed")
						lastError = "status write failed"
					}
				} else {
					lastWritten = status
					if status.Guest != nil {
						guestCopy := *status.Guest
						lastWritten.Guest = &guestCopy
					}
					lastWrittenAt = now
				}
			}
			nextInterval := idleProbeInterval
			if err != nil || status.Pressure || status.HostPressure || targetChanged {
				nextInterval = activeProbeInterval
			} else if !lastWrittenAt.IsZero() {
				// Ensure cage-resources.json stays within ReadResourceStatus's 10s freshness window
				// even when an unchanged idle probe skips writing.
				if untilRefresh := maxWriteSkipAge - now.Sub(lastWrittenAt); untilRefresh < nextInterval {
					nextInterval = max(time.Second, untilRefresh)
				}
			}
			timer.Reset(nextInterval)
		}
	}()
	return func() { cancel(); <-done }
}

func writeResourceStatus(dir string, status ResourceStatus) error {
	data, err := json.Marshal(status)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".resources-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = host.ProtectFile(f.Name()); err != nil {
		f.Close()
		return err
	}
	_, err = f.Write(data)
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "cage-resources.json"))
}

func ReadResourceStatus(dir string) (ResourceStatus, error) {
	var status ResourceStatus
	f, err := os.Open(filepath.Join(dir, "cage-resources.json"))
	if err != nil {
		return status, err
	}
	defer f.Close()
	err = json.NewDecoder(io.LimitReader(f, 16384)).Decode(&status)
	if err == nil && (status.Version != 1 || time.Since(status.UpdatedAt) > 10*time.Second || time.Until(status.UpdatedAt) > 5*time.Second) {
		err = errors.New("resource observation expired")
	}
	return status, err
}
