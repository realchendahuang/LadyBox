//go:build darwin

package vzengine

/*
#cgo darwin CFLAGS: -mmacosx-version-min=14.0 -x objective-c -fno-objc-arc
#cgo darwin LDFLAGS: -framework Foundation -framework Virtualization

#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

void lbvzVsockRetainHandles(void *vmPtr, void *queuePtr);
void lbvzVsockReleaseHandles(void *vmPtr, void *queuePtr);
void lbvzVsockConnectToPort(void *vmPtr, void *queuePtr, uint32_t port, uintptr_t handle);
bool lbvzVsockCreateListener(uintptr_t handle, void **listenerOut, void **delegateOut);
bool lbvzVsockBindListenerPort(void *vmPtr, void *queuePtr, void *listenerPtr, uint32_t port, char **errOut);
void lbvzVsockTeardownListener(void *vmPtr, void *queuePtr, void *listenerPtr, void *delegatePtr, const uint32_t *ports, int portCount, uintptr_t handle);
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"runtime/cgo"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

type vsockDialRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	pending map[uintptr]*vsockDialState
}

var defaultVsockDialRegistry = vsockDialRegistry{
	pending: make(map[uintptr]*vsockDialState),
}

func (r *vsockDialRegistry) register(st *vsockDialState) uintptr {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pending == nil {
		r.pending = make(map[uintptr]*vsockDialState)
	}
	r.nextID++
	if r.nextID == 0 {
		r.nextID = 1
	}
	token := uintptr(r.nextID)
	st.registry = r
	st.token = token
	r.pending[token] = st
	return token
}

func (r *vsockDialRegistry) take(token uintptr) (*vsockDialState, bool) {
	if r == nil || token == 0 {
		return nil, false
	}
	r.mu.Lock()
	st, ok := r.pending[token]
	if ok {
		delete(r.pending, token)
	}
	r.mu.Unlock()
	return st, ok
}

func (r *vsockDialRegistry) delete(token uintptr) bool {
	if r == nil || token == 0 {
		return false
	}
	r.mu.Lock()
	_, ok := r.pending[token]
	if ok {
		delete(r.pending, token)
	}
	r.mu.Unlock()
	return ok
}

func (r *vsockDialRegistry) len() int {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	n := len(r.pending)
	r.mu.Unlock()
	return n
}

type vsockDialState struct {
	mu        sync.Mutex
	abandoned bool
	ch        chan vsockFDResult
	registry  *vsockDialRegistry
	token     uintptr
}

type vsockFDResult struct {
	fd  int
	err error
}

// completeVsockConnectToken resolves a pending dial token from Objective-C.
// Because tokens live in a Go mutex-guarded registry instead of raw cgo.Handle,
// abandoning a timed-out or bridge-closed dial can immediately reclaim its entry
// while late or duplicate C callbacks still close any delivered FD without
// double-delete panics or use-after-free.
func completeVsockConnectToken(reg *vsockDialRegistry, token uintptr, fd int, posixErrno int, errMsg string) {
	st, ok := reg.take(token)
	if !ok || st == nil {
		if fd >= 0 {
			_ = unix.Close(fd)
		}
		return
	}

	var err error
	if fd < 0 {
		if posixErrno > 0 {
			errno := syscall.Errno(posixErrno)
			if errMsg != "" {
				err = fmt.Errorf("%s: %w", errMsg, errno)
			} else {
				err = errno
			}
		} else {
			if errMsg == "" {
				errMsg = "vsock connect failed"
			}
			err = errors.New(errMsg)
		}
	}

	st.mu.Lock()
	abandoned := st.abandoned
	if !abandoned {
		st.ch <- vsockFDResult{fd: fd, err: err}
	}
	st.mu.Unlock()

	if abandoned && fd >= 0 {
		_ = unix.Close(fd)
	}
}

//export vzVsockConnectCallback
func vzVsockConnectCallback(handle C.uintptr_t, dupFD C.int, posixErrno C.int, errCStr *C.char) {
	var errMsg string
	if errCStr != nil {
		errMsg = C.GoString(errCStr)
		C.free(unsafe.Pointer(errCStr))
	}
	completeVsockConnectToken(&defaultVsockDialRegistry, uintptr(handle), int(dupFD), int(posixErrno), errMsg)
}

//export vzVsockReverseAcceptCallback
func vzVsockReverseAcceptCallback(handle C.uintptr_t, port C.uint32_t, dupFD C.int) {
	fd := int(dupFD)
	h := cgo.Handle(handle)
	b, ok := h.Value().(*VsockBridge)
	if !ok || b == nil {
		if fd >= 0 {
			_ = unix.Close(fd)
		}
		return
	}
	b.acceptReverseFD(uint32(port), fd)
}

//export vzVsockDeleteHandleCallback
func vzVsockDeleteHandleCallback(handle C.uintptr_t) {
	if handle != 0 {
		cgo.Handle(handle).Delete()
	}
}

func cgoRetainVsockHandles(vmPtr, queuePtr unsafe.Pointer) {
	if vmPtr != nil || queuePtr != nil {
		C.lbvzVsockRetainHandles(vmPtr, queuePtr)
	}
}

func cgoReleaseVsockHandles(vmPtr, queuePtr unsafe.Pointer) {
	if vmPtr != nil || queuePtr != nil {
		C.lbvzVsockReleaseHandles(vmPtr, queuePtr)
	}
}

func cgoStartVsockConnect(vmPtr, queuePtr unsafe.Pointer, port uint32) *vsockDialState {
	st := &vsockDialState{
		ch: make(chan vsockFDResult, 1),
	}
	token := defaultVsockDialRegistry.register(st)
	C.lbvzVsockConnectToPort(vmPtr, queuePtr, C.uint32_t(port), C.uintptr_t(token))
	return st
}

func abandonVsockDialState(st *vsockDialState) {
	if st == nil {
		return
	}
	if st.registry != nil && st.token != 0 {
		st.registry.delete(st.token)
	}
	st.mu.Lock()
	select {
	case res := <-st.ch:
		st.mu.Unlock()
		if res.fd >= 0 {
			_ = unix.Close(res.fd)
		}
	default:
		st.abandoned = true
		st.mu.Unlock()
	}
}

func waitVsockDialState(ctx context.Context, st *vsockDialState) (int, error) {
	return waitVsockDialStateWithBridge(ctx, nil, st)
}

func waitVsockDialStateWithBridge(ctx context.Context, bridgeCtx context.Context, st *vsockDialState) (int, error) {
	var bridgeDone <-chan struct{}
	if bridgeCtx != nil {
		bridgeDone = bridgeCtx.Done()
	}
	select {
	case res := <-st.ch:
		return res.fd, res.err
	case <-ctx.Done():
		abandonVsockDialState(st)
		return -1, ctx.Err()
	case <-bridgeDone:
		abandonVsockDialState(st)
		return -1, errors.New("vsock bridge closed")
	}
}

func cgoCreateVsockListener(b *VsockBridge) (listenerPtr, delegatePtr unsafe.Pointer, handle cgo.Handle, err error) {
	h := cgo.NewHandle(b)
	var lnPtr, delPtr unsafe.Pointer
	if !bool(C.lbvzVsockCreateListener(C.uintptr_t(h), &lnPtr, &delPtr)) {
		h.Delete()
		return nil, nil, 0, errors.New("failed to allocate VZVirtioSocketListener")
	}
	return lnPtr, delPtr, h, nil
}

func cgoBindVsockListenerPort(vmPtr, queuePtr, listenerPtr unsafe.Pointer, port uint32) error {
	var errOut *C.char
	ok := bool(C.lbvzVsockBindListenerPort(vmPtr, queuePtr, listenerPtr, C.uint32_t(port), &errOut))
	var msg string
	if errOut != nil {
		msg = C.GoString(errOut)
		C.free(unsafe.Pointer(errOut))
	}
	if ok {
		return nil
	}
	if msg == "" {
		msg = "bind vsock listener port failed"
	}
	return errors.New(msg)
}

func cgoTeardownVsockListener(vmPtr, queuePtr, listenerPtr, delegatePtr unsafe.Pointer, ports []uint32, handle cgo.Handle) {
	var cPorts *C.uint32_t
	if len(ports) > 0 {
		cSlice := make([]C.uint32_t, len(ports))
		for i, p := range ports {
			cSlice[i] = C.uint32_t(p)
		}
		cPorts = &cSlice[0]
	}
	C.lbvzVsockTeardownListener(vmPtr, queuePtr, listenerPtr, delegatePtr, cPorts, C.int(len(ports)), C.uintptr_t(handle))
}
