package guestprofile

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/sylvinus/agent-vm/internal/paths"
)

var hostUserHomePathRe = regexp.MustCompile(`^/(?:Users|home|[a-z]/Users)/([^/]+)(/.*)?$`)

// IsRedactedHomePath reports whether hostDirectory sits under a host user's home
// directory outside system temp folders and should use a redacted guest path.
func IsRedactedHomePath(hostDirectory string) bool {
	raw := paths.Guest(paths.Host(hostDirectory))
	return hostUserHomePathRe.MatchString(raw) && !isHostTempPath(hostDirectory)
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

// LinuxProjectPath maps a host project directory to its redacted guest mount path.
func LinuxProjectPath(workHome, hostDirectory string) string {
	raw := paths.Guest(paths.Host(hostDirectory))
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
