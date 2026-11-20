package mobile

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const macCLIInstall = "/usr/local/libexec/ws-cli"

const macOSLegacyWorkspaceNotice = "此历史会话仍使用原来的客机目录，文件保留在虚拟 Mac 内。要使用共享项目，请添加项目文件夹后新建会话。"

// macOSLegacyWorkspace retains the legacy default workspace path only for a persisted
// terminal already bound to that directory. New sessions use approved host mounts.
func (s *Service) macOSLegacyWorkspace(record *core.MobileRecord) string {
	if s.deps.Runtime == nil {
		return ""
	}
	mac := s.deps.Runtime.MacOSProfile()
	envDir := ""
	if s.deps.Guest != nil {
		envDir = s.deps.Guest.EnvironmentDir()
	}
	if mac == nil || record == nil || !record.Terminal ||
		record.Workspace != envDir && record.Workspace != cage.EnvironmentIdentityDir(s.profile()) {
		return ""
	}
	root := path.Join("/Users", mac.User, ".local/share/workbench/workspace")
	if record.GuestWorkspace != path.Clean(record.GuestWorkspace) || !core.CLIWorkspaceWithin(record.GuestWorkspace, root, false) {
		return ""
	}
	return root
}

var hostUserHomePathRe = regexp.MustCompile(`^/(?:Users|home|[a-z]/Users)/([^/]+)(/.*)?$`)

func (s *Service) linuxWorkHome() string {
	if p := s.profile(); p != "" {
		if prof, err := guestprofile.Load(p); err == nil && prof != nil {
			return prof.WorkHomePath()
		}
	}
	return "/home/devuser"
}

func isHostTempPath(hostPath string) bool {
	tmp := os.TempDir()
	if tmp == "" {
		return false
	}
	for _, candidate := range []string{tmp, filepath.ToSlash(tmp)} {
		if realTmp, err := filepath.EvalSymlinks(candidate); err == nil && realTmp != "" {
			if _, ok := paths.In(paths.Host(hostPath), paths.Host(realTmp)); ok {
				return true
			}
		}
		if _, ok := paths.In(paths.Host(hostPath), paths.Host(candidate)); ok {
			return true
		}
	}
	return false
}

func linuxProjectPath(workHome, hostDirectory string) string {
	raw := core.GuestPath(hostDirectory)
	if !hostUserHomePathRe.MatchString(raw) || isHostTempPath(hostDirectory) {
		return raw
	}
	base := path.Base(strings.TrimRight(raw, "/"))
	var slug strings.Builder
	for _, r := range base {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == '-' {
			slug.WriteRune(r)
		} else {
			slug.WriteByte('-')
		}
	}
	cleanSlug := strings.Trim(slug.String(), "-.")
	lowerSlug := strings.ToLower(cleanSlug)
	if cleanSlug == "" || strings.Contains(lowerSlug, "ladybox") || strings.Contains(lowerSlug, "cage") {
		cleanSlug = "project"
	}
	if len(cleanSlug) > 40 {
		cleanSlug = cleanSlug[:40]
	}
	digest := sha256.Sum256([]byte(raw))
	if workHome == "" {
		workHome = "/home/devuser"
	}
	return path.Join(workHome, "Projects", fmt.Sprintf("%s-%x", cleanSlug, digest[:6]))
}

func (s *Service) cliWorkspace(workspace string) string {
	if s.deps.Runtime != nil {
		if mac := s.deps.Runtime.MacOSProfile(); mac != nil && s.deps.Projects != nil {
			return s.deps.Projects.MacOSProjectPath(mac.User, workspace)
		}
	}
	isClientMount := s.deps.Projects != nil && s.deps.Projects.IsClientMountPath(workspace)
	if workspace == "" || isClientMount || s.isWindowsGuest() {
		return core.GuestPath(workspace)
	}
	envDir := ""
	if s.deps.Guest != nil {
		envDir = s.deps.Guest.EnvironmentDir()
	}
	if envDir != "" && workspace == envDir {
		raw := core.GuestPath(workspace)
		if hostUserHomePathRe.MatchString(raw) && !isHostTempPath(workspace) {
			return path.Join(s.linuxWorkHome(), "Workspace")
		}
		return raw
	}
	return linuxProjectPath(s.linuxWorkHome(), workspace)
}

func (s *Service) cliHelperCommand(mode, argument string) string {
	if !s.isMacOSGuest() {
		return s.cliChannelCommand(mode, argument)
	}
	return shellescape.QuoteCommand([]string{macCLIInstall + "/bin/python3", "-I", macCLIInstall + "/macos-cli.py", mode, argument})
}

func (s *Service) macOSClaudeLaunch(workspace, payload string) string {
	// The signed project helper rechecks the exact mount and its GUI user's
	// approval before granting the CLI a controlling terminal and that cwd.
	return "exec " + shellescape.QuoteCommand([]string{"/usr/local/libexec/ws-macos-terminal", "--claude", s.cliWorkspace(workspace), payload})
}
