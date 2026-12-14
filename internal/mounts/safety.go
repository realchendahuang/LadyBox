// Package mounts is what a project's VM is given of this machine: the
// project, and the entries of ~/.agent-vm/volumes, each checked first.
package mounts

import (
	"fmt"
	"os"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/sylvinus/agent-vm/internal/paths"
)

// BaseNames are always read-only in every share. .hg: Mercurial runs the
// hooks of .hg/hgrc in a repository the user owns, which files written
// through a share are. .sl (Sapling) and .jj (Jujutsu) keep a repository's
// config, which names commands to run, in the same way. .lfsconfig is not
// one: git-lfs reads only a few URL and filter keys from it, no command.
var BaseNames = []string{".git", ".hg", ".sl", ".jj"}

// UnderName reports whether the relative path rel goes through one of names
// (BaseNames when nil), matched per component, case-insensitively.
func UnderName(rel string, names []string) bool {
	if names == nil {
		names = BaseNames
	}
	for _, c := range strings.Split(rel, "/") {
		for _, n := range names {
			if c != "" && strings.EqualFold(c, n) {
				return true
			}
		}
	}
	return false
}

// Ref is a location no share may reach.
type Ref struct {
	What string // "your home directory", ...
	Path string // physical, folded
}

// SelfRef is the What of the Ref to agent-vm's own folder.
const SelfRef = "agent-vm itself"

const homeRef = "your home directory"

// Refs are the locations no share may reach: the home folder (dotfiles,
// SSH keys, every other project), agent-vm itself (the host runs its
// files), agent-vm's state (every VM's env) and VM instance homes
// (the VMs' SSH keys and disks).
func Refs(home, self, state string, vmHomes ...string) []Ref {
	refs := []Ref{{"your home directory", home}, {SelfRef, self}, {"agent-vm's state", state}}
	for _, h := range vmHomes {
		refs = append(refs, Ref{"VM state", h})
	}
	var out []Ref
	for _, r := range refs {
		if r.Path == "" {
			continue
		}
		// Not resolved when it does not exist: as typed, never emptied, or
		// every path would be inside it.
		if p, err := paths.Real(r.Path); err == nil && p != "" {
			r.Path = p
		} else {
			r.Path = strings.TrimSuffix(r.Path, "/")
		}
		if r.Path == "" {
			continue
		}
		r.Path = paths.Fold(r.Path)
		out = append(out, r)
	}
	return out
}

// UnsafeLocation says why dir must not be shared with a VM, writable or
// not, when it is or contains the home folder, or is, contains or is inside
// one of the other refs. A project inside the home folder is what is
// expected. Compared as physical paths, whatever the case where the file
// system ignores it.
func UnsafeLocation(dir string, refs []Ref) (string, bool) {
	if p, err := paths.Real(dir); err == nil {
		dir = p
	}
	d := strings.TrimSuffix(paths.Fold(dir), "/") + "/"
	for _, r := range refs {
		p := strings.TrimSuffix(r.Path, "/") + "/"
		if strings.HasPrefix(p, d) {
			return "is, or contains, " + r.What, true
		}
		if r.What != "your home directory" && strings.HasPrefix(d, p) {
			return "is inside " + r.What, true
		}
	}
	return "", false
}

// GitDirShare says why dir must not be a writable share: it is, or is
// inside, a repository's own folder: a .git or .hg, or a bare repository
// (HEAD, objects/ and refs/, as git finds one). The read-only names apply
// below a share's root, so such a share would be writable whole, hooks and
// config included.
func GitDirShare(dir string) (string, bool) {
	if p, err := paths.Real(dir); err == nil {
		dir = p
	}
	// dir and each folder above it, the root ("/") excepted.
	root := paths.Root(dir)
	for a := strings.TrimSuffix(dir, "/"); a+"/" != root; {
		if isFile(a+"/HEAD") && isDir(a+"/objects") && isDir(a+"/refs") {
			return fmt.Sprintf("is, or is inside, a git repository's own folder (%s)", a), true
		}
		i := strings.LastIndexByte(a, '/')
		if i < 0 {
			break
		}
		a = a[:i]
	}
	if UnderName(strings.TrimPrefix(dir, root), nil) {
		return "is, or is inside, a folder git or Mercurial keeps its repository in (.git, .hg)", true
	}
	return "", false
}

// credentialRel are the places under the home folder where credentials and
// applications' data live: keys, cloud and cluster logins, password managers,
// browser profiles, keyrings. None is a project; one shared with a VM, read
// or write, is a secret given away. A project may be anywhere else in the
// home folder, so these are named. Lowercase-folded where case is ignored.
var credentialRel = []string{
	".ssh", ".aws", ".gnupg", ".pki", ".kube", ".docker", ".azure", ".oci", ".terraform.d",
	".claude", ".anthropic",
	".config", ".password-store", ".1password", ".op", ".mozilla", ".thunderbird",
	".local/share/keyrings",
	"Library",
}

// credentialFileRel are single-file credentials, package-registry tokens,
// database password files, and shell/REPL history files under the home folder
// that must never be shared with a VM, directly or through symlinks.
var credentialFileRel = []string{
	".netrc",
	".git-credentials",
	".npmrc",
	".pypirc",
	".pgpass",
	".my.cnf",
	".gem/credentials",
	".yarnrc.yml",
	".yarnrc",
	".bash_history",
	".zsh_history",
	".python_history",
	".node_repl_history",
	".psql_history",
	".mysql_history",
	".rediscli_history",
	".vault-token",
	".s3cfg",
	".boto",
	".claude.json",
	".cargo/credentials",
	".cargo/credentials.toml",
	".m2/settings.xml",
	".gradle/gradle.properties",
}

// credentialAbs are the environment variables naming a folder of that kind
// outside the home folder's defaults.
var credentialAbs = []string{"XDG_CONFIG_HOME"}

// CredentialLocation says why dir must not be shared with a VM: it is,
// contains or is inside a folder or file of credentials or applications' data
// under the home folder (see credentialRel and credentialFileRel), found in
// refs. Those locations resolved through their links count too, as dir does.
func CredentialLocation(dir string, refs []Ref) (string, bool) {
	home := ""
	for _, r := range refs {
		if r.What == homeRef {
			home = r.Path
		}
	}
	if home == "" {
		return "", false
	}
	dirCandidates := pathCandidates(dir)
	check := func(shown, p string) (string, bool) {
		credCandidates := pathCandidates(p)
		for _, d := range dirCandidates {
			for _, c := range credCandidates {
				if strings.HasPrefix(d, c) || strings.HasPrefix(c, d) {
					return "is, contains or is inside " + shown + ", which holds credentials or applications' data", true
				}
			}
		}
		return "", false
	}
	homeBase := strings.TrimSuffix(home, "/")
	for _, rel := range credentialRel {
		if why, ok := check("~/"+rel, homeBase+"/"+rel); ok {
			return why, true
		}
	}
	for _, rel := range credentialFileRel {
		if why, ok := check("~/"+rel, homeBase+"/"+rel); ok {
			return why, true
		}
	}
	for _, v := range credentialAbs {
		if p := paths.Host(os.Getenv(v)); p != "" && paths.IsAbs(p) {
			if why, ok := check(p, p); ok {
				return why, true
			}
		}
	}
	return "", false
}

func pathCandidates(p string) []string {
	clean := cleanPath(p)
	resolved := resolveSymlinkTarget(p)
	first := strings.TrimSuffix(paths.Fold(clean), "/") + "/"
	second := strings.TrimSuffix(paths.Fold(resolved), "/") + "/"
	if second == first {
		return []string{first}
	}
	return []string{first, second}
}

func cleanPath(p string) string {
	if paths.IsAbs(p) {
		return paths.Join("/", p)
	}
	return strings.TrimSuffix(p, "/")
}

func splitParent(p string) (parent, base string) {
	p = strings.TrimSuffix(p, "/")
	if p == "" || p == "/" {
		return "/", ""
	}
	i := strings.LastIndexByte(p, '/')
	if i < 0 {
		return "", p
	}
	if i == 0 {
		return "/", p[1:]
	}
	return p[:i], p[i+1:]
}

// resolveSymlinkTarget resolves p through symlinks (up to 40 hops), even when
// the final target does not exist yet.
func resolveSymlinkTarget(p string) string {
	if r, err := paths.Real(p); err == nil && r != "" {
		return r
	}
	cur := cleanPath(p)
	for hops := 0; hops < 40; hops++ {
		if r, err := paths.Real(cur); err == nil && r != "" {
			return r
		}
		fi, err := os.Lstat(cur)
		if err != nil || fi.Mode()&os.ModeSymlink == 0 {
			parent, base := splitParent(cur)
			if parent != "" && parent != cur && base != "" {
				if rp, perr := paths.Real(parent); perr == nil && rp != "" {
					return paths.Join(rp, base)
				}
			}
			return cur
		}
		target, err := os.Readlink(cur)
		if err != nil {
			return cur
		}
		if paths.IsAbs(target) {
			cur = paths.Join("/", target)
		} else {
			parent, _ := splitParent(cur)
			cur = paths.Join(parent, target)
		}
	}
	return cur
}

// UnsafeProject says why the project dir must not be shared: see
// UnsafeLocation, CredentialLocation and GitDirShare.
func UnsafeProject(dir string, refs []Ref) (string, bool) {
	if why, ok := UnsafeLocation(dir, refs); ok {
		return why, true
	}
	if why, ok := CredentialLocation(dir, refs); ok {
		return why, true
	}
	return GitDirShare(dir)
}

// Unmountable says why dir cannot be mounted as a share: whitespace, a quote,
// a backslash, a control character, or values rejected by Unwritable.
func Unmountable(dir string) (string, bool) {
	if strings.IndexFunc(dir, unicode.IsSpace) >= 0 {
		return "contains whitespace, which cannot be mounted", true
	}
	if strings.ContainsAny(dir, "\"\\") || strings.IndexFunc(dir, unicode.IsControl) >= 0 {
		return "contains a quote, a backslash or a control character", true
	}
	return Unwritable(dir)
}

// Unwritable says why s cannot go into VM config as written: Go template
// syntax ({{) and invalid UTF-8 bytes are rejected.
func Unwritable(s string) (string, bool) {
	if strings.Contains(s, "{{") {
		return "contains {{, which is reserved as a template", true
	}
	if !utf8.ValidString(s) {
		return "is not valid UTF-8", true
	}
	return "", false
}

func isFile(p string) bool { fi, err := os.Stat(p); return err == nil && fi.Mode().IsRegular() }
func isDir(p string) bool  { fi, err := os.Stat(p); return err == nil && fi.IsDir() }
