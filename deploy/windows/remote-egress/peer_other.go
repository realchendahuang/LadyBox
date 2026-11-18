//go:build !windows

package main

func verifySandboxLoopbackPeer(string, string) bool {
	return false
}
