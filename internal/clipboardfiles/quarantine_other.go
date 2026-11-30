//go:build !darwin && !windows

package clipboardfiles

// ApplyQuarantine is a best-effort no-op on platforms without a native
// quarantine xattr or Mark-of-the-Web mechanism.
func ApplyQuarantine(string) error {
	return nil
}
