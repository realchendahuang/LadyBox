package gitguard

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/gitx"
)

// IdentityLeak describes a host personal identity or embedded credential inside
// a repository's local Git metadata or commit history that could leak into guest sessions.
type IdentityLeak struct {
	Key    string `json:"key"`
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
}

func isBenignGitEmail(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return lower == "" ||
		strings.HasSuffix(lower, ".noreply.github.com") ||
		strings.HasSuffix(lower, "@users.noreply.github.com") ||
		strings.HasSuffix(lower, "@localhost") ||
		strings.HasSuffix(lower, ".local") ||
		strings.HasSuffix(lower, ".invalid")
}

func hasEmbeddedURLCredentials(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.User == nil {
		return false
	}
	if _, hasPass := u.User.Password(); hasPass {
		return true
	}
	user := u.User.Username()
	return user != "" && !strings.EqualFold(user, "git")
}

func resolveLocalGitConfigs(realProject string) []string {
	dotGit := filepath.Join(realProject, ".git")
	st, err := os.Lstat(dotGit)
	if err != nil {
		return nil
	}
	if st.IsDir() {
		cfg := filepath.Join(dotGit, "config")
		if _, err := os.Stat(cfg); err == nil {
			return []string{cfg}
		}
		return nil
	}
	if !st.Mode().IsRegular() || st.Size() > 4096 {
		return nil
	}
	raw, err := os.ReadFile(dotGit)
	if err != nil {
		return nil
	}
	line := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(strings.ToLower(line), "gitdir:") {
		return nil
	}
	gitDir := strings.TrimSpace(line[len("gitdir:"):])
	if gitDir == "" {
		return nil
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(realProject, gitDir)
	}
	gitDir = filepath.Clean(gitDir)
	var configs []string
	for _, candidate := range []string{filepath.Join(gitDir, "config"), filepath.Join(gitDir, "config.worktree")} {
		if _, err := os.Stat(candidate); err == nil {
			configs = append(configs, candidate)
		}
	}
	if commonBytes, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil && len(commonBytes) <= 4096 {
		commonDir := strings.TrimSpace(string(commonBytes))
		if commonDir != "" {
			if !filepath.IsAbs(commonDir) {
				commonDir = filepath.Join(gitDir, commonDir)
			}
			commonCfg := filepath.Join(filepath.Clean(commonDir), "config")
			if _, err := os.Stat(commonCfg); err == nil {
				configs = append(configs, commonCfg)
			}
		}
	}
	return configs
}

// ScanIdentityLeaks inspects only the repository's local Git configuration
// (supporting both standard .git directories and worktree/submodule .git files,
// without reading host global config) plus recent commit author/committer emails.
func ScanIdentityLeaks(ctx context.Context, project string) []IdentityLeak {
	if !gitx.Have() || project == "" {
		return nil
	}
	realProject, ok := Spelling(project)
	if !ok {
		return nil
	}
	cfgFiles := resolveLocalGitConfigs(realProject)
	var leaks []IdentityLeak
	seen := map[string]bool{}
	add := func(key, kind, detail string) {
		sig := key + "\x00" + kind
		if !seen[sig] {
			seen[sig] = true
			leaks = append(leaks, IdentityLeak{Key: key, Kind: kind, Detail: detail})
		}
	}
	for _, localCfg := range cfgFiles {
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		cmd := gitx.Untrusted(cctx, "config", "--file", localCfg, "--list", "-z")
		cmd.WaitDelay = 2 * time.Second
		out, err := cmd.Output()
		cancel()
		if err != nil {
			continue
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
			case lk == "user.email" && !isBenignGitEmail(val):
				add(key, "author_email", "仓库本地 Git 配置显式包含提交邮箱，客机内可读取")
			case lk == "user.name" && val != "":
				add(key, "author_name", "仓库本地 Git 配置显式包含提交者姓名，可能暴露宿主机身份")
			case lk == "user.signingkey" && val != "":
				add(key, "signing_key", "仓库本地 Git 配置包含签名密钥标识")
			case strings.HasPrefix(lk, "remote.") && (strings.HasSuffix(lk, ".url") || strings.HasSuffix(lk, ".pushurl")) && val != "":
				if hasEmbeddedURLCredentials(val) {
					add(key, "remote_credentials", "远端仓库 URL 内嵌了用户名或访问凭据")
				}
			case strings.HasPrefix(lk, "url.") && (strings.HasSuffix(lk, ".insteadof") || strings.HasSuffix(lk, ".pushinsteadof")):
				rawBase := key[4:]
				if idx := strings.LastIndexByte(rawBase, '.'); idx > 0 && hasEmbeddedURLCredentials(rawBase[:idx]) {
					add(key, "url_rewrite_credentials", "Git URL 重写规则内嵌了访问凭据或令牌")
				}
			case lk == "include.path" || (strings.HasPrefix(lk, "includeif.") && strings.HasSuffix(lk, ".path")):
				if val != "" {
					add(key, "include_path", "仓库本地 Git 配置包含 include.path 外部引用，可能暴露宿主机路径或引入个人身份配置")
				}
			case strings.HasPrefix(lk, "http.") && strings.HasSuffix(lk, ".extraheader") && val != "":
				lv := strings.ToLower(val)
				if strings.Contains(lv, "authorization") || strings.Contains(lv, "bearer ") || strings.Contains(lv, "basic ") || strings.Contains(lv, "token") {
					add(key, "http_extraheader", "仓库本地 Git 配置包含 HTTP 认证头凭据")
				}
			}
		}
	}

	// Scan common root .env files for sensitive credentials without leaking their values.
	for _, envName := range []string{".env", ".env.local", ".env.production", ".env.development"} {
		envPath := filepath.Join(realProject, envName)
		st, err := os.Lstat(envPath)
		if err != nil || !st.Mode().IsRegular() || st.Size() == 0 || st.Size() > 64*1024 {
			continue
		}
		raw, err := os.ReadFile(envPath)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			k, v, ok := strings.Cut(trimmed, "=")
			if !ok {
				continue
			}
			ku := strings.ToUpper(strings.TrimSpace(strings.TrimPrefix(k, "export ")))
			vu := strings.Trim(strings.TrimSpace(v), `"'`)
			if vu == "" || strings.HasPrefix(vu, "${") || strings.EqualFold(vu, "changeme") || strings.EqualFold(vu, "example") || strings.HasPrefix(strings.ToLower(vu), "your_") {
				continue
			}
			if strings.HasPrefix(vu, "sk-ant-oat01-") || strings.HasPrefix(vu, "sk-ant-ort01-") ||
				strings.Contains(vu, "sk-ant-oat01-") || strings.Contains(vu, "sk-ant-ort01-") ||
				ku == "CLAUDE_CODE_OAUTH_TOKEN" {
				add(envName+":"+ku, "env_secret", envName+" 包含 Claude OAuth 令牌字段 "+ku+"，挂载进客机后可能泄露登录凭据")
			} else if strings.HasPrefix(vu, "sk-ant-") || strings.HasPrefix(vu, "ghp_") || strings.HasPrefix(vu, "github_pat_") ||
				ku == "ANTHROPIC_API_KEY" || ku == "ANTHROPIC_AUTH_TOKEN" || ku == "OPENAI_API_KEY" ||
				ku == "GITHUB_TOKEN" || ku == "GH_TOKEN" || ku == "AWS_SECRET_ACCESS_KEY" {
				add(envName+":"+ku, "env_secret", envName+" 包含敏感密钥字段 "+ku+"，挂载进客机后可被 Claude 读取")
			}
		}
	}

	// Scan project root .npmrc for hardcoded registry auth tokens without leaking values.
	npmrcPath := filepath.Join(realProject, ".npmrc")
	if st, err := os.Lstat(npmrcPath); err == nil && st.Mode().IsRegular() && st.Size() > 0 && st.Size() <= 64*1024 {
		if raw, err := os.ReadFile(npmrcPath); err == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				trimmed := strings.TrimSpace(line)
				if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, ";") {
					continue
				}
				k, v, ok := strings.Cut(trimmed, "=")
				if !ok {
					continue
				}
				keyClean := strings.TrimSpace(k)
				lk := strings.ToLower(keyClean)
				if lk != "_authtoken" && !strings.HasSuffix(lk, ":_authtoken") && lk != "_auth" && !strings.HasSuffix(lk, ":_auth") {
					continue
				}
				vu := strings.Trim(strings.TrimSpace(v), `"'`)
				if vu == "" || strings.HasPrefix(vu, "${") || strings.EqualFold(vu, "changeme") || strings.EqualFold(vu, "example") || strings.HasPrefix(strings.ToLower(vu), "your_") {
					continue
				}
				add(".npmrc:"+keyClean, "env_secret", ".npmrc 包含注册表认证令牌字段 "+keyClean+"，挂载进客机后可能泄露宿主机凭据")
			}
		}
	}

	if _, err := os.Lstat(filepath.Join(realProject, ".git")); err == nil {
		logCtx, logCancel := context.WithTimeout(ctx, 3*time.Second)
		defer logCancel()
		logCmd := gitx.Untrusted(logCtx, "-C", realProject, "log", "-n", "5", "--format=%ae%n%ce")
		logCmd.WaitDelay = 2 * time.Second
		if logOut, logErr := logCmd.Output(); logErr == nil {
			for _, line := range strings.Split(string(logOut), "\n") {
				email := strings.TrimSpace(line)
				if email != "" && !isBenignGitEmail(email) {
					add("git.log.email", "history_email", "近期 Git 提交历史包含非匿名个人邮箱，Claude 读取 git log 时可能关联历史身份")
					break
				}
			}
		}
	}
	return leaks
}
