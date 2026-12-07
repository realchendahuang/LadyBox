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

type vsockDialState struct {
	mu        sync.Mutex
	abandoned bool
	ch        chan vsockFDResult
}

type vsockFDResult struct {
	fd  int
	err error
}

//export vzVsockConnectCallback
func vzVsockConnectCallback(handle C.uintptr_t, dupFD C.int, posixErrno C.int, errCStr *C.char) {
	var errMsg string
	if errCStr != nil {
		errMsg = C.GoString(errCStr)
		C.free(unsafe.Pointer(errCStr))
	}
	h := cgo.Handle(handle)
	st, _ := h.Value().(*vsockDialState)
	h.Delete()

	fd := int(dupFD)
	if st == nil {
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
	go b.forwardReverseFD(uint32(port), fd)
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

func cgoVsockConnectFD(ctx context.Context, vmPtr, queuePtr unsafe.Pointer, port uint32) (int, error) {
	if err := ctx.Err(); err != nil {
		return -1, err
	}
	if vmPtr == nil || queuePtr == nil {
		return -1, errors.New("vsock VM handles unavailable")
	}
	st := &vsockDialState{
		ch: make(chan vsockFDResult, 1),
	}
	h := cgo.NewHandle(st)
	C.lbvzVsockConnectToPort(vmPtr, queuePtr, C.uint32_t(port), C.uintptr_t(h))

	select {
	case res := <-st.ch:
		return res.fd, res.err
	case <-ctx.Done():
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
		return -1, ctx.Err()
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
