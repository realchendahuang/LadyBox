package guestd

import "testing"

func TestIsAllowedVsockPeerCID(t *testing.T) {
	if !isAllowedVsockPeerCID(vsockHostCID) {
		t.Fatalf("expected host CID %d to be allowed", vsockHostCID)
	}
	for _, cid := range []uint32{0, 1, 3, 4, 42, 0xffffffff} {
		if isAllowedVsockPeerCID(cid) {
			t.Fatalf("expected non-host CID %d to be rejected", cid)
		}
	}
}
