//go:build darwin

package clipboardfiles

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sys/unix"
)

const quarantineAttrName = "com.apple.quarantine"

// ApplyQuarantine tags a regular host file received from the guest with macOS
// Gatekeeper quarantine metadata (com.apple.quarantine) without following
// symlinks. Errors are non-fatal for callers.
func ApplyQuarantine(path string) error {
	if path == "" {
		return nil
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	value := fmt.Sprintf("0081;%08x;LadyBox;%s", time.Now().Unix(), strings.ToUpper(uuid.NewString()))
	return unix.Setxattr(path, quarantineAttrName, []byte(value), unix.XATTR_NOFOLLOW)
}
