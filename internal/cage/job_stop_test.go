package cage

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestJobStopCoversLateAndRunningHostagents(t *testing.T) {
	profile := t.TempDir()
	id := "0123456789ab"
	called := make(chan struct{}, 1)
	stop, err := WatchJobStop(profile, id, func() { called <- struct{}{} })
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	start := time.Now()
	if err = RequestJobStop(profile, id); err != nil {
		t.Fatal(err)
	}
	select {
	case <-called:
		if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
			t.Logf("job stop observed in %v", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("running hostagent did not observe cancellation")
	}
	if _, err = WatchJobStop(profile, id, func() { t.Error("late startup callback") }); err == nil {
		t.Fatal("cancelled job could start a detached hostagent")
	}
	fresh, err := WatchJobStop(profile, "abcdef012345", func() { t.Error("new job was cancelled") })
	if err != nil {
		t.Fatal(err)
	}
	fresh()
	if err = RequestJobStop(profile, "../../unrelated"); err == nil {
		t.Fatal("accepted a path as job ID")
	}
}

func TestJobStopKqueueHandlesDirectoryRecreationAndConcurrentTeardown(t *testing.T) {
	profile := t.TempDir()
	id := "fedcba987654"
	called := make(chan struct{}, 1)
	var stopMu sync.Mutex
	var stop func()
	wStop, err := WatchJobStop(profile, id, func() {
		// Calling stop() synchronously inside onStop() must never self-deadlock.
		stopMu.Lock()
		s := stop
		stopMu.Unlock()
		if s != nil {
			s()
		}
		called <- struct{}{}
	})
	if err != nil {
		t.Fatal(err)
	}
	stopMu.Lock()
	stop = wStop
	stopMu.Unlock()
	defer wStop()

	// Delete and recreate stopped-jobs directory while watcher is armed, then request stop.
	_ = os.RemoveAll(filepath.Join(profile, "stopped-jobs"))
	time.Sleep(15 * time.Millisecond)
	if err := RequestJobStop(profile, id); err != nil {
		t.Fatal(err)
	}
	select {
	case <-called:
	case <-time.After(2 * time.Second):
		t.Fatal("watcher missed stop marker after stopped-jobs directory recreation")
	}

	// Rapid concurrent arm/stop cycles must never race or deadlock.
	var wg sync.WaitGroup
	for i := range 24 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			jobID := "112233445566" + string(rune('a'+(idx%6))) + "0"
			cancelWatch, watchErr := WatchJobStop(profile, jobID, func() {})
			if watchErr != nil {
				t.Errorf("WatchJobStop(%s): %v", jobID, watchErr)
				return
			}
			cancelWatch()
			cancelWatch()
		}(i)
	}
	wg.Wait()
}
