//go:build darwin && !no_vz

// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package vz

/*
#cgo darwin CFLAGS: -mmacosx-version-min=12 -x objective-c -fno-objc-arc
#cgo darwin LDFLAGS: -lobjc -framework Foundation -framework Virtualization

#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#import <dispatch/dispatch.h>
#import <objc/runtime.h>
#import <os/lock.h>
#import <pthread.h>
#import <stdbool.h>
#import <stdlib.h>
#import <string.h>

typedef id (*vzHotplugInitFn)(id, SEL, VZVirtualMachineConfiguration *, dispatch_queue_t);

static dispatch_once_t gVZHotplugSwizzleOnce;
static vzHotplugInitFn gOrigVZVMInit = NULL;
static os_unfair_lock gCaptureStateLock = OS_UNFAIR_LOCK_INIT;
static bool gCaptureActive = false;
static pthread_t gCaptureThread;
static void *gCapturedVM = NULL;
static void *gCapturedQueue = NULL;

static id vzHotplugSwizzledInit(id self, SEL _cmd, VZVirtualMachineConfiguration *configuration, dispatch_queue_t queue) {
	id ret = gOrigVZVMInit(self, _cmd, configuration, queue);
	if (ret != nil) {
		os_unfair_lock_lock(&gCaptureStateLock);
		if (gCaptureActive && pthread_equal(pthread_self(), gCaptureThread)) {
			if (gCapturedVM != NULL) {
				[(id)gCapturedVM release];
				gCapturedVM = NULL;
			}
			if (gCapturedQueue != NULL) {
				dispatch_release((dispatch_queue_t)gCapturedQueue);
				gCapturedQueue = NULL;
			}
			gCapturedVM = [ret retain];
			if (queue != nil) {
				dispatch_retain(queue);
				gCapturedQueue = queue;
			}
		}
		os_unfair_lock_unlock(&gCaptureStateLock);
	}
	return ret;
}

static bool vzHotplugEnsureSwizzle(void) {
	dispatch_once(&gVZHotplugSwizzleOnce, ^{
		Method m = class_getInstanceMethod([VZVirtualMachine class], @selector(initWithConfiguration:queue:));
		if (m != NULL) {
			gOrigVZVMInit = (vzHotplugInitFn)method_getImplementation(m);
			method_setImplementation(m, (IMP)vzHotplugSwizzledInit);
		}
	});
	return gOrigVZVMInit != NULL;
}

static bool vzHotplugBeginCapture(void) {
	if (!vzHotplugEnsureSwizzle()) {
		return false;
	}
	os_unfair_lock_lock(&gCaptureStateLock);
	if (gCapturedVM != NULL) {
		[(id)gCapturedVM release];
		gCapturedVM = NULL;
	}
	if (gCapturedQueue != NULL) {
		dispatch_release((dispatch_queue_t)gCapturedQueue);
		gCapturedQueue = NULL;
	}
	gCaptureThread = pthread_self();
	gCaptureActive = true;
	os_unfair_lock_unlock(&gCaptureStateLock);
	return true;
}

static void vzHotplugEndCapture(void **vmOut, void **queueOut) {
	os_unfair_lock_lock(&gCaptureStateLock);
	gCaptureActive = false;
	*vmOut = gCapturedVM;
	*queueOut = gCapturedQueue;
	gCapturedVM = NULL;
	gCapturedQueue = NULL;
	os_unfair_lock_unlock(&gCaptureStateLock);
}

static void vzHotplugRetain(void *vmPtr, void *queuePtr) {
	if (vmPtr != NULL) {
		[(id)vmPtr retain];
	}
	if (queuePtr != NULL) {
		dispatch_retain((dispatch_queue_t)queuePtr);
	}
}

static void vzHotplugRelease(void *vmPtr, void *queuePtr) {
	@autoreleasepool {
		if (vmPtr != NULL) {
			[(id)vmPtr release];
		}
		if (queuePtr != NULL) {
			dispatch_release((dispatch_queue_t)queuePtr);
		}
	}
}

static char *vzHotplugCopyCString(NSString *s) {
	if (s == nil) {
		return NULL;
	}
	const char *utf8 = [s UTF8String];
	if (utf8 == NULL) {
		return NULL;
	}
	return strdup(utf8);
}

typedef struct {
	os_unfair_lock lock;
	int refcount;
	bool finished;
	bool timedOut;
	bool ok;
	char *errMsg;
	dispatch_semaphore_t sem;
	void *vmRef;
	NSString *targetTag;
	NSString *pathStr;
	bool readOnly;
	bool rollbackOnTimeout;
} vzHotplugSetOp;

static void vzHotplugSetOpRelease(vzHotplugSetOp *op) {
	bool shouldFree = false;
	os_unfair_lock_lock(&op->lock);
	op->refcount--;
	if (op->refcount == 0) {
		shouldFree = true;
	}
	os_unfair_lock_unlock(&op->lock);
	if (shouldFree) {
		@autoreleasepool {
			if (op->errMsg != NULL) {
				free(op->errMsg);
				op->errMsg = NULL;
			}
			if (op->targetTag != nil) {
				[op->targetTag release];
				op->targetTag = nil;
			}
			if (op->pathStr != nil) {
				[op->pathStr release];
				op->pathStr = nil;
			}
			if (op->vmRef != NULL) {
				[(id)op->vmRef release];
				op->vmRef = NULL;
			}
			if (op->sem != NULL) {
				dispatch_release(op->sem);
				op->sem = NULL;
			}
			free(op);
		}
	}
}

static bool vzHotplugSetShare(void *vmPtr, void *queuePtr, const char *tag, const char *hostPath, bool readOnly, bool rollbackOnTimeout, int64_t timeoutMs, bool *timedOutOut, char **errOut) {
	if (timedOutOut != NULL) {
		*timedOutOut = false;
	}
	if (vmPtr == NULL || queuePtr == NULL || tag == NULL || tag[0] == '\0') {
		if (errOut != NULL) {
			*errOut = strdup("virtiofs hotplug bridge is not initialized");
		}
		return false;
	}
	if (@available(macOS 12, *)) {
		if (timeoutMs <= 0) {
			timeoutMs = 4000;
		}
		NSString *targetTag = [[NSString alloc] initWithUTF8String:tag];
		if (targetTag == nil) {
			if (errOut != NULL) {
				*errOut = strdup("invalid UTF-8 virtiofs tag");
			}
			return false;
		}
		NSString *pathStr = nil;
		if (hostPath != NULL && hostPath[0] != '\0') {
			pathStr = [[NSString alloc] initWithUTF8String:hostPath];
			if (pathStr == nil) {
				[targetTag release];
				if (errOut != NULL) {
					*errOut = strdup("invalid UTF-8 host path");
				}
				return false;
			}
		}

		vzHotplugSetOp *op = (vzHotplugSetOp *)calloc(1, sizeof(vzHotplugSetOp));
		if (op == NULL) {
			[targetTag release];
			if (pathStr != nil) {
				[pathStr release];
			}
			if (errOut != NULL) {
				*errOut = strdup("out of memory allocating virtiofs hotplug state");
			}
			return false;
		}
		op->lock = OS_UNFAIR_LOCK_INIT;
		op->refcount = 2; // 1 for caller, 1 for async block
		op->sem = dispatch_semaphore_create(0);
		if (op->sem == NULL) {
			[targetTag release];
			if (pathStr != nil) {
				[pathStr release];
			}
			free(op);
			if (errOut != NULL) {
				*errOut = strdup("failed to create dispatch semaphore");
			}
			return false;
		}
		op->vmRef = [(id)vmPtr retain];
		op->targetTag = targetTag;
		op->pathStr = pathStr;
		op->readOnly = readOnly;
		op->rollbackOnTimeout = rollbackOnTimeout;

		dispatch_async((dispatch_queue_t)queuePtr, ^{
			@autoreleasepool {
				bool localOK = false;
				bool committed = false;
				char *localErr = NULL;
				bool isSet = (op->pathStr != nil);

				os_unfair_lock_lock(&op->lock);
				bool abandonedBeforeStart = op->timedOut;
				os_unfair_lock_unlock(&op->lock);

				// If caller already timed out before SetShare began, skip mutating the device so
				// wakeup never leaks an orphaned share. ClearShare always proceeds to clear the slot.
				if (!(abandonedBeforeStart && isSet)) {
					@try {
						VZVirtualMachine *vm = (VZVirtualMachine *)op->vmRef;
						VZVirtioFileSystemDevice *matched = nil;
						for (VZDirectorySharingDevice *dev in vm.directorySharingDevices) {
							if ([dev isKindOfClass:[VZVirtioFileSystemDevice class]]) {
								VZVirtioFileSystemDevice *fsDev = (VZVirtioFileSystemDevice *)dev;
								if ([fsDev.tag isEqualToString:op->targetTag]) {
									matched = fsDev;
									break;
								}
							}
						}
						if (matched == nil) {
							localErr = strdup("virtiofs hotplug device tag not found on VM");
						} else if (isSet) {
							NSURL *url = [NSURL fileURLWithPath:op->pathStr isDirectory:YES];
							VZSharedDirectory *sharedDir = [[VZSharedDirectory alloc] initWithURL:url readOnly:(BOOL)op->readOnly];
							VZSingleDirectoryShare *share = [[VZSingleDirectoryShare alloc] initWithDirectory:sharedDir];
							[matched setShare:share];
							[share release];
							[sharedDir release];

							// Atomically commit success before releasing the lock; if caller already
							// timed out while setShare ran, immediately roll back to nil on this queue.
							os_unfair_lock_lock(&op->lock);
							bool timedOutMidFlight = op->timedOut;
							if (!timedOutMidFlight) {
								op->ok = true;
								op->finished = true;
								committed = true;
							}
							os_unfair_lock_unlock(&op->lock);

							if (timedOutMidFlight && op->rollbackOnTimeout) {
								[matched setShare:nil];
							}
						} else {
							[matched setShare:nil];
							localOK = true;
						}
					} @catch (NSException *ex) {
						NSString *msg = [NSString stringWithFormat:@"%@: %@", ex.name ?: @"NSException", ex.reason ?: @"unknown error"];
						localErr = vzHotplugCopyCString(msg);
					}
				}

				if (!committed) {
					os_unfair_lock_lock(&op->lock);
					if (op->timedOut) {
						if (localErr != NULL) {
							free(localErr);
							localErr = NULL;
						}
					} else {
						op->ok = localOK;
						op->errMsg = localErr;
						localErr = NULL;
					}
					op->finished = true;
					os_unfair_lock_unlock(&op->lock);
				}

				dispatch_semaphore_signal(op->sem);
				vzHotplugSetOpRelease(op);
			}
		});

		dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, timeoutMs * NSEC_PER_MSEC);
		(void)dispatch_semaphore_wait(op->sem, deadline);

		bool ok = false;
		bool timedOut = false;
		char *errMsg = NULL;

		os_unfair_lock_lock(&op->lock);
		if (!op->finished) {
			op->timedOut = true;
			timedOut = true;
			errMsg = strdup("virtiofs hotplug operation timed out waiting for VM dispatch queue");
		} else {
			ok = op->ok;
			errMsg = op->errMsg;
			op->errMsg = NULL;
		}
		os_unfair_lock_unlock(&op->lock);

		vzHotplugSetOpRelease(op);

		if (timedOutOut != NULL) {
			*timedOutOut = timedOut;
		}
		if (errOut != NULL) {
			*errOut = errMsg;
		} else if (errMsg != NULL) {
			free(errMsg);
		}
		return ok;
	}
	if (errOut != NULL) {
		*errOut = strdup("virtiofs hotplug requires macOS 12 or newer");
	}
	return false;
}

typedef struct {
	os_unfair_lock lock;
	int refcount;
	bool finished;
	bool timedOut;
	bool found;
	bool hasShare;
	bool readOnly;
	char *copiedPath;
	dispatch_semaphore_t sem;
	void *vmRef;
	NSString *targetTag;
} vzHotplugInspectOp;

static void vzHotplugInspectOpRelease(vzHotplugInspectOp *op) {
	bool shouldFree = false;
	os_unfair_lock_lock(&op->lock);
	op->refcount--;
	if (op->refcount == 0) {
		shouldFree = true;
	}
	os_unfair_lock_unlock(&op->lock);
	if (shouldFree) {
		@autoreleasepool {
			if (op->copiedPath != NULL) {
				free(op->copiedPath);
				op->copiedPath = NULL;
			}
			if (op->targetTag != nil) {
				[op->targetTag release];
				op->targetTag = nil;
			}
			if (op->vmRef != NULL) {
				[(id)op->vmRef release];
				op->vmRef = NULL;
			}
			if (op->sem != NULL) {
				dispatch_release(op->sem);
				op->sem = NULL;
			}
			free(op);
		}
	}
}

static bool vzHotplugInspectDevice(void *vmPtr, void *queuePtr, const char *tag, int64_t timeoutMs, bool *timedOutOut, bool *foundOut, bool *hasShareOut, bool *readOnlyOut, char **pathOut) {
	if (timedOutOut) *timedOutOut = false;
	if (foundOut) *foundOut = false;
	if (hasShareOut) *hasShareOut = false;
	if (readOnlyOut) *readOnlyOut = false;
	if (pathOut) *pathOut = NULL;
	if (vmPtr == NULL || queuePtr == NULL || tag == NULL || tag[0] == '\0') {
		return false;
	}
	if (@available(macOS 12, *)) {
		if (timeoutMs <= 0) {
			timeoutMs = 4000;
		}
		NSString *targetTag = [[NSString alloc] initWithUTF8String:tag];
		if (targetTag == nil) {
			return false;
		}
		vzHotplugInspectOp *op = (vzHotplugInspectOp *)calloc(1, sizeof(vzHotplugInspectOp));
		if (op == NULL) {
			[targetTag release];
			return false;
		}
		op->lock = OS_UNFAIR_LOCK_INIT;
		op->refcount = 2;
		op->sem = dispatch_semaphore_create(0);
		if (op->sem == NULL) {
			[targetTag release];
			free(op);
			return false;
		}
		op->vmRef = [(id)vmPtr retain];
		op->targetTag = targetTag;

		dispatch_async((dispatch_queue_t)queuePtr, ^{
			@autoreleasepool {
				bool found = false;
				bool hasShare = false;
				bool ro = false;
				char *copiedPath = NULL;

				os_unfair_lock_lock(&op->lock);
				bool abandoned = op->timedOut;
				os_unfair_lock_unlock(&op->lock);

				if (!abandoned) {
					@try {
						VZVirtualMachine *vm = (VZVirtualMachine *)op->vmRef;
						for (VZDirectorySharingDevice *dev in vm.directorySharingDevices) {
							if ([dev isKindOfClass:[VZVirtioFileSystemDevice class]]) {
								VZVirtioFileSystemDevice *fsDev = (VZVirtioFileSystemDevice *)dev;
								if ([fsDev.tag isEqualToString:op->targetTag]) {
									found = true;
									VZDirectoryShare *share = fsDev.share;
									if (share != nil) {
										hasShare = true;
										if ([share isKindOfClass:[VZSingleDirectoryShare class]]) {
											VZSharedDirectory *dir = ((VZSingleDirectoryShare *)share).directory;
											if (dir != nil) {
												ro = dir.isReadOnly ? true : false;
												if (dir.URL != nil) {
													copiedPath = vzHotplugCopyCString(dir.URL.path);
												}
											}
										}
									}
									break;
								}
							}
						}
					} @catch (NSException *ex) {
						(void)ex;
					}
				}

				os_unfair_lock_lock(&op->lock);
				if (op->timedOut) {
					if (copiedPath != NULL) {
						free(copiedPath);
						copiedPath = NULL;
					}
				} else {
					op->found = found;
					op->hasShare = hasShare;
					op->readOnly = ro;
					op->copiedPath = copiedPath;
					copiedPath = NULL;
				}
				op->finished = true;
				os_unfair_lock_unlock(&op->lock);

				dispatch_semaphore_signal(op->sem);
				vzHotplugInspectOpRelease(op);
			}
		});

		dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, timeoutMs * NSEC_PER_MSEC);
		(void)dispatch_semaphore_wait(op->sem, deadline);

		bool timedOut = false;
		bool found = false;
		bool hasShare = false;
		bool ro = false;
		char *copiedPath = NULL;

		os_unfair_lock_lock(&op->lock);
		if (!op->finished) {
			op->timedOut = true;
			timedOut = true;
		} else {
			found = op->found;
			hasShare = op->hasShare;
			ro = op->readOnly;
			copiedPath = op->copiedPath;
			op->copiedPath = NULL;
		}
		os_unfair_lock_unlock(&op->lock);

		vzHotplugInspectOpRelease(op);

		if (timedOutOut) *timedOutOut = timedOut;
		if (timedOut) {
			if (copiedPath != NULL) {
				free(copiedPath);
			}
			return false;
		}
		if (foundOut) *foundOut = found;
		if (hasShareOut) *hasShareOut = hasShare;
		if (readOnlyOut) *readOnlyOut = ro;
		if (pathOut) {
			*pathOut = copiedPath;
		} else if (copiedPath != NULL) {
			free(copiedPath);
		}
		return true;
	}
	return false;
}

static void *vzHotplugBlockQueueForTest(void *queuePtr) {
	if (queuePtr == NULL) {
		return NULL;
	}
	dispatch_semaphore_t sem = dispatch_semaphore_create(0);
	if (sem == NULL) {
		return NULL;
	}
	dispatch_retain(sem);
	dispatch_async((dispatch_queue_t)queuePtr, ^{
		dispatch_time_t limit = dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC);
		(void)dispatch_semaphore_wait(sem, limit);
		dispatch_release(sem);
	});
	return (void *)sem;
}

static void vzHotplugCreateBlockedTestHandles(void **vmOut, void **queueOut, void **semOut) {
	dispatch_queue_t q = dispatch_queue_create("ladybox.vz.hotplug.test", DISPATCH_QUEUE_SERIAL);
	id dummyVM = [[NSObject alloc] init];
	void *sem = vzHotplugBlockQueueForTest((void *)q);
	*vmOut = (void *)dummyVM;
	*queueOut = (void *)q;
	*semOut = sem;
}

static void vzHotplugUnblockTestSem(void *semPtr) {
	if (semPtr == NULL) {
		return;
	}
	dispatch_semaphore_t sem = (dispatch_semaphore_t)semPtr;
	dispatch_semaphore_signal(sem);
	dispatch_release(sem);
}
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/Code-Hex/vz/v3"
	"github.com/sirupsen/logrus"

	"github.com/lima-vm/lima/v2/pkg/driver"
	"github.com/lima-vm/lima/v2/pkg/limatype/dirnames"
)

const (
	virtioFSHotplugSlotCount  = 16
	virtioFSHotplugTagPrefix  = "ladybox-hot-"
	defaultVZHotplugOpTimeout = 4 * time.Second
)

var (
	_ driver.VirtioFSHotplugger = (*LimaVzDriver)(nil)

	vmCreateCaptureMu sync.Mutex
)

func virtioFSHotplugTags() []string {
	tags := make([]string, virtioFSHotplugSlotCount)
	for i := range virtioFSHotplugSlotCount {
		tags[i] = fmt.Sprintf("%s%02d", virtioFSHotplugTagPrefix, i)
	}
	return tags
}

// appendVirtioFSHotplugDevices appends pre-allocated empty VZVirtioFileSystemDeviceConfiguration
// slots for runtime directory sharing hotplug on Linux guests.
func appendVirtioFSHotplugDevices(mounts []vz.DirectorySharingDeviceConfiguration) ([]vz.DirectorySharingDeviceConfiguration, []string, error) {
	tags := virtioFSHotplugTags()
	attached := make([]string, 0, len(tags))
	for _, tag := range tags {
		cfg, err := vz.NewVirtioFileSystemDeviceConfiguration(tag)
		if err != nil {
			return nil, nil, fmt.Errorf("failed to create virtiofs hotplug device %q: %w", tag, err)
		}
		mounts = append(mounts, cfg)
		attached = append(attached, tag)
	}
	return mounts, attached, nil
}

type virtioFSShareBackend interface {
	SetShare(ctx context.Context, tag, hostPath string, readOnly, rollbackOnTimeout bool) error
	ClearShare(ctx context.Context, tag string) error
	Close()
}

type nativeVZHotplugBackend struct {
	mu        sync.Mutex
	vmPtr     unsafe.Pointer
	queuePtr  unsafe.Pointer
	opTimeout time.Duration
	closed    bool
}

func newNativeVZHotplugBackend(vmPtr, queuePtr unsafe.Pointer) *nativeVZHotplugBackend {
	b := &nativeVZHotplugBackend{
		vmPtr:     vmPtr,
		queuePtr:  queuePtr,
		opTimeout: defaultVZHotplugOpTimeout,
	}
	runtime.SetFinalizer(b, func(self *nativeVZHotplugBackend) {
		self.Close()
	})
	return b
}

func (b *nativeVZHotplugBackend) retainHandles() (unsafe.Pointer, unsafe.Pointer, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || b.vmPtr == nil || b.queuePtr == nil {
		return nil, nil, false
	}
	C.vzHotplugRetain(b.vmPtr, b.queuePtr)
	return b.vmPtr, b.queuePtr, true
}

func (b *nativeVZHotplugBackend) effectiveTimeoutMillis(ctx context.Context) (int64, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
	}
	b.mu.Lock()
	timeout := b.opTimeout
	b.mu.Unlock()
	if timeout <= 0 {
		timeout = defaultVZHotplugOpTimeout
	}
	if ctx != nil {
		if deadline, ok := ctx.Deadline(); ok {
			rem := time.Until(deadline)
			if rem <= 0 {
				return 0, context.DeadlineExceeded
			}
			if rem < timeout {
				timeout = rem
			}
		}
	}
	ms := timeout.Milliseconds()
	if ms < 10 {
		ms = 10
	}
	return ms, nil
}

func (b *nativeVZHotplugBackend) SetShare(ctx context.Context, tag, hostPath string, readOnly, rollbackOnTimeout bool) error {
	timeoutMs, err := b.effectiveTimeoutMillis(ctx)
	if err != nil {
		return err
	}
	vmPtr, queuePtr, ok := b.retainHandles()
	if !ok {
		return driver.ErrVirtioFSVMNotRunning
	}
	defer C.vzHotplugRelease(vmPtr, queuePtr)

	cTag := C.CString(tag)
	defer C.free(unsafe.Pointer(cTag))
	cPath := C.CString(hostPath)
	defer C.free(unsafe.Pointer(cPath))
	var cTimedOut C.bool
	var cErr *C.char
	res := bool(C.vzHotplugSetShare(vmPtr, queuePtr, cTag, cPath, C.bool(readOnly), C.bool(rollbackOnTimeout), C.int64_t(timeoutMs), &cTimedOut, &cErr))
	if cErr != nil {
		defer C.free(unsafe.Pointer(cErr))
	}
	if !res {
		if bool(cTimedOut) {
			return fmt.Errorf("failed to set virtiofs share on %q: %w", tag, context.DeadlineExceeded)
		}
		if cErr != nil {
			return fmt.Errorf("failed to set virtiofs share on %q: %s", tag, C.GoString(cErr))
		}
		return fmt.Errorf("failed to set virtiofs share on %q", tag)
	}
	return nil
}

func (b *nativeVZHotplugBackend) ClearShare(ctx context.Context, tag string) error {
	timeoutMs, err := b.effectiveTimeoutMillis(ctx)
	if err != nil {
		return err
	}
	vmPtr, queuePtr, ok := b.retainHandles()
	if !ok {
		return driver.ErrVirtioFSVMNotRunning
	}
	defer C.vzHotplugRelease(vmPtr, queuePtr)

	cTag := C.CString(tag)
	defer C.free(unsafe.Pointer(cTag))
	var cTimedOut C.bool
	var cErr *C.char
	res := bool(C.vzHotplugSetShare(vmPtr, queuePtr, cTag, nil, C.bool(false), C.bool(false), C.int64_t(timeoutMs), &cTimedOut, &cErr))
	if cErr != nil {
		defer C.free(unsafe.Pointer(cErr))
	}
	if !res {
		if bool(cTimedOut) {
			return fmt.Errorf("failed to clear virtiofs share on %q: %w", tag, context.DeadlineExceeded)
		}
		if cErr != nil {
			return fmt.Errorf("failed to clear virtiofs share on %q: %s", tag, C.GoString(cErr))
		}
		return fmt.Errorf("failed to clear virtiofs share on %q", tag)
	}
	return nil
}

func (b *nativeVZHotplugBackend) inspectDevice(tag string) (found, hasShare, readOnly bool, hostPath string, ok bool) {
	timeoutMs, err := b.effectiveTimeoutMillis(context.Background())
	if err != nil {
		return false, false, false, "", false
	}
	vmPtr, queuePtr, valid := b.retainHandles()
	if !valid {
		return false, false, false, "", false
	}
	defer C.vzHotplugRelease(vmPtr, queuePtr)

	cTag := C.CString(tag)
	defer C.free(unsafe.Pointer(cTag))
	var cTimedOut, cFound, cHasShare, cReadOnly C.bool
	var cPath *C.char
	res := bool(C.vzHotplugInspectDevice(vmPtr, queuePtr, cTag, C.int64_t(timeoutMs), &cTimedOut, &cFound, &cHasShare, &cReadOnly, &cPath))
	if cPath != nil {
		defer C.free(unsafe.Pointer(cPath))
		hostPath = C.GoString(cPath)
	}
	return bool(cFound), bool(cHasShare), bool(cReadOnly), hostPath, res && !bool(cTimedOut)
}

func newBlockedTestVZBackend(timeout time.Duration) (*nativeVZHotplugBackend, func()) {
	var vmPtr, queuePtr, semPtr unsafe.Pointer
	C.vzHotplugCreateBlockedTestHandles(&vmPtr, &queuePtr, &semPtr)
	b := newNativeVZHotplugBackend(vmPtr, queuePtr)
	b.opTimeout = timeout
	var once sync.Once
	unblock := func() {
		once.Do(func() {
			C.vzHotplugUnblockTestSem(semPtr)
		})
	}
	return b, unblock
}

func (b *nativeVZHotplugBackend) blockQueueForTest() func() {
	_, queuePtr, ok := b.retainHandles()
	if !ok {
		return func() {}
	}
	semPtr := C.vzHotplugBlockQueueForTest(queuePtr)
	C.vzHotplugRelease(nil, queuePtr)
	var once sync.Once
	return func() {
		once.Do(func() {
			C.vzHotplugUnblockTestSem(semPtr)
		})
	}
}

func (b *nativeVZHotplugBackend) Close() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	vmPtr := b.vmPtr
	queuePtr := b.queuePtr
	b.vmPtr = nil
	b.queuePtr = nil
	b.mu.Unlock()
	runtime.SetFinalizer(b, nil)
	if vmPtr != nil || queuePtr != nil {
		C.vzHotplugRelease(vmPtr, queuePtr)
	}
}

func newVirtualMachineWithHotplug(vmConfig *vz.VirtualMachineConfiguration, hotplugTags []string) (*vz.VirtualMachine, *virtioFSHotplugPool, error) {
	if len(hotplugTags) == 0 {
		machine, err := vz.NewVirtualMachine(vmConfig)
		return machine, nil, err
	}

	vmCreateCaptureMu.Lock()
	defer vmCreateCaptureMu.Unlock()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	captured := bool(C.vzHotplugBeginCapture())
	var vmPtr, queuePtr unsafe.Pointer
	defer func() {
		if captured {
			C.vzHotplugEndCapture(&vmPtr, &queuePtr)
			if vmPtr != nil || queuePtr != nil {
				C.vzHotplugRelease(vmPtr, queuePtr)
			}
		}
	}()

	machine, err := vz.NewVirtualMachine(vmConfig)
	if captured {
		C.vzHotplugEndCapture(&vmPtr, &queuePtr)
		captured = false
	}
	if err != nil {
		if vmPtr != nil || queuePtr != nil {
			C.vzHotplugRelease(vmPtr, queuePtr)
			vmPtr, queuePtr = nil, nil
		}
		return nil, nil, err
	}

	if vmPtr == nil || queuePtr == nil {
		if vmPtr != nil || queuePtr != nil {
			C.vzHotplugRelease(vmPtr, queuePtr)
			vmPtr, queuePtr = nil, nil
		}
		logrus.Warn("vz: virtiofs hotplug capture did not receive native VM/queue handles; disabling runtime hotplug")
		return machine, nil, nil
	}

	backend := newNativeVZHotplugBackend(vmPtr, queuePtr)
	vmPtr, queuePtr = nil, nil
	return machine, newVirtioFSHotplugPool(hotplugTags, backend), nil
}

type virtioFSHotplugPool struct {
	mu      sync.Mutex
	slots   []driver.VirtioFSSlot
	nextIdx int
	backend virtioFSShareBackend
	closed  bool
}

func newVirtioFSHotplugPool(tags []string, backend virtioFSShareBackend) *virtioFSHotplugPool {
	slots := make([]driver.VirtioFSSlot, len(tags))
	for i, tag := range tags {
		slots[i] = driver.VirtioFSSlot{Tag: tag}
	}
	return &virtioFSHotplugPool{
		slots:   slots,
		backend: backend,
	}
}

func resolveBestEffortDarwin(raw string) string {
	cleaned := filepath.Clean(raw)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	cur := cleaned
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
	}
}

func darwinPathSameOrWithin(target, base string) bool {
	if target == "" || base == "" {
		return false
	}
	t := strings.ToLower(filepath.Clean(target))
	b := strings.ToLower(filepath.Clean(base))
	if t == b {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(b, sep) {
		b += sep
	}
	return strings.HasPrefix(t, b)
}

func rejectSensitiveHotplugHostDir(raw, resolved string, extraBlockedTrees ...string) error {
	candidates := []string{filepath.Clean(raw)}
	if resolved != "" && resolved != candidates[0] {
		candidates = append(candidates, filepath.Clean(resolved))
	}
	for _, cand := range candidates {
		if filepath.Dir(cand) == cand {
			return fmt.Errorf("%w: refusing to mount filesystem root %q", driver.ErrVirtioFSInvalidPath, raw)
		}
	}

	var homeCandidates []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		hc := filepath.Clean(home)
		homeCandidates = append(homeCandidates, hc)
		if hr := resolveBestEffortDarwin(hc); hr != hc {
			homeCandidates = append(homeCandidates, hr)
		}
	}

	sensitiveSubdirs := []string{".ssh", ".ladybox", ".aws", ".gnupg", ".kube", "Library", ".lima"}
	var blockedTrees []string
	addTree := func(dst *[]string, p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if filepath.Dir(c) == c {
			return
		}
		*dst = append(*dst, c)
		if r := resolveBestEffortDarwin(c); r != c && filepath.Dir(r) != r {
			*dst = append(*dst, r)
		}
	}

	for _, home := range homeCandidates {
		for _, cand := range candidates {
			if darwinPathSameOrWithin(home, cand) {
				return fmt.Errorf("%w: refusing to mount home directory or its ancestor %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
		for _, sub := range sensitiveSubdirs {
			addTree(&blockedTrees, filepath.Join(home, sub))
		}
	}

	var limaTrees []string
	if limaDir, err := dirnames.LimaDir(); err == nil && limaDir != "" {
		addTree(&limaTrees, limaDir)
	}
	if envLimaHome := os.Getenv("LIMA_HOME"); envLimaHome != "" {
		addTree(&limaTrees, envLimaHome)
	}
	for _, extra := range extraBlockedTrees {
		addTree(&limaTrees, extra)
	}

	for _, cand := range candidates {
		for _, blocked := range blockedTrees {
			if darwinPathSameOrWithin(cand, blocked) {
				return fmt.Errorf("%w: refusing to mount sensitive host directory %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
		for _, limaTree := range limaTrees {
			if darwinPathSameOrWithin(cand, limaTree) || darwinPathSameOrWithin(limaTree, cand) {
				return fmt.Errorf("%w: refusing to mount Lima instance directory tree %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
	}
	return nil
}

func canonicalHotplugHostDir(raw string, extraBlockedTrees ...string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%w: empty or malformed path", driver.ErrVirtioFSInvalidPath)
	}
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("%w: path must be absolute", driver.ErrVirtioFSInvalidPath)
	}
	resolved, err := filepath.EvalSymlinks(raw)
	if err != nil {
		return "", fmt.Errorf("%w: %v", driver.ErrVirtioFSInvalidPath, err)
	}
	resolved = filepath.Clean(resolved)
	if err := rejectSensitiveHotplugHostDir(raw, resolved, extraBlockedTrees...); err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("%w: %v", driver.ErrVirtioFSInvalidPath, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%w: %q is not a directory", driver.ErrVirtioFSInvalidPath, resolved)
	}
	return resolved, nil
}

func canonicalOrCleanPath(raw string) string {
	if raw == "" {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(raw); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(raw)
}

func (p *virtioFSHotplugPool) Slots() *driver.VirtioFSSlotsStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.backend == nil {
		return &driver.VirtioFSSlotsStatus{
			Supported: false,
			Slots:     []driver.VirtioFSSlot{},
		}
	}
	out := make([]driver.VirtioFSSlot, len(p.slots))
	avail := 0
	for i, s := range p.slots {
		out[i] = s
		if !s.InUse {
			avail++
		}
	}
	return &driver.VirtioFSSlotsStatus{
		Supported: true,
		Total:     len(p.slots),
		Available: avail,
		Slots:     out,
	}
}

func (p *virtioFSHotplugPool) Mount(ctx context.Context, hostPath string, readOnly bool, extraBlockedTrees ...string) (string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return "", err
		}
	}
	canonical, err := canonicalHotplugHostDir(hostPath, extraBlockedTrees...)
	if err != nil {
		return "", err
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.backend == nil {
		return "", driver.ErrVirtioFSVMNotRunning
	}

	// Idempotent reuse if this canonical host directory is already bound to a slot.
	for i := range p.slots {
		if p.slots[i].InUse && p.slots[i].HostPath == canonical {
			if p.slots[i].ReadOnly != readOnly {
				if err := p.backend.SetShare(ctx, p.slots[i].Tag, canonical, readOnly, false); err != nil {
					return "", err
				}
				p.slots[i].ReadOnly = readOnly
			}
			return p.slots[i].Tag, nil
		}
	}

	// Round-robin search avoids immediately reusing a freshly released slot before idle ones.
	n := len(p.slots)
	freeIdx := -1
	for offset := range n {
		idx := (p.nextIdx + offset) % n
		if !p.slots[idx].InUse {
			freeIdx = idx
			break
		}
	}
	if freeIdx < 0 {
		return "", driver.ErrVirtioFSNoFreeSlots
	}

	tag := p.slots[freeIdx].Tag
	if err := p.backend.SetShare(ctx, tag, canonical, readOnly, true); err != nil {
		return "", err
	}
	p.slots[freeIdx].InUse = true
	p.slots[freeIdx].HostPath = canonical
	p.slots[freeIdx].ReadOnly = readOnly
	p.nextIdx = (freeIdx + 1) % n
	return tag, nil
}

func (p *virtioFSHotplugPool) Unmount(ctx context.Context, tag, hostPath string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	tag = strings.TrimSpace(tag)
	hostPath = strings.TrimSpace(hostPath)
	if tag == "" && hostPath == "" {
		return fmt.Errorf("%w: either tag or host_path is required", driver.ErrVirtioFSInvalidPath)
	}
	if strings.ContainsRune(tag, 0) || strings.ContainsRune(hostPath, 0) {
		return fmt.Errorf("%w: malformed input", driver.ErrVirtioFSInvalidPath)
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.backend == nil {
		return driver.ErrVirtioFSVMNotRunning
	}

	targetIdx := -1
	if tag != "" {
		for i := range p.slots {
			if p.slots[i].Tag == tag {
				targetIdx = i
				break
			}
		}
		if targetIdx < 0 {
			return fmt.Errorf("%w: tag %q", driver.ErrVirtioFSSlotNotFound, tag)
		}
		if !p.slots[targetIdx].InUse {
			return nil
		}
	} else {
		cleaned := canonicalOrCleanPath(hostPath)
		for i := range p.slots {
			if p.slots[i].InUse && (p.slots[i].HostPath == cleaned || p.slots[i].HostPath == hostPath) {
				targetIdx = i
				break
			}
		}
		if targetIdx < 0 {
			return fmt.Errorf("%w: host_path %q", driver.ErrVirtioFSSlotNotFound, hostPath)
		}
	}

	if err := p.backend.ClearShare(ctx, p.slots[targetIdx].Tag); err != nil {
		return err
	}
	p.slots[targetIdx].InUse = false
	p.slots[targetIdx].HostPath = ""
	p.slots[targetIdx].ReadOnly = false
	return nil
}

func (p *virtioFSHotplugPool) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	backend := p.backend
	p.backend = nil
	for i := range p.slots {
		p.slots[i].InUse = false
		p.slots[i].HostPath = ""
		p.slots[i].ReadOnly = false
	}
	p.mu.Unlock()
	if backend != nil {
		backend.Close()
	}
}

func (w *virtualMachineWrapper) isStopped() bool {
	if w == nil {
		return true
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.stopped
}

// VirtioFSSlots implements driver.VirtioFSHotplugger.
func (l *LimaVzDriver) VirtioFSSlots(ctx context.Context) (*driver.VirtioFSSlotsStatus, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if l.machine == nil || l.machine.hotplug == nil || l.machine.isStopped() || l.machine.State() != vz.VirtualMachineStateRunning {
		return &driver.VirtioFSSlotsStatus{
			Supported: false,
			Slots:     []driver.VirtioFSSlot{},
		}, nil
	}
	status := l.machine.hotplug.Slots()
	runtime.KeepAlive(l.machine)
	return status, nil
}

// MountVirtioFS implements driver.VirtioFSHotplugger.
func (l *LimaVzDriver) MountVirtioFS(ctx context.Context, hostPath string, readOnly bool) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if l.machine == nil || l.machine.isStopped() || l.machine.State() != vz.VirtualMachineStateRunning {
		return "", driver.ErrVirtioFSVMNotRunning
	}
	if l.machine.hotplug == nil {
		return "", driver.ErrDriverNotVirtioFSHotplugger
	}
	var blocked []string
	if l.Instance != nil && l.Instance.Dir != "" {
		blocked = append(blocked, l.Instance.Dir)
	}
	tag, err := l.machine.hotplug.Mount(ctx, hostPath, readOnly, blocked...)
	runtime.KeepAlive(l.machine)
	if err != nil {
		return "", err
	}
	return tag, nil
}

// UnmountVirtioFS implements driver.VirtioFSHotplugger.
func (l *LimaVzDriver) UnmountVirtioFS(ctx context.Context, tag, hostPath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if l.machine == nil || l.machine.isStopped() || l.machine.State() != vz.VirtualMachineStateRunning {
		return driver.ErrVirtioFSVMNotRunning
	}
	if l.machine.hotplug == nil {
		return driver.ErrDriverNotVirtioFSHotplugger
	}
	err := l.machine.hotplug.Unmount(ctx, tag, hostPath)
	runtime.KeepAlive(l.machine)
	return err
}

func isVirtualizationEntitlementError(err error) bool {
	if err == nil {
		return false
	}
	var nsErr *vz.NSError
	if errors.As(err, &nsErr) {
		if strings.Contains(nsErr.LocalizedDescription, "com.apple.security.virtualization") {
			return true
		}
	}
	return strings.Contains(err.Error(), "com.apple.security.virtualization")
}
