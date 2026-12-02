//go:build linux

package guestd

import "os"

func handleResourcesSample() (ResourcesSampleResult, error) {
	return sampleResourcesFromProc("/proc", os.Getpagesize())
}
