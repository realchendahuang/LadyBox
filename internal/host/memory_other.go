//go:build !darwin

package host

import "context"

func platformMemoryPressureLevel() int {
	return MemoryPressureNormal
}

func platformSubscribeMemoryPressure(ctx context.Context) <-chan int {
	out := make(chan int)
	go func() {
		<-ctx.Done()
		close(out)
	}()
	return out
}
