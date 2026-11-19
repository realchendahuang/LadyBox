//go:build windows

package main

import (
	"encoding/binary"
	"net"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modiphlpapi               = syscall.NewLazyDLL("iphlpapi.dll")
	modkernel32               = syscall.NewLazyDLL("kernel32.dll")
	modadvapi32               = syscall.NewLazyDLL("advapi32.dll")
	moduserenv                = syscall.NewLazyDLL("userenv.dll")
	procGetExtendedTcpTable   = modiphlpapi.NewProc("GetExtendedTcpTable")
	procOpenProcess           = modkernel32.NewProc("OpenProcess")
	procLocalFree             = modkernel32.NewProc("LocalFree")
	procOpenProcessToken      = modadvapi32.NewProc("OpenProcessToken")
	procGetTokenInformation   = modadvapi32.NewProc("GetTokenInformation")
	procConvertSidToStringSid = modadvapi32.NewProc("ConvertSidToStringSidW")
	procFreeSid               = modadvapi32.NewProc("FreeSid")
	procDeriveAppContainerSid = moduserenv.NewProc("DeriveAppContainerSidFromAppContainerName")
)

const (
	afInet                       = 2
	tcpTableOwnerPidConnections  = 4
	mibTCPStateEstab             = 5
	processQueryLimitedInfo      = 0x1000
	tokenQuery                   = 0x0008
	tokenUserClass               = 1
	tokenIsAppContainerClass     = 29
	tokenAppContainerSidClass    = 31
	loopbackIPv4NetworkByteOrder = 0x0100007f
	brokerPortNetworkByteOrder   = 0xe945 // htons(17897) = 0x45e9 -> little-endian uint32 0x0000e945
)

type mibTCPRowOwnerPID struct {
	state      uint32
	localAddr  uint32
	localPort  uint32
	remoteAddr uint32
	remotePort uint32
	owningPID  uint32
}

type tokenUser struct {
	sid  uintptr
	attr uint32
}

type tokenAppContainerInfo struct {
	sid uintptr
}

func htons16(port uint16) uint32 {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], port)
	return uint32(binary.LittleEndian.Uint16(b[:]))
}

func sidToString(sid uintptr) (string, bool) {
	if sid == 0 {
		return "", false
	}
	var sidStrPtr *uint16
	ok, _, _ := procConvertSidToStringSid.Call(sid, uintptr(unsafe.Pointer(&sidStrPtr)))
	if ok == 0 || sidStrPtr == nil {
		return "", false
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(sidStrPtr)))
	return syscall.UTF16ToString(unsafe.Slice(sidStrPtr, 128)), true
}

func deriveAppContainerSID(packageName string) (string, bool) {
	if packageName == "" {
		return "", false
	}
	ptr, err := syscall.UTF16PtrFromString(packageName)
	if err != nil {
		return "", false
	}
	var sid uintptr
	hr, _, _ := procDeriveAppContainerSid.Call(uintptr(unsafe.Pointer(ptr)), uintptr(unsafe.Pointer(&sid)))
	if hr != 0 || sid == 0 {
		return "", false
	}
	defer procFreeSid.Call(sid)
	return sidToString(sid)
}

func verifySandboxLoopbackPeer(remoteAddr, expectedUserSID, expectedPackageSID string) bool {
	if expectedUserSID == "" || expectedPackageSID == "" {
		return false
	}
	host, portText, err := net.SplitHostPort(remoteAddr)
	if err != nil || host != "127.0.0.1" {
		return false
	}
	portNum, err := strconv.Atoi(portText)
	if err != nil || portNum < 1 || portNum > 65535 {
		return false
	}
	pid := findLoopbackOwnerPID(htons16(uint16(portNum)))
	if pid == 0 {
		return false
	}
	return verifyAppContainerProcess(pid, expectedUserSID, expectedPackageSID)
}

func findLoopbackOwnerPID(clientPortNetOrder uint32) uint32 {
	var size uint32 = 4096
	for attempt := 0; attempt < 3; attempt++ {
		buf := make([]byte, size)
		ret, _, _ := procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&size)),
			0,
			afInet,
			tcpTableOwnerPidConnections,
			0,
		)
		if ret == 122 { // ERROR_INSUFFICIENT_BUFFER
			continue
		}
		if ret != 0 || len(buf) < 4 {
			return 0
		}
		count := binary.LittleEndian.Uint32(buf[:4])
		rowSize := uint32(unsafe.Sizeof(mibTCPRowOwnerPID{}))
		maxRows := uint32(len(buf)-4) / rowSize
		if count > maxRows {
			count = maxRows
		}
		rows := unsafe.Slice((*mibTCPRowOwnerPID)(unsafe.Pointer(&buf[4])), count)
		for _, row := range rows {
			if row.state == mibTCPStateEstab &&
				row.localAddr == loopbackIPv4NetworkByteOrder &&
				(row.localPort&0xffff) == clientPortNetOrder &&
				row.remoteAddr == loopbackIPv4NetworkByteOrder &&
				(row.remotePort&0xffff) == brokerPortNetworkByteOrder {
				return row.owningPID
			}
		}
		return 0
	}
	return 0
}

func verifyAppContainerProcess(pid uint32, expectedUserSID, expectedPackageSID string) bool {
	if expectedUserSID == "" || expectedPackageSID == "" {
		return false
	}
	proc, _, _ := procOpenProcess.Call(processQueryLimitedInfo, 0, uintptr(pid))
	if proc == 0 {
		return false
	}
	defer syscall.CloseHandle(syscall.Handle(proc))
	var token syscall.Handle
	ok, _, _ := procOpenProcessToken.Call(proc, tokenQuery, uintptr(unsafe.Pointer(&token)))
	if ok == 0 {
		return false
	}
	defer syscall.CloseHandle(token)

	var isContainer uint32
	var retLen uint32
	ok, _, _ = procGetTokenInformation.Call(
		uintptr(token),
		tokenIsAppContainerClass,
		uintptr(unsafe.Pointer(&isContainer)),
		4,
		uintptr(unsafe.Pointer(&retLen)),
	)
	if ok == 0 || isContainer != 1 {
		return false
	}

	userBuf := make([]byte, 256)
	ok, _, _ = procGetTokenInformation.Call(
		uintptr(token),
		tokenUserClass,
		uintptr(unsafe.Pointer(&userBuf[0])),
		uintptr(len(userBuf)),
		uintptr(unsafe.Pointer(&retLen)),
	)
	if ok == 0 {
		return false
	}
	tu := (*tokenUser)(unsafe.Pointer(&userBuf[0]))
	actualUserSID, okUser := sidToString(tu.sid)
	if !okUser || !strings.EqualFold(actualUserSID, expectedUserSID) {
		return false
	}

	pkgBuf := make([]byte, 256)
	ok, _, _ = procGetTokenInformation.Call(
		uintptr(token),
		tokenAppContainerSidClass,
		uintptr(unsafe.Pointer(&pkgBuf[0])),
		uintptr(len(pkgBuf)),
		uintptr(unsafe.Pointer(&retLen)),
	)
	if ok == 0 {
		return false
	}
	pkgInfo := (*tokenAppContainerInfo)(unsafe.Pointer(&pkgBuf[0]))
	actualPkgSID, okPkg := sidToString(pkgInfo.sid)
	return okPkg && strings.EqualFold(actualPkgSID, expectedPackageSID)
}
