package cage

import (
	"errors"
	"os"
	"sync"

	"golang.org/x/sys/unix"
)

func watchJobStopKqueue(stoppedDir string, stopped func() bool, onStop func()) (func(), bool, error) {
	if err := os.MkdirAll(stoppedDir, 0700); err != nil {
		return nil, false, nil //nolint:nilerr // Fall back to polling when kqueue dir setup fails.
	}
	dirFD, err := unix.Open(stoppedDir, unix.O_EVTONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, false, nil //nolint:nilerr // Fall back to polling when kqueue open fails.
	}
	kq, err := unix.Kqueue()
	if err != nil {
		_ = unix.Close(dirFD)
		return nil, false, nil //nolint:nilerr // Fall back to polling when kqueue creation fails.
	}
	unix.CloseOnExec(kq)

	const userWakeIdent = 1
	vnodeFlags := uint32(unix.NOTE_WRITE | unix.NOTE_EXTEND | unix.NOTE_ATTRIB | unix.NOTE_RENAME | unix.NOTE_DELETE)
	changes := []unix.Kevent_t{
		{
			Ident:  uint64(dirFD),
			Filter: unix.EVFILT_VNODE,
			Flags:  unix.EV_ADD | unix.EV_CLEAR,
			Fflags: vnodeFlags,
		},
		{
			Ident:  userWakeIdent,
			Filter: unix.EVFILT_USER,
			Flags:  unix.EV_ADD | unix.EV_CLEAR,
		},
	}
	if _, err := unix.Kevent(kq, changes, nil, nil); err != nil {
		_ = unix.Close(kq)
		_ = unix.Close(dirFD)
		return nil, false, nil //nolint:nilerr // Fall back to polling when kqueue registration fails.
	}

	// Re-check after arming EVFILT_VNODE to close the TOCTOU window between
	// the initial Lstat in WatchJobStop and kqueue registration.
	if stopped() {
		_ = unix.Close(kq)
		_ = unix.Close(dirFD)
		return nil, true, errors.New("LadyBox 启动已取消")
	}

	var (
		mu         sync.Mutex
		kqClosed   bool
		stopOnce   sync.Once
		finishOnce sync.Once
		done       = make(chan struct{})
		finished   = make(chan struct{})
	)

	finish := func() {
		finishOnce.Do(func() {
			mu.Lock()
			if !kqClosed {
				kqClosed = true
				_ = unix.Close(kq)
				_ = unix.Close(dirFD)
			}
			mu.Unlock()
			close(finished)
		})
	}

	stop := func() {
		stopOnce.Do(func() {
			close(done)
			mu.Lock()
			if !kqClosed {
				wake := []unix.Kevent_t{{
					Ident:  userWakeIdent,
					Filter: unix.EVFILT_USER,
					Fflags: unix.NOTE_TRIGGER,
				}}
				_, _ = unix.Kevent(kq, wake, nil, nil)
			}
			mu.Unlock()
			<-finished
		})
	}

	go func() {
		defer finish()

		var events [4]unix.Kevent_t
		// Low-frequency fallback verification (0.03 Hz vs legacy 10 Hz).
		fallbackTimeout := unix.Timespec{Sec: 30, Nsec: 0}
		for {
			select {
			case <-done:
				return
			default:
			}
			n, waitErr := unix.Kevent(kq, nil, events[:], &fallbackTimeout)
			select {
			case <-done:
				return
			default:
			}
			if stopped() {
				finish()
				onStop()
				return
			}
			if waitErr != nil {
				if errors.Is(waitErr, unix.EINTR) {
					continue
				}
				return
			}
			for i := 0; i < n; i++ {
				ev := events[i]
				if ev.Filter == unix.EVFILT_VNODE && (ev.Fflags&uint32(unix.NOTE_DELETE|unix.NOTE_RENAME)) != 0 {
					// Directory was replaced or recreated; re-open and re-arm if possible.
					if err := os.MkdirAll(stoppedDir, 0700); err == nil {
						if newFD, openErr := unix.Open(stoppedDir, unix.O_EVTONLY|unix.O_CLOEXEC, 0); openErr == nil {
							mu.Lock()
							if !kqClosed {
								oldFD := dirFD
								dirFD = newFD
								rearm := []unix.Kevent_t{{
									Ident:  uint64(dirFD),
									Filter: unix.EVFILT_VNODE,
									Flags:  unix.EV_ADD | unix.EV_CLEAR,
									Fflags: vnodeFlags,
								}}
								_, _ = unix.Kevent(kq, rearm, nil, nil)
								_ = unix.Close(oldFD)
							} else {
								_ = unix.Close(newFD)
							}
							mu.Unlock()
							if stopped() {
								finish()
								onStop()
								return
							}
						}
					}
				}
			}
		}
	}()

	return stop, true, nil
}
