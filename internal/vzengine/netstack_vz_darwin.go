//go:build darwin

package vzengine

import (
	"os"

	"github.com/Code-Hex/vz/v3"
)

// probeVZAttachmentMTU verifies that Apple's VZFileHandleNetworkDeviceAttachment
// accepts SetMaximumTransmissionUnit(mtu) on the current macOS release.
func probeVZAttachmentMTU(vzFile *os.File, mtu int) bool {
	if mtu <= DefaultMTU {
		return true
	}
	if vzFile == nil {
		return false
	}
	att, err := vz.NewFileHandleNetworkDeviceAttachment(vzFile)
	if err != nil {
		return false
	}
	if err := att.SetMaximumTransmissionUnit(mtu); err != nil {
		return false
	}
	return att.MaximumTransmissionUnit() == mtu
}
