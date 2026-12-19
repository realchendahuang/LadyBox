//go:build darwin && cgo

package vzengine

/*
#cgo LDFLAGS: -framework IOKit -framework CoreFoundation
#include <IOKit/IOMessage.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <CoreFoundation/CoreFoundation.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void goLadyboxPowerSleepCallback(uintptr_t handle);
extern void goLadyboxPowerWakeCallback(uintptr_t handle);

typedef struct {
	pthread_mutex_t mu;
	int muInitialized;
	io_connect_t rootPort;
	IONotificationPortRef notifyPort;
	io_object_t notifier;
	CFRunLoopRef runLoop;
	CFRunLoopSourceRef stopSource;
	uintptr_t handle;
} ladyboxPowerWatcher;

static void ladyboxPowerStopPerform(void *info) {
	CFRunLoopStop(CFRunLoopGetCurrent());
}

static void ladyboxPowerCallback(void *refcon, io_service_t service, natural_t messageType, void *messageArgument) {
	ladyboxPowerWatcher *w = (ladyboxPowerWatcher *)refcon;
	if (w == NULL) {
		return;
	}
	switch (messageType) {
	case kIOMessageCanSystemSleep:
		// Never block system sleep.
		IOAllowPowerChange(w->rootPort, (long)messageArgument);
		break;
	case kIOMessageSystemWillSleep:
		// Signal Go non-blockingly so egress tunnels close before sleep,
		// then acknowledge immediately without stalling lid close.
		goLadyboxPowerSleepCallback(w->handle);
		IOAllowPowerChange(w->rootPort, (long)messageArgument);
		break;
	case kIOMessageSystemHasPoweredOn:
		// Per IOPMLib.h: caller must NOT acknowledge kIOMessageSystemHasPoweredOn.
		goLadyboxPowerWakeCallback(w->handle);
		break;
	default:
		break;
	}
}

static int ladyboxPowerInit(ladyboxPowerWatcher *w) {
	if (pthread_mutex_init(&w->mu, NULL) != 0) {
		return -1;
	}
	w->muInitialized = 1;
	return 0;
}

static void ladyboxPowerDestroy(ladyboxPowerWatcher *w) {
	if (w != NULL && w->muInitialized) {
		pthread_mutex_destroy(&w->mu);
		w->muInitialized = 0;
	}
}

static int ladyboxPowerRegister(ladyboxPowerWatcher *w) {
	CFRunLoopRef rl = CFRunLoopGetCurrent();
	CFRetain(rl);

	CFRunLoopSourceContext srcCtx;
	memset(&srcCtx, 0, sizeof(srcCtx));
	srcCtx.perform = ladyboxPowerStopPerform;
	CFRunLoopSourceRef stopSrc = CFRunLoopSourceCreate(kCFAllocatorDefault, 0, &srcCtx);
	if (stopSrc == NULL) {
		CFRelease(rl);
		return -1;
	}
	CFRunLoopAddSource(rl, stopSrc, kCFRunLoopCommonModes);

	w->rootPort = IORegisterForSystemPower(w, &w->notifyPort, ladyboxPowerCallback, &w->notifier);
	if (w->rootPort == 0) {
		CFRunLoopRemoveSource(rl, stopSrc, kCFRunLoopCommonModes);
		CFRelease(stopSrc);
		CFRelease(rl);
		return -1;
	}
	CFRunLoopAddSource(rl, IONotificationPortGetRunLoopSource(w->notifyPort), kCFRunLoopCommonModes);

	pthread_mutex_lock(&w->mu);
	w->runLoop = rl;
	w->stopSource = stopSrc;
	pthread_mutex_unlock(&w->mu);
	return 0;
}

static void ladyboxPowerRunLoop(void) {
	CFRunLoopRun();
}

static void ladyboxPowerStopLoop(ladyboxPowerWatcher *w) {
	if (w == NULL) {
		return;
	}
	pthread_mutex_lock(&w->mu);
	if (w->stopSource != NULL && w->runLoop != NULL) {
		// Hold mu across Signal + WakeUp so Unregister cannot release runLoop
		// between the two calls if the CFRunLoop thread exits immediately.
		CFRunLoopSourceSignal(w->stopSource);
		CFRunLoopWakeUp(w->runLoop);
	}
	pthread_mutex_unlock(&w->mu);
}

static void ladyboxPowerUnregister(ladyboxPowerWatcher *w) {
	if (w == NULL) {
		return;
	}
	pthread_mutex_lock(&w->mu);
	CFRunLoopRef rl = w->runLoop;
	CFRunLoopSourceRef stopSrc = w->stopSource;
	w->runLoop = NULL;
	w->stopSource = NULL;
	pthread_mutex_unlock(&w->mu);

	if (w->notifyPort != NULL && rl != NULL) {
		CFRunLoopRemoveSource(rl, IONotificationPortGetRunLoopSource(w->notifyPort), kCFRunLoopCommonModes);
	}
	if (stopSrc != NULL && rl != NULL) {
		CFRunLoopRemoveSource(rl, stopSrc, kCFRunLoopCommonModes);
	}
	if (w->notifier != 0) {
		IODeregisterForSystemPower(&w->notifier);
		w->notifier = 0;
	}
	if (w->rootPort != 0) {
		IOServiceClose(w->rootPort);
		w->rootPort = 0;
	}
	if (w->notifyPort != NULL) {
		IONotificationPortDestroy(w->notifyPort);
		w->notifyPort = NULL;
	}
	if (stopSrc != NULL) {
		CFRelease(stopSrc);
	}
	if (rl != NULL) {
		CFRelease(rl);
	}
}
*/
import "C"

import (
	"errors"
	"runtime"
	"runtime/cgo"
	"sync"
	"unsafe"
)

type systemPowerWatcher struct {
	sleepCh  chan struct{}
	wakeCh   chan struct{}
	stopCh   chan struct{}
	doneCh   chan struct{}
	loopDone chan struct{}
	stopOnce sync.Once
	handle   cgo.Handle
	cState   *C.ladyboxPowerWatcher
}

//export goLadyboxPowerSleepCallback
func goLadyboxPowerSleepCallback(handle C.uintptr_t) {
	h := cgo.Handle(handle)
	w, ok := h.Value().(*systemPowerWatcher)
	if !ok || w == nil {
		return
	}
	// Non-blocking send so the IOKit CFRunLoop callback returns immediately
	// and never stalls IOAllowPowerChange / lid close.
	select {
	case w.sleepCh <- struct{}{}:
	default:
	}
}

//export goLadyboxPowerWakeCallback
func goLadyboxPowerWakeCallback(handle C.uintptr_t) {
	h := cgo.Handle(handle)
	w, ok := h.Value().(*systemPowerWatcher)
	if !ok || w == nil {
		return
	}
	// Non-blocking send so the IOKit CFRunLoop callback returns immediately.
	select {
	case w.wakeCh <- struct{}{}:
	default:
	}
}

// StartSystemWakeWatcher subscribes to macOS IOKit system wake notifications
// (kIOMessageSystemHasPoweredOn). Preserved for backward compatibility; new
// callers that also want pre-sleep fail-closed teardown should call
// StartSystemPowerWatcher.
func StartSystemWakeWatcher(onWake func()) (func(), error) {
	return StartSystemPowerWatcher(nil, onWake)
}

// StartSystemPowerWatcher subscribes to macOS IOKit system power notifications
// (IORegisterForSystemPower: kIOMessageSystemWillSleep & kIOMessageSystemHasPoweredOn)
// on a dedicated CFRunLoop thread. It works identically for CLI and GUI
// vz-hostagent processes and invokes onSleep before lid sleep and onWake after
// every laptop lid wake asynchronously without stalling IOKit acknowledgements.
// Calling the returned stop function deregisters IOKit resources and joins all
// background goroutines cleanly.
func StartSystemPowerWatcher(onSleep, onWake func()) (func(), error) {
	if onSleep == nil && onWake == nil {
		return func() {}, nil
	}

	cState := (*C.ladyboxPowerWatcher)(C.calloc(1, C.sizeof_ladyboxPowerWatcher))
	if cState == nil {
		return nil, errors.New("allocate IOKit power watcher state failed")
	}
	if rc := C.ladyboxPowerInit(cState); rc != 0 {
		C.free(unsafe.Pointer(cState))
		return nil, errors.New("init IOKit power watcher mutex failed")
	}

	w := &systemPowerWatcher{
		sleepCh:  make(chan struct{}, 1),
		wakeCh:   make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
		doneCh:   make(chan struct{}),
		loopDone: make(chan struct{}),
		cState:   cState,
	}
	w.handle = cgo.NewHandle(w)
	cState.handle = C.uintptr_t(w.handle)

	initErrCh := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(w.loopDone)

		if rc := C.ladyboxPowerRegister(w.cState); rc != 0 {
			initErrCh <- errors.New("IORegisterForSystemPower failed")
			return
		}
		initErrCh <- nil

		C.ladyboxPowerRunLoop()
		C.ladyboxPowerUnregister(w.cState)
	}()

	if err := <-initErrCh; err != nil {
		<-w.loopDone
		w.handle.Delete()
		C.ladyboxPowerDestroy(w.cState)
		C.free(unsafe.Pointer(cState))
		return nil, err
	}

	go func() {
		defer close(w.doneCh)
		for {
			select {
			case <-w.stopCh:
				return
			case <-w.sleepCh:
				if onSleep != nil {
					onSleep()
				}
			case <-w.wakeCh:
				if onWake != nil {
					onWake()
				}
			}
		}
	}()

	stop := func() {
		w.stopOnce.Do(func() {
			close(w.stopCh)
			C.ladyboxPowerStopLoop(w.cState)
			<-w.loopDone
			<-w.doneCh
			w.handle.Delete()
			C.ladyboxPowerDestroy(w.cState)
			C.free(unsafe.Pointer(w.cState))
		})
	}
	return stop, nil
}
