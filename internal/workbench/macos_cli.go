package workbench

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
)

const macCLIInstall = "/usr/local/libexec/ws-cli"

const macOSLegacyWorkspaceNotice = "此历史会话仍使用原来的客机目录，文件保留在虚拟 Mac 内。要使用共享项目，请添加项目文件夹后新建会话。"

// Only a persisted terminal already bound to the old default workspace keeps
// that directory. New sessions and other host projects use approved mounts.
func (s *Server) macOSLegacyWorkspace(record *mobileRecord) string {
	if s.macosGuest == nil || record == nil || !record.Terminal ||
		record.Workspace != s.environmentDir() && record.Workspace != cage.EnvironmentIdentityDir(s.profile) {
		return ""
	}
	root := path.Join("/Users", s.macosGuest.User, ".local/share/workbench/workspace")
	if record.GuestWorkspace != path.Clean(record.GuestWorkspace) || !cliWorkspaceWithin(record.GuestWorkspace, root, false) {
		return ""
	}
	return root
}

var hostUserHomePathRe = regexp.MustCompile(`^/(?:Users|home|[a-z]/Users)/([^/]+)(/.*)?$`)

func (s *Server) linuxWorkHome() string {
	if s != nil && s.profile != "" {
		if p, err := guestprofile.Load(s.profile); err == nil && p != nil {
			return p.WorkHomePath()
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
	raw := guestPath(hostDirectory)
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

func (s *Server) cliWorkspace(workspace string) string {
	if s.macosGuest != nil {
		return macOSProjectPath(s.macosGuest.User, workspace)
	}
	if workspace == "" || isClientMountPath(workspace) || s.windowsGuest != nil {
		return guestPath(workspace)
	}
	if workspace == s.environmentDir() {
		raw := guestPath(workspace)
		if hostUserHomePathRe.MatchString(raw) && !isHostTempPath(workspace) {
			return path.Join(s.linuxWorkHome(), "Workspace")
		}
		return raw
	}
	return linuxProjectPath(s.linuxWorkHome(), workspace)
}

func (s *Server) cliHelperCommand(mode, argument string) string {
	if s.macosGuest == nil {
		return cliChannelCommand(mode, argument)
	}
	return shellescape.QuoteCommand([]string{macCLIInstall + "/bin/python3", "-I", macCLIInstall + "/macos-cli.py", mode, argument})
}

func (s *Server) macOSClaudeLaunch(workspace, payload string) string {
	// The signed project helper rechecks the exact mount and its GUI user's
	// approval before granting the CLI a controlling terminal and that cwd.
	return "exec " + shellescape.QuoteCommand([]string{"/usr/local/libexec/ws-macos-terminal", "--claude", s.cliWorkspace(workspace), payload})
}
