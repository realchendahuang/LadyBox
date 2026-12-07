//go:build !linux

package guestd

import "errors"

func handleResourcesSample() (ResourcesSampleResult, error) {
	return ResourcesSampleResult{}, errors.New("resources.sample is Linux-only")
}
