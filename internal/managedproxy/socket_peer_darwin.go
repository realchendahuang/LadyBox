//go:build darwin

package managedproxy

import (
	"errors"
	"net"

	"golang.org/x/sys/unix"
)

func verifyPeerCred(conn net.Conn) error {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("proxy control connection is not a unix socket")
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return err
	}
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if err != nil {
			credErr = err
			return
		}
		if cred.Uid != uint32(currentUID()) {
			credErr = errors.New("proxy control socket peer is not owned by the current user")
		}
	}); err != nil {
		return err
	}
	return credErr
}
