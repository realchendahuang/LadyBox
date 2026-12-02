//go:build !linux

package guestd

import (
	"context"
	"errors"
)

func ServeVsockRPC(context.Context, uint32) error {
	return errors.New("AF_VSOCK guest daemon is Linux-only")
}

func ServeVsockDial(context.Context, uint32) error {
	return errors.New("AF_VSOCK guest dialer is Linux-only")
}

func ServeVsockHostBridge(context.Context, int, uint32) error {
	return errors.New("AF_VSOCK hostbridge is Linux-only")
}

func ServeVsockPTY(context.Context, uint32) error {
	return errors.New("AF_VSOCK PTY server is Linux-only")
}
