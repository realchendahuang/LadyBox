//go:build windows

package clipboardfiles

import (
	"errors"
	"os"
)

const motwContent = "[ZoneTransfer]\r\nZoneId=3\r\n"

// ApplyQuarantine tags a regular host file received from the guest with a
// Windows Mark-of-the-Web (ZoneId=3) alternate data stream. Errors are
// non-fatal for callers (for example on FAT32/exFAT volumes without ADS).
func ApplyQuarantine(path string) error {
	if path == "" {
		return nil
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	file, err := os.OpenFile(path+":Zone.Identifier", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	_, writeErr := file.WriteString(motwContent)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}
