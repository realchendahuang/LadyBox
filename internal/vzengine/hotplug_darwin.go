//go:build darwin

package vzengine

/*
#cgo darwin CFLAGS: -mmacosx-version-min=14.0 -x objective-c -fno-objc-arc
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

typedef id (*vzEngInitFn)(id, SEL, VZVirtualMachineConfiguration *, dispatch_queue_t);

static dispatch_once_t gVZEngSwizzleOnce;
static vzEngInitFn gVZEngOrigInit = NULL;
static os_unfair_lock gVZEngCaptureLock = OS_UNFAIR_LOCK_INIT;
static bool gVZEngCaptureActive = false;
static pthread_t gVZEngCaptureThread;
static void *gVZEngCapturedVM = NULL;
static void *gVZEngCapturedQueue = NULL;

static id vzEngSwizzledInit(id self, SEL _cmd, VZVirtualMachineConfiguration *configuration, dispatch_queue_t queue) {
	id ret = gVZEngOrigInit(self, _cmd, configuration, queue);
	if (ret != nil) {
		os_unfair_lock_lock(&gVZEngCaptureLock);
		if (gVZEngCaptureActive && pthread_equal(pthread_self(), gVZEngCaptureThread)) {
			if (gVZEngCapturedVM != NULL) {
				[(id)gVZEngCapturedVM release];
				gVZEngCapturedVM = NULL;
			}
			if (gVZEngCapturedQueue != NULL) {
				dispatch_release((dispatch_queue_t)gVZEngCapturedQueue);
				gVZEngCapturedQueue = NULL;
			}
			gVZEngCapturedVM = [ret retain];
			if (queue != nil) {
				dispatch_retain(queue);
				gVZEngCapturedQueue = queue;
			}
		}
		os_unfair_lock_unlock(&gVZEngCaptureLock);
	}
	return ret;
}

static bool vzEngEnsureSwizzle(void) {
	dispatch_once(&gVZEngSwizzleOnce, ^{
		Method m = class_getInstanceMethod([VZVirtualMachine class], @selector(initWithConfiguration:queue:));
		if (m != NULL) {
			gVZEngOrigInit = (vzEngInitFn)method_getImplementation(m);
			method_setImplementation(m, (IMP)vzEngSwizzledInit);
		}
	});
	return gVZEngOrigInit != NULL;
}

static bool vzEngBeginCapture(void) {
	if (!vzEngEnsureSwizzle()) {
		return false;
	}
	os_unfair_lock_lock(&gVZEngCaptureLock);
	if (gVZEngCapturedVM != NULL) {
		[(id)gVZEngCapturedVM release];
		gVZEngCapturedVM = NULL;
	}
	if (gVZEngCapturedQueue != NULL) {
		dispatch_release((dispatch_queue_t)gVZEngCapturedQueue);
		gVZEngCapturedQueue = NULL;
	}
	gVZEngCaptureThread = pthread_self();
	gVZEngCaptureActive = true;
	os_unfair_lock_unlock(&gVZEngCaptureLock);
	return true;
}

static void vzEngEndCapture(void **vmOut, void **queueOut) {
	os_unfair_lock_lock(&gVZEngCaptureLock);
	gVZEngCaptureActive = false;
	*vmOut = gVZEngCapturedVM;
	*queueOut = gVZEngCapturedQueue;
	gVZEngCapturedVM = NULL;
	gVZEngCapturedQueue = NULL;
	os_unfair_lock_unlock(&gVZEngCaptureLock);
}

static void vzEngRelease(void *vmPtr, void *queuePtr) {
	@autoreleasepool {
		if (vmPtr != NULL) {
			[(id)vmPtr release];
		}
		if (queuePtr != NULL) {
			dispatch_release((dispatch_queue_t)queuePtr);
		}
	}
}

static char *vzEngCopyCString(NSString *s) {
	if (s == nil) return NULL;
	const char *utf8 = [s UTF8String];
	return utf8 ? strdup(utf8) : NULL;
}

typedef BOOL (*vzEngValidateSaveRestoreFn)(id, SEL, NSError **);

static bool vzEngValidateSaveRestoreSupport(void *cfgPtr, char **errOut) {
	if (cfgPtr == NULL) {
		if (errOut != NULL) *errOut = strdup("nil VZVirtualMachineConfiguration");
		return false;
	}
	@autoreleasepool {
		@try {
			id cfg = (id)cfgPtr;
			SEL sel = sel_registerName("validateSaveRestoreSupportWithError:");
			if (![cfg respondsToSelector:sel]) {
				if (errOut != NULL) *errOut = strdup("validateSaveRestoreSupportWithError: unsupported on this host");
				return false;
			}
			NSError *nsErr = nil;
			vzEngValidateSaveRestoreFn fn = (vzEngValidateSaveRestoreFn)[cfg methodForSelector:sel];
			if (fn == NULL) {
				if (errOut != NULL) *errOut = strdup("validateSaveRestoreSupportWithError: method implementation unavailable");
				return false;
			}
			BOOL ok = fn(cfg, sel, &nsErr);
			if (!ok) {
				if (errOut != NULL) {
					NSString *desc = nsErr != nil ? [nsErr localizedDescription] : @"configuration does not support save/restore";
					*errOut = vzEngCopyCString(desc);
				}
				return false;
			}
			return true;
		} @catch (NSException *ex) {
			if (errOut != NULL) {
				NSString *msg = [NSString stringWithFormat:@"%@: %@", ex.name ?: @"NSException", ex.reason ?: @"unknown error"];
				*errOut = vzEngCopyCString(msg);
			}
			return false;
		}
	}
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
} vzEngSetOp;

static void vzEngSetOpRelease(vzEngSetOp *op) {
	bool shouldFree = false;
	os_unfair_lock_lock(&op->lock);
	op->refcount--;
	if (op->refcount == 0) shouldFree = true;
	os_unfair_lock_unlock(&op->lock);
	if (shouldFree) {
		@autoreleasepool {
			if (op->errMsg != NULL) free(op->errMsg);
			if (op->targetTag != nil) [op->targetTag release];
			if (op->pathStr != nil) [op->pathStr release];
			if (op->vmRef != NULL) [(id)op->vmRef release];
			if (op->sem != NULL) dispatch_release(op->sem);
			free(op);
		}
	}
}

static bool vzEngSetShare(void *vmPtr, void *queuePtr, const char *tag, const char *hostPath, bool readOnly, bool rollbackOnTimeout, int64_t timeoutMs, bool *timedOutOut, char **errOut) {
	if (timedOutOut != NULL) *timedOutOut = false;
	if (vmPtr == NULL || queuePtr == NULL || tag == NULL || tag[0] == '\0') {
		if (errOut != NULL) *errOut = strdup("virtiofs hotplug bridge is not initialized");
		return false;
	}
	if (timeoutMs <= 0) timeoutMs = 4000;
	NSString *targetTag = [[NSString alloc] initWithUTF8String:tag];
	if (targetTag == nil) {
		if (errOut != NULL) *errOut = strdup("invalid UTF-8 virtiofs tag");
		return false;
	}
	NSString *pathStr = nil;
	if (hostPath != NULL && hostPath[0] != '\0') {
		pathStr = [[NSString alloc] initWithUTF8String:hostPath];
		if (pathStr == nil) {
			[targetTag release];
			if (errOut != NULL) *errOut = strdup("invalid UTF-8 host path");
			return false;
		}
	}
	vzEngSetOp *op = (vzEngSetOp *)calloc(1, sizeof(vzEngSetOp));
	if (op == NULL) {
		[targetTag release];
		if (pathStr != nil) [pathStr release];
		if (errOut != NULL) *errOut = strdup("out of memory");
		return false;
	}
	op->lock = OS_UNFAIR_LOCK_INIT;
	op->refcount = 2;
	op->sem = dispatch_semaphore_create(0);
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
					localErr = vzEngCopyCString(msg);
				}
			}
			if (!committed) {
				os_unfair_lock_lock(&op->lock);
				if (op->timedOut) {
					if (localErr != NULL) { free(localErr); localErr = NULL; }
				} else {
					op->ok = localOK;
					op->errMsg = localErr;
					localErr = NULL;
				}
				op->finished = true;
				os_unfair_lock_unlock(&op->lock);
			}
			dispatch_semaphore_signal(op->sem);
			vzEngSetOpRelease(op);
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
	vzEngSetOpRelease(op);

	if (timedOutOut != NULL) *timedOutOut = timedOut;
	if (errOut != NULL) *errOut = errMsg;
	else if (errMsg != NULL) free(errMsg);
	return ok;
}
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/Code-Hex/vz/v3"
)

const (
	HotplugSlotCount      = 16
	HotplugTagPrefix      = "ladybox-hot-"
	defaultHotplugTimeout = 4 * time.Second
)

var (
	ErrHotplugNoFreeSlots  = errors.New("virtiofs hotplug slots exhausted")
	ErrHotplugSlotNotFound = errors.New("virtiofs hotplug slot not found")
	ErrHotplugInvalidPath  = errors.New("virtiofs hotplug invalid host path")
	ErrHotplugTimeout      = errors.New("virtiofs hotplug timed out")
	ErrHotplugVMNotRunning = errors.New("virtiofs hotplug vm not running")

	vmCaptureMu sync.Mutex
)

// VirtioFSSlotInfo matches the hostagent /v1/virtiofs/slots wire schema.
type VirtioFSSlotInfo struct {
	Tag      string `json:"tag"`
	InUse    bool   `json:"in_use"`
	HostPath string `json:"host_path,omitempty"`
	ReadOnly bool   `json:"read_only,omitempty"`
}

// VirtioFSSlotsStatus matches the hostagent /v1/virtiofs/slots wire schema.
type VirtioFSSlotsStatus struct {
	Supported bool               `json:"supported"`
	Total     int                `json:"total"`
	Available int                `json:"available"`
	Slots     []VirtioFSSlotInfo `json:"slots"`
}

func hotplugTags(slotCount int) []string {
	if slotCount <= 0 {
		return nil
	}
	if slotCount > HotplugSlotCount {
		slotCount = HotplugSlotCount
	}
	tags := make([]string, slotCount)
	for i := range slotCount {
		tags[i] = fmt.Sprintf("%s%02d", HotplugTagPrefix, i)
	}
	return tags
}

func appendHotplugDevices(mounts []vz.DirectorySharingDeviceConfiguration, slotCount int) ([]vz.DirectorySharingDeviceConfiguration, []string, error) {
	tags := hotplugTags(slotCount)
	for _, tag := range tags {
		cfg, err := vz.NewVirtioFileSystemDeviceConfiguration(tag)
		if err != nil {
			return nil, nil, fmt.Errorf("create virtiofs hotplug device %q: %w", tag, err)
		}
		mounts = append(mounts, cfg)
	}
	return mounts, tags, nil
}

func vzConfigObjCPtr(vmCfg *vz.VirtualMachineConfiguration) unsafe.Pointer {
	if vmCfg == nil {
		return nil
	}
	rv := reflect.ValueOf(vmCfg)
	if rv.Kind() != reflect.Pointer || rv.IsNil() {
		return nil
	}
	elem := rv.Elem()
	if elem.Kind() != reflect.Struct {
		return nil
	}
	ptrField := elem.FieldByName("pointer")
	if !ptrField.IsValid() {
		ptrField = elem.FieldByName("Pointer")
	}
	if !ptrField.IsValid() || ptrField.Kind() != reflect.Pointer || ptrField.IsNil() {
		return nil
	}
	inner := ptrField.Elem()
	if inner.Kind() != reflect.Struct {
		return nil
	}
	raw := inner.FieldByName("_ptr")
	if !raw.IsValid() || raw.Kind() != reflect.UnsafePointer {
		return nil
	}
	return raw.UnsafePointer()
}

// validateVZSaveRestoreSupport preflights -[VZVirtualMachineConfiguration validateSaveRestoreSupportWithError:]
// via Objective-C runtime (guarded by respondsToSelector:).
func validateVZSaveRestoreSupport(vmCfg *vz.VirtualMachineConfiguration) error {
	cfgPtr := vzConfigObjCPtr(vmCfg)
	if cfgPtr == nil {
		return errors.New("VZVirtualMachineConfiguration pointer unavailable")
	}
	var errOut *C.char
	ok := bool(C.vzEngValidateSaveRestoreSupport(cfgPtr, &errOut))
	runtime.KeepAlive(vmCfg)
	var msg string
	if errOut != nil {
		msg = C.GoString(errOut)
		C.free(unsafe.Pointer(errOut))
	}
	if ok {
		return nil
	}
	if msg == "" {
		msg = "configuration does not support save/restore"
	}
	return errors.New(msg)
}

// HotplugPool manages the pre-allocated VZVirtioFileSystemDevice slots on a
// running macOS VZVirtualMachine.
type HotplugPool struct {
	mu        sync.Mutex
	vmPtr     unsafe.Pointer
	queuePtr  unsafe.Pointer
	slots     []VirtioFSSlotInfo
	tagIndex  map[string]int
	closed    bool
	opTimeout time.Duration
}

func newVirtualMachineWithHotplug(vmConfig *vz.VirtualMachineConfiguration, tags []string) (*vz.VirtualMachine, *HotplugPool, error) {
	vmCaptureMu.Lock()
	runtime.LockOSThread()
	capturing := bool(C.vzEngBeginCapture())
	machine, err := vz.NewVirtualMachine(vmConfig)
	var vmPtr, queuePtr unsafe.Pointer
	if capturing {
		C.vzEngEndCapture(&vmPtr, &queuePtr)
	}
	runtime.UnlockOSThread()
	vmCaptureMu.Unlock()

	if err != nil {
		if vmPtr != nil || queuePtr != nil {
			C.vzEngRelease(vmPtr, queuePtr)
		}
		return nil, nil, err
	}
	if vmPtr == nil || queuePtr == nil {
		if vmPtr != nil || queuePtr != nil {
			C.vzEngRelease(vmPtr, queuePtr)
		}
		if len(tags) == 0 {
			return machine, &HotplugPool{
				slots:     []VirtioFSSlotInfo{},
				tagIndex:  map[string]int{},
				opTimeout: defaultHotplugTimeout,
			}, nil
		}
		return machine, nil, nil
	}

	pool := &HotplugPool{
		vmPtr:     vmPtr,
		queuePtr:  queuePtr,
		slots:     make([]VirtioFSSlotInfo, len(tags)),
		tagIndex:  make(map[string]int, len(tags)),
		opTimeout: defaultHotplugTimeout,
	}
	for i, t := range tags {
		pool.slots[i] = VirtioFSSlotInfo{Tag: t}
		pool.tagIndex[t] = i
	}
	runtime.SetFinalizer(pool, func(p *HotplugPool) { p.Close() })
	return machine, pool, nil
}

func (p *HotplugPool) rawHandles() (unsafe.Pointer, unsafe.Pointer) {
	if p == nil {
		return nil, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, nil
	}
	return p.vmPtr, p.queuePtr
}

// Close releases retained ObjC handles.
func (p *HotplugPool) Close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	vmPtr, queuePtr := p.vmPtr, p.queuePtr
	p.vmPtr, p.queuePtr = nil, nil
	p.mu.Unlock()
	if vmPtr != nil || queuePtr != nil {
		C.vzEngRelease(vmPtr, queuePtr)
	}
}

// Slots returns a snapshot of all configured hotplug slots.
func (p *HotplugPool) Slots() VirtioFSSlotsStatus {
	if p == nil {
		return VirtioFSSlotsStatus{
			Supported: false,
			Slots:     []VirtioFSSlotInfo{},
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	out := VirtioFSSlotsStatus{
		Supported: !p.closed && len(p.slots) > 0,
		Total:     len(p.slots),
		Slots:     make([]VirtioFSSlotInfo, len(p.slots)),
	}
	for i, s := range p.slots {
		out.Slots[i] = s
		if !s.InUse {
			out.Available++
		}
	}
	return out
}

// Mount binds hostPath to a free VirtioFS hotplug slot (idempotent if already bound).
func (p *HotplugPool) Mount(ctx context.Context, hostPath string, readOnly bool) (string, error) {
	if p == nil {
		return "", ErrHotplugVMNotRunning
	}
	clean, err := validateHotplugHostPath(hostPath)
	if err != nil {
		return "", err
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return "", ErrHotplugVMNotRunning
	}

	// Idempotent check for an already mounted identical path + mode.
	for i := range p.slots {
		if p.slots[i].InUse && p.slots[i].HostPath == clean && p.slots[i].ReadOnly == readOnly {
			return p.slots[i].Tag, nil
		}
	}

	freeIdx := -1
	for i := range p.slots {
		if !p.slots[i].InUse {
			freeIdx = i
			break
		}
	}
	if freeIdx < 0 {
		return "", ErrHotplugNoFreeSlots
	}

	tag := p.slots[freeIdx].Tag
	if err := p.setShareLocked(ctx, tag, clean, readOnly, true); err != nil {
		return "", err
	}
	p.slots[freeIdx].InUse = true
	p.slots[freeIdx].HostPath = clean
	p.slots[freeIdx].ReadOnly = readOnly
	return tag, nil
}

// Unmount releases a hotplug slot immediately by tag or hostPath, revoking host authorization.
func (p *HotplugPool) Unmount(ctx context.Context, tag, hostPath string) error {
	if p == nil {
		return ErrHotplugVMNotRunning
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return ErrHotplugVMNotRunning
	}

	idx := -1
	if strings.TrimSpace(tag) != "" {
		if found, ok := p.tagIndex[strings.TrimSpace(tag)]; ok {
			idx = found
		}
	} else if strings.TrimSpace(hostPath) != "" {
		clean := filepath.Clean(hostPath)
		if resolved, err := filepath.EvalSymlinks(clean); err == nil {
			clean = resolved
		}
		for i := range p.slots {
			if p.slots[i].InUse && p.slots[i].HostPath == clean {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		return ErrHotplugSlotNotFound
	}
	if err := p.setShareLocked(ctx, p.slots[idx].Tag, "", false, false); err != nil {
		return err
	}
	p.slots[idx].InUse = false
	p.slots[idx].HostPath = ""
	p.slots[idx].ReadOnly = false
	return nil
}

func (p *HotplugPool) setShareLocked(ctx context.Context, tag, hostPath string, readOnly, rollbackOnTimeout bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	timeout := p.opTimeout
	if deadline, ok := ctx.Deadline(); ok {
		rem := time.Until(deadline)
		if rem <= 0 {
			return context.DeadlineExceeded
		}
		if rem < timeout {
			timeout = rem
		}
	}
	cTag := C.CString(tag)
	defer C.free(unsafe.Pointer(cTag))
	var cPath *C.char
	if hostPath != "" {
		cPath = C.CString(hostPath)
		defer C.free(unsafe.Pointer(cPath))
	}
	var timedOut C.bool
	var errOut *C.char
	ok := bool(C.vzEngSetShare(p.vmPtr, p.queuePtr, cTag, cPath, C.bool(readOnly), C.bool(rollbackOnTimeout), C.int64_t(timeout.Milliseconds()), &timedOut, &errOut))
	var msg string
	if errOut != nil {
		msg = C.GoString(errOut)
		C.free(unsafe.Pointer(errOut))
	}
	if ok {
		return nil
	}
	if bool(timedOut) {
		return fmt.Errorf("%w: %s", ErrHotplugTimeout, msg)
	}
	return errors.New(msg)
}

func validateHotplugHostPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("%w: must be an absolute directory path", ErrHotplugInvalidPath)
	}
	resolved, err := filepath.EvalSymlinks(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrHotplugInvalidPath, err)
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("%w: path is not an accessible directory", ErrHotplugInvalidPath)
	}
	clean := filepath.Clean(resolved)
	if clean == "/" || clean == "/System" || clean == "/Library" || clean == "/Users" {
		return "", fmt.Errorf("%w: refusing broad system root %q", ErrHotplugInvalidPath, clean)
	}
	return clean, nil
}
