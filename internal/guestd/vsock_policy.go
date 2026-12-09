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
