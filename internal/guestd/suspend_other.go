//go:build !linux

package guestd

import "errors"

func handlePrepareSuspend() (PrepareSuspendResult, error) {
	return PrepareSuspendResult{}, errors.New("system.prepare_suspend is Linux-only")
}
