//go:build !linux

package guestd

import (
	"context"
	"errors"
)

func platformSlewClock(_ context.Context, _ int64) error {
	return errors.New("adjtime slew unsupported on non-linux guest")
}
