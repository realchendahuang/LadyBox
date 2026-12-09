package guestd

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

var (
	guestProfileJSONPath = "/etc/workbench/profile.json"
	userdataHomesEnvPath = "/etc/workbench/userdata-homes.env"
	currentOSUserFn      = user.Current
	lookupOSUserFn       = user.Lookup
	lookupOSUserIdFn     = user.LookupId
	geteuidFn            = os.Geteuid
	getegidFn            = os.Getegid
)

// resolveGuestWorkUser returns the actual guest workspace OS user rather than
// root when ws-sessiond runs as a privileged system service (uid 0). It reads
// guest-local configuration (/etc/workbench/profile.json, userdata-homes.env,
// WORK_USER env, fallback "devuser", or uid 1000) and resolves the real passwd
// entry via user.Lookup.
func resolveGuestWorkUser() *user.User {
	cur, err := currentOSUserFn()
	if err == nil && cur != nil && cur.Uid != "0" && cur.Username != "root" {
		return cur
	}
	var candidates []string
	appendCandidate := func(raw string) {
		name := strings.TrimSpace(raw)
		if name == "" || name == "root" {
			return
		}
		for _, existing := range candidates {
			if existing == name {
				return
			}
		}
		candidates = append(candidates, name)
	}
	if raw, err := os.ReadFile(guestProfileJSONPath); err == nil {
		var prof struct {
			Username string `json:"username"`
		}
		if json.Unmarshal(raw, &prof) == nil {
			appendCandidate(prof.Username)
		}
	}
	if raw, err := os.ReadFile(userdataHomesEnvPath); err == nil {
		envMap := parseWorkbenchEnv(raw)
		appendCandidate(envMap["WORK_USER"])
	}
	appendCandidate(os.Getenv("WORK_USER"))
	appendCandidate("devuser")
	for _, name := range candidates {
		if u, err := lookupOSUserFn(name); err == nil && u != nil && u.Username != "" && u.Username != "root" && u.Uid != "0" {
			return u
		}
	}
	if u, err := lookupOSUserIdFn("1000"); err == nil && u != nil && u.Username != "" && u.Username != "root" && u.Uid != "0" {
		return u
	}
	return cur
}

// resolveGuestWorkUserHome resolves the guest work user and its effective home
// directory. When ws-sessiond runs as root, it NEVER returns /root if a
// non-root work user can be resolved; when running already as that non-root
// user (e.g. stdio over SSH or unit tests), it honors an explicit HOME override.
func resolveGuestWorkUserHome() (*user.User, string, error) {
	u := resolveGuestWorkUser()
	if u != nil && u.Uid != "0" && u.Username != "root" {
		if cur, err := currentOSUserFn(); err == nil && cur != nil && cur.Uid == u.Uid && cur.Uid != "0" {
			if envHome := strings.TrimSpace(os.Getenv("HOME")); envHome != "" {
				return u, envHome, nil
			}
		}
		if home := strings.TrimSpace(u.HomeDir); home != "" {
			return u, home, nil
		}
	}
	if u != nil && strings.TrimSpace(u.HomeDir) != "" {
		return u, strings.TrimSpace(u.HomeDir), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return u, "", errors.New("home directory unavailable")
	}
	return u, home, nil
}

type workUserExecContext struct {
	user      *user.User
	home      string
	shell     string
	cred      *syscall.Credential
	switching bool
}

func buildWorkUserCredential(u *user.User, curUID, curGID int) (*syscall.Credential, bool, error) {
	if u == nil {
		if curUID == 0 {
			return nil, false, errors.New("cannot drop privileges from root: guest work user unavailable")
		}
		return nil, false, nil
	}
	if curUID == 0 && (u.Uid == "0" || u.Username == "root") {
		return nil, false, errors.New("cannot drop privileges from root: resolved work user is root")
	}
	uid64, err := strconv.ParseUint(u.Uid, 10, 32)
	if err != nil {
		return nil, false, fmt.Errorf("parse uid for %q: %w", u.Username, err)
	}
	gid64, err := strconv.ParseUint(u.Gid, 10, 32)
	if err != nil {
		return nil, false, fmt.Errorf("parse gid for %q: %w", u.Username, err)
	}
	uid, gid := uint32(uid64), uint32(gid64)
	switching := int(uid) != curUID || int(gid) != curGID
	if !switching {
		return nil, false, nil
	}
	if curUID != 0 {
		return nil, false, fmt.Errorf("permission denied: cannot switch to work user %q", u.Username)
	}
	groups := []uint32{gid}
	seen := map[uint32]struct{}{gid: {}}
	if gids, gerr := u.GroupIds(); gerr == nil {
		for _, gs := range gids {
			gv, perr := strconv.ParseUint(gs, 10, 32)
			if perr != nil {
				continue
			}
			g32 := uint32(gv)
			if _, ok := seen[g32]; !ok {
				seen[g32] = struct{}{}
				groups = append(groups, g32)
			}
		}
	}
	return &syscall.Credential{
		Uid:    uid,
		Gid:    gid,
		Groups: groups,
	}, true, nil
}

func resolveWorkUserExecContext() (workUserExecContext, error) {
	u, home, err := resolveGuestWorkUserHome()
	if err != nil {
		return workUserExecContext{}, err
	}
	cred, switching, err := buildWorkUserCredential(u, geteuidFn(), getegidFn())
	if err != nil {
		return workUserExecContext{}, err
	}
	username := ""
	if u != nil {
		username = u.Username
	}
	shell := lookupUserShell(username, !switching)
	return workUserExecContext{
		user:      u,
		home:      home,
		shell:     shell,
		cred:      cred,
		switching: switching,
	}, nil
}

func (e workUserExecContext) env(extra ...string) []string {
	extras := make([]string, 0, len(extra)+2)
	if !e.switching && e.home != "" {
		extras = append(extras, "HOME="+e.home)
	}
	extras = append(extras, extra...)
	return buildExecEnv(e.user, e.shell, e.switching, extras)
}

// mkdirAllOwned creates targetDir (and any missing parents beneath rootHome)
// and chowns every newly created directory to cred when dropping privileges.
func mkdirAllOwned(rootHome, targetDir string, perm os.FileMode, cred *syscall.Credential) error {
	cleanTarget := filepath.Clean(targetDir)
	if cred == nil {
		return os.MkdirAll(cleanTarget, perm)
	}
	cleanRoot := filepath.Clean(rootHome)
	rel, err := filepath.Rel(cleanRoot, cleanTarget)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		if err := os.MkdirAll(cleanTarget, perm); err != nil {
			return err
		}
		_ = os.Chown(cleanTarget, int(cred.Uid), int(cred.Gid))
		return nil
	}
	cur := cleanRoot
	parts := strings.Split(rel, string(filepath.Separator))
	for i, part := range parts {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		if _, statErr := os.Stat(cur); os.IsNotExist(statErr) {
			mode := os.FileMode(0o755)
			if i == len(parts)-1 {
				mode = perm
			}
			if mkErr := os.Mkdir(cur, mode); mkErr != nil && !os.IsExist(mkErr) {
				return mkErr
			}
			if chownErr := os.Chown(cur, int(cred.Uid), int(cred.Gid)); chownErr != nil {
				return chownErr
			}
		}
	}
	return nil
}
