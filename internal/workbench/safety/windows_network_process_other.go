//go:build !windows

package safety

func containWindowsNetworkProcess() error { return nil }
