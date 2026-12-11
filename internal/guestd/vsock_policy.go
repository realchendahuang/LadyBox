package guestd

// vsockHostCID matches Linux unix.VMADDR_CID_HOST (2): the hypervisor host peer.
const vsockHostCID uint32 = 2

// isAllowedVsockPeerCID enforces that only connections originating from the
// hypervisor host (VMADDR_CID_HOST == 2) are accepted by ws-sessiond's
// AF_VSOCK listeners, blocking guest-local loopback escalation (e.g. via
// vsock_loopback from low-privilege accounts such as webuser).
func isAllowedVsockPeerCID(cid uint32) bool {
	return cid == vsockHostCID
}

// validAccountNetnsID validates an account identifier accepted by the
// AF_VSOCK loopback netns forwarder ("netns:<id>:127.0.0.1:<port>").
// Matches ws-account-ns.py: both the default account ("default") and
// 24-hex managed/adopted profile IDs receive isolated ws-<sha256[:10]>
// network namespaces when bound to dedicated exits.
func validAccountNetnsID(id string) bool {
	if id == "default" {
		return true
	}
	if len(id) != 24 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}
