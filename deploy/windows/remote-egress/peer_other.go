//go:build !windows

package main

func deriveAppContainerSID(string) (string, bool) {
	return "", false
}

func verifySandboxLoopbackPeer(string, string, string) bool {
	return false
}
