package gitguard

import (
	"context"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/gitx"
)

// IdentityLeak describes a host personal identity or embedded credential inside
// a repository's local .git/config that could leak into guest agent sessions.
type IdentityLeak struct {
	Key    string `json:"key"`
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
}

// ScanIdentityLeaks inspects only the repository's local .git/config (never
// host global config, which is not shared into the guest) for personal author
// email/name overrides or embedded HTTP credentials in remote URLs.
func ScanIdentityLeaks(ctx context.Context, project string) []IdentityLeak {
	if !gitx.Have() || project == "" {
		return nil
	}
	realProject, ok := Spelling(project)
	if !ok {
		return nil
	}
	localCfg := filepath.Join(realProject, ".git", "config")
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := gitx.Untrusted(cctx, "config", "--file", localCfg, "--list", "-z")
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.Output()
	if err != nil {
		var ee *exec.ExitError
		_ = ee
		return nil
	}
	var leaks []IdentityLeak
	seen := map[string]bool{}
	add := func(key, kind, detail string) {
		sig := key + "\x00" + kind
		if !seen[sig] {
			seen[sig] = true
			leaks = append(leaks, IdentityLeak{Key: key, Kind: kind, Detail: detail})
		}
	}
	for _, entry := range strings.Split(string(out), "\x00") {
		if entry == "" {
			continue
		}
		key, val, ok := strings.Cut(entry, "\n")
		if !ok {
			continue
		}
		lk := strings.ToLower(strings.TrimSpace(key))
		val = strings.TrimSpace(val)
		switch {
		case lk == "user.email" && val != "" && !strings.HasSuffix(strings.ToLower(val), ".noreply.github.com") && !strings.HasSuffix(strings.ToLower(val), "@localhost"):
			add(key, "author_email", "仓库本地 .git/config 显式配置了提交邮箱，客机内可读取")
		case lk == "user.signingkey" && val != "":
			add(key, "signing_key", "仓库本地 .git/config 包含签名密钥标识")
		case strings.HasPrefix(lk, "remote.") && strings.HasSuffix(lk, ".url") && val != "":
			if u, err := url.Parse(val); err == nil && u.User != nil {
				if _, hasPass := u.User.Password(); hasPass || u.User.Username() != "" && !strings.EqualFold(u.User.Username(), "git") {
					add(key, "remote_credentials", "远端仓库 URL 内嵌了用户名或访问凭据")
				}
			}
		}
	}
	return leaks
}
