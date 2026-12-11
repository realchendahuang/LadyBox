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

func TestValidAccountNetnsID(t *testing.T) {
	for _, valid := range []string{
		"default",
		"0123456789abcdef01234567",
		"aaaaaaaaaaaaaaaaaaaaaaaa",
	} {
		if !validAccountNetnsID(valid) {
			t.Fatalf("expected account netns ID %q to be valid", valid)
		}
	}
	for _, invalid := range []string{
		"",
		"DEFAULT",
		"default/foo",
		"../default",
		"0123456789abcdef0123456",
		"0123456789abcdef012345678",
		"0123456789ABCDEF01234567",
		"zzzzzzzzzzzzzzzzzzzzzzzz",
	} {
		if validAccountNetnsID(invalid) {
			t.Fatalf("expected account netns ID %q to be rejected", invalid)
		}
	}
}
