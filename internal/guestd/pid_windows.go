//go:build windows

package guestd

func pidAlive(_ int) bool {
	return false
}
