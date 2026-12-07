//go:build darwin

#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#import <dispatch/dispatch.h>
#import <os/lock.h>
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void vzVsockConnectCallback(uintptr_t handle, int dupFD, int posixErrno, char *errMsg);
extern void vzVsockReverseAcceptCallback(uintptr_t handle, uint32_t port, int dupFD);
extern void vzVsockDeleteHandleCallback(uintptr_t handle);

static int lbvzExtractPosixErrno(NSError *err) {
	NSError *cur = err;
	for (int depth = 0; cur != nil && depth < 6; depth++) {
		if ([cur.domain isEqualToString:NSPOSIXErrorDomain] && cur.code > 0) {
			return (int)cur.code;
		}
		id underlying = cur.userInfo[NSUnderlyingErrorKey];
		if ([underlying isKindOfClass:[NSError class]]) {
			cur = (NSError *)underlying;
		} else {
			break;
		}
	}
	return 0;
}

void lbvzVsockRetainHandles(void *vmPtr, void *queuePtr) {
	@autoreleasepool {
		if (vmPtr != NULL) {
			[(id)vmPtr retain];
		}
		if (queuePtr != NULL) {
			dispatch_retain((dispatch_queue_t)queuePtr);
		}
	}
}

void lbvzVsockReleaseHandles(void *vmPtr, void *queuePtr) {
	@autoreleasepool {
		if (vmPtr != NULL) {
			[(id)vmPtr release];
		}
		if (queuePtr != NULL) {
			dispatch_release((dispatch_queue_t)queuePtr);
		}
	}
}

void lbvzVsockConnectToPort(void *vmPtr, void *queuePtr, uint32_t port, uintptr_t handle) {
	if (vmPtr == NULL || queuePtr == NULL) {
		vzVsockConnectCallback(handle, -1, 0, strdup("vsock VM handles unavailable"));
		return;
	}
	id vmRef = [(id)vmPtr retain];
	dispatch_async((dispatch_queue_t)queuePtr, ^{
		@autoreleasepool {
			@try {
				VZVirtualMachine *vm = (VZVirtualMachine *)vmRef;
				VZVirtualMachineState st = vm.state;
				if (st != VZVirtualMachineStateRunning && st != VZVirtualMachineStateStarting) {
					[vmRef release];
					vzVsockConnectCallback(handle, -1, 0, strdup("VM is not running"));
					return;
				}
				NSArray<VZSocketDevice *> *devs = vm.socketDevices;
				VZVirtioSocketDevice *sockDev = nil;
				if (devs != nil && devs.count > 0 && [devs[0] isKindOfClass:[VZVirtioSocketDevice class]]) {
					sockDev = (VZVirtioSocketDevice *)devs[0];
				}
				if (sockDev == nil) {
					[vmRef release];
					vzVsockConnectCallback(handle, -1, 0, strdup("VM has no virtio socket device"));
					return;
				}
				[sockDev connectToPort:port completionHandler:^(VZVirtioSocketConnection *conn, NSError *err) {
					@autoreleasepool {
						int dupFD = -1;
						int posixErrno = 0;
						char *errStr = NULL;
						if (err != nil || conn == nil) {
							if (conn != nil) {
								[conn close];
							}
							posixErrno = lbvzExtractPosixErrno(err);
							NSString *desc = err != nil ? [err localizedDescription] : @"vsock connect returned nil connection";
							const char *utf8 = desc != nil ? [desc UTF8String] : NULL;
							errStr = strdup(utf8 != NULL ? utf8 : "vsock connect failed");
						} else {
							int rawFD = conn.fileDescriptor;
							if (rawFD < 0) {
								[conn close];
								errStr = strdup("vsock connection has invalid file descriptor");
							} else {
								dupFD = fcntl(rawFD, F_DUPFD_CLOEXEC, 0);
								int savedErrno = errno;
								// Atomically clear VZVirtioSocketConnection->_socket._fd = -1 so
								// Objective-C autorelease / GC never double-closes the FD number.
								[conn close];
								if (dupFD < 0) {
									posixErrno = savedErrno;
									const char *emsg = strerror(savedErrno);
									errStr = strdup(emsg != NULL ? emsg : "fcntl F_DUPFD_CLOEXEC failed");
								}
							}
						}
						vzVsockConnectCallback(handle, dupFD, posixErrno, errStr);
					}
				}];
				[vmRef release];
			} @catch (NSException *ex) {
				[vmRef release];
				NSString *msg = [NSString stringWithFormat:@"%@: %@", ex.name ?: @"NSException", ex.reason ?: @"unknown error"];
				const char *utf8 = [msg UTF8String];
				vzVsockConnectCallback(handle, -1, 0, strdup(utf8 != NULL ? utf8 : "NSException in vsock connect"));
			}
		}
	});
}

@interface LadyBoxVZVsockListenerDelegate : NSObject <VZVirtioSocketListenerDelegate> {
	os_unfair_lock _lock;
	uintptr_t _handle;
}
- (instancetype)initWithHandle:(uintptr_t)handle;
- (void)invalidate;
@end

@implementation LadyBoxVZVsockListenerDelegate
- (instancetype)initWithHandle:(uintptr_t)handle {
	self = [super init];
	if (self != nil) {
		_lock = OS_UNFAIR_LOCK_INIT;
		_handle = handle;
	}
	return self;
}
- (void)invalidate {
	os_unfair_lock_lock(&_lock);
	_handle = 0;
	os_unfair_lock_unlock(&_lock);
}
- (BOOL)listener:(VZVirtioSocketListener *)listener shouldAcceptNewConnection:(VZVirtioSocketConnection *)connection fromSocketDevice:(VZVirtioSocketDevice *)socketDevice {
	if (connection == nil) {
		return NO;
	}
	os_unfair_lock_lock(&_lock);
	uintptr_t h = _handle;
	os_unfair_lock_unlock(&_lock);
	if (h == 0) {
		[connection close];
		return NO;
	}
	int rawFD = connection.fileDescriptor;
	if (rawFD < 0) {
		[connection close];
		return NO;
	}
	uint32_t dstPort = connection.destinationPort;
	int dupFD = fcntl(rawFD, F_DUPFD_CLOEXEC, 0);
	// Atomically set connection->_socket._fd = -1 to eliminate go-vz double-close.
	[connection close];
	if (dupFD < 0) {
		return NO;
	}
	vzVsockReverseAcceptCallback(h, dstPort, dupFD);
	return YES;
}
@end

bool lbvzVsockCreateListener(uintptr_t handle, void **listenerOut, void **delegateOut) {
	@autoreleasepool {
		LadyBoxVZVsockListenerDelegate *del = [[LadyBoxVZVsockListenerDelegate alloc] initWithHandle:handle];
		if (del == nil) {
			return false;
		}
		VZVirtioSocketListener *ln = [[VZVirtioSocketListener alloc] init];
		if (ln == nil) {
			[del release];
			return false;
		}
		[ln setDelegate:del];
		*listenerOut = (void *)ln;
		*delegateOut = (void *)del;
		return true;
	}
}

bool lbvzVsockBindListenerPort(void *vmPtr, void *queuePtr, void *listenerPtr, uint32_t port, char **errOut) {
	if (vmPtr == NULL || queuePtr == NULL || listenerPtr == NULL) {
		if (errOut != NULL) *errOut = strdup("vsock listener handles unavailable");
		return false;
	}
	__block bool ok = false;
	__block char *localErr = NULL;
	dispatch_sync((dispatch_queue_t)queuePtr, ^{
		@autoreleasepool {
			@try {
				VZVirtualMachine *vm = (VZVirtualMachine *)vmPtr;
				NSArray<VZSocketDevice *> *devs = vm.socketDevices;
				if (devs == nil || devs.count == 0 || ![devs[0] isKindOfClass:[VZVirtioSocketDevice class]]) {
					localErr = strdup("VM has no virtio socket device");
					return;
				}
				VZVirtioSocketDevice *sockDev = (VZVirtioSocketDevice *)devs[0];
				[sockDev setSocketListener:(VZVirtioSocketListener *)listenerPtr forPort:port];
				ok = true;
			} @catch (NSException *ex) {
				NSString *msg = [NSString stringWithFormat:@"%@: %@", ex.name ?: @"NSException", ex.reason ?: @"unknown error"];
				const char *utf8 = [msg UTF8String];
				localErr = strdup(utf8 != NULL ? utf8 : "NSException setting vsock listener");
			}
		}
	});
	if (errOut != NULL) *errOut = localErr;
	else if (localErr != NULL) free(localErr);
	return ok;
}

void lbvzVsockTeardownListener(void *vmPtr, void *queuePtr, void *listenerPtr, void *delegatePtr, const uint32_t *ports, int portCount, uintptr_t handle) {
	if (delegatePtr != NULL) {
		[(LadyBoxVZVsockListenerDelegate *)delegatePtr invalidate];
	}
	uint32_t *portsCopy = NULL;
	if (ports != NULL && portCount > 0) {
		portsCopy = (uint32_t *)malloc(sizeof(uint32_t) * (size_t)portCount);
		if (portsCopy != NULL) {
			memcpy(portsCopy, ports, sizeof(uint32_t) * (size_t)portCount);
		} else {
			portCount = 0;
		}
	}
	if (vmPtr != NULL && queuePtr != NULL) {
		id vmRef = [(id)vmPtr retain];
		int count = portCount;
		dispatch_async((dispatch_queue_t)queuePtr, ^{
			@autoreleasepool {
				@try {
					VZVirtualMachine *vm = (VZVirtualMachine *)vmRef;
					NSArray<VZSocketDevice *> *devs = vm.socketDevices;
					if (devs != nil && devs.count > 0 && [devs[0] isKindOfClass:[VZVirtioSocketDevice class]]) {
						VZVirtioSocketDevice *sockDev = (VZVirtioSocketDevice *)devs[0];
						for (int i = 0; i < count; i++) {
							[sockDev removeSocketListenerForPort:portsCopy[i]];
						}
					}
				} @catch (NSException *ex) {
				}
				if (portsCopy != NULL) {
					free(portsCopy);
				}
				if (listenerPtr != NULL) {
					[(VZVirtioSocketListener *)listenerPtr setDelegate:nil];
					[(id)listenerPtr release];
				}
				if (delegatePtr != NULL) {
					[(id)delegatePtr release];
				}
				[vmRef release];
				if (handle != 0) {
					vzVsockDeleteHandleCallback(handle);
				}
			}
		});
		return;
	}
	@autoreleasepool {
		if (portsCopy != NULL) {
			free(portsCopy);
		}
		if (listenerPtr != NULL) {
			[(VZVirtioSocketListener *)listenerPtr setDelegate:nil];
			[(id)listenerPtr release];
		}
		if (delegatePtr != NULL) {
			[(id)delegatePtr release];
		}
		if (handle != 0) {
			vzVsockDeleteHandleCallback(handle);
		}
	}
}
