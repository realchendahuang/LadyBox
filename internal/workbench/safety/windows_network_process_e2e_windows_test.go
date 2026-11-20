//go:build windows

package safety

import "testing"

func TestWindowsNetworkProcessContainmentJobObject(t *testing.T) {
	if err := containWindowsNetworkProcess(); err != nil {
		t.Fatalf("containWindowsNetworkProcess failed: %v", err)
	}
	if err := containWindowsNetworkProcess(); err != nil {
		t.Fatalf("idempotent second containWindowsNetworkProcess call failed: %v", err)
	}
}
