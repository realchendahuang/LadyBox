//go:build !darwin && !linux

package managedproxy

import "net"

func verifyPeerCred(_ net.Conn) error { return nil }
