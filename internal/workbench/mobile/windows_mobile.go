package mobile

import (
	"errors"
	"io/fs"
	"net/url"
	"path"
	"path/filepath"
	"strings"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// The host owns the record and live mount. No phone parameter supplies a guest
// directory, project grant, or execution identity to the native CLI.
func (s *Service) windowsConversationInput(record *core.MobileRecord, input map[string]any) error {
	if !s.isWindowsGuest() {
		return nil
	}
	if s.deps.Runtime.WindowsProfile().Remote() {
		if s.deps.Guest == nil {
			return core.ErrTerminalNotReady
		}
		home, err := s.deps.Guest.RemoteWindowsCLIWorkspace(record.Workspace)
		if err != nil {
			return err
		}
		input["workspace"] = home
		return nil
	}
	if s.deps.Projects == nil {
		return core.ErrTerminalNotReady
	}
	if _, err := s.deps.Projects.ProjectWorkspace(record.Workspace); err != nil {
		return err
	}
	projID, projPath, projGrant, err := s.deps.Projects.WindowsProjectForHost(record.Workspace)
	if err != nil {
		return err
	}
	input["workspace"], input["project_id"], input["grant"] = projPath, projID, projGrant
	return nil
}

var errWindowsLegacyMobile = errors.New("这段历史来自尚未适配 Windows 的旧移动会话，记录已保留；请在原运行环境接续，或在 Windows 新建共享会话")

func windowsMediaFileName(root, cwd, reference string) (string, error) {
	value, err := url.PathUnescape(reference)
	if err != nil || value == "" || len(value) > 4096 || strings.ContainsRune(value, 0) {
		return "", fs.ErrInvalid
	}
	normalize := func(value string) string { return strings.ReplaceAll(value, "\\", "/") }
	root, cwd, value = strings.TrimRight(normalize(root), "/"), normalize(cwd), normalize(value)
	if !core.WindowsCLIAbsolutePath(root) || strings.HasPrefix(value, "/") {
		return "", fs.ErrPermission
	}
	if cwd == "" {
		cwd = root
	}
	if !core.CLIWorkspaceWithin(path.Clean(cwd), root, true) {
		return "", fs.ErrPermission
	}
	if !core.WindowsCLIAbsolutePath(value) {
		if strings.Contains(value, ":") {
			return "", fs.ErrPermission
		}
		value = path.Join(cwd, value)
	}
	value = path.Clean(value)
	if !core.CLIWorkspaceWithin(value, root, true) || len(value) <= len(root)+1 {
		return "", fs.ErrPermission
	}
	name := value[len(root)+1:]
	if !fs.ValidPath(name) || strings.Contains(name, ":") {
		return "", fs.ErrPermission
	}
	return filepath.Localize(name)
}
