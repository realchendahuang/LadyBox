package files

import (
	"path"
	"strings"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ValidMacOSAttachmentPath verifies that value is a private per-attachment path inside
// the bound macOS guest user's workbench attachment staging directory.
func (s *Service) ValidMacOSAttachmentPath(value, name string) bool {
	if s.deps.Runtime == nil || s.deps.Runtime.MacOSProfile() == nil || strings.ContainsAny(value, "\\\x00\r\n") || path.Clean(value) != value {
		return false
	}
	user := s.deps.Runtime.MacOSProfile().User
	root := path.Join("/Users", user, ".local/share/workbench/attachments/files") + "/"
	relative, ok := strings.CutPrefix(value, root)
	if !ok {
		return false
	}
	parts := strings.Split(relative, "/")
	if len(parts) != 3 || parts[2] != name || !core.BrowserFileName(name) {
		return false
	}
	for _, part := range parts[:2] {
		id, err := uuid.Parse(part)
		if err != nil || id == uuid.Nil || id.String() != part {
			return false
		}
	}
	return true
}
