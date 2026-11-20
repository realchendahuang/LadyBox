//go:build linux

package env

import "testing"

func TestLinuxPlatformDefaultsToNativeKeyboard(t *testing.T) {
	if got := defaultKeyboard(); got != "native" {
		t.Fatalf("default keyboard on Linux = %q", got)
	}
}
