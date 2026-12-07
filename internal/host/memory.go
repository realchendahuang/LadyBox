package host

import "context"

const (
	MemoryPressureNormal   = 1
	MemoryPressureWarn     = 2
	MemoryPressureCritical = 4
)

func normalizeMemoryPressureLevel(raw uint64) int {
	switch {
	case raw&0x04 != 0 || raw >= MemoryPressureCritical:
		return MemoryPressureCritical
	case raw&0x02 != 0 || raw >= MemoryPressureWarn:
		return MemoryPressureWarn
	default:
		return MemoryPressureNormal
	}
}

// MemoryPressureLevel returns the current host memory pressure level:
// 1 = Normal, 2 = Warn, 4 = Critical.
func MemoryPressureLevel() int {
	return platformMemoryPressureLevel()
}

// MemoryPressure reports whether the host is experiencing at least warning-level
// memory pressure (>= MemoryPressureWarn). Free pages alone exclude reclaimable
// caches, so kernel pressure signals are used instead.
func MemoryPressure() bool {
	return MemoryPressureLevel() >= MemoryPressureWarn
}

// SubscribeMemoryPressure returns a channel that receives host memory pressure
// level transitions (1=Normal, 2=Warn, 4=Critical) until ctx is canceled, at
// which point the subscription is torn down and the returned channel is closed.
func SubscribeMemoryPressure(ctx context.Context) <-chan int {
	return platformSubscribeMemoryPressure(ctx)
}
