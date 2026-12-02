package browser

import (
	"context"
	"errors"
	"net"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Browser control goes through the shared guestconn transport (AF_VSOCK:9002
// with multiplexed Go SSH fallback).
func (s *Service) dialGuestBrowser(ctx context.Context, _ context.Context) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.deps.Guest == nil {
		return nil, errors.New("工作区命令执行器不可用")
	}
	dialer, ok := s.deps.Guest.(core.GuestTCPDialer)
	if !ok {
		return nil, errors.New("隔离环境网络通道不可用")
	}
	return dialer.DialGuestTCP(ctx, "127.0.0.1:18500")
}
