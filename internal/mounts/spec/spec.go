// Package spec defines shared-folder data without importing a VM runtime.
package spec

type Mount struct {
	Location   string `json:"location"`
	MountPoint string `json:"mountPoint,omitempty"`
	Writable   bool   `json:"writable"`
}
