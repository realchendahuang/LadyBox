package projects

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// GitOverrideRecord persists the guest-only virtual Git identity in <profile>/git-identity-override.json
// so the Armor Scoring engine knows host repo identity leaks are mitigated for new commits.
type GitOverrideRecord struct {
	Name      string    `json:"name"`
	Email     string    `json:"email"`
	AccountID string    `json:"account_id,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

// GitScanRequest requests pre-authorization Git identity and secret scanning for a host directory.
type GitScanRequest struct {
	Path string `json:"path"`
}

// GitScanResponse returns detected host identity/secret leaks and guest mount protection metadata.
type GitScanResponse struct {
	Path             string                  `json:"path"`
	HasGitDir        bool                    `json:"has_git_dir"`
	ProtectedOnMount bool                    `json:"protected_on_mount"`
	Leaks            []gitguard.IdentityLeak `json:"leaks"`
}

// GitOverrideRequest sets a guest-only virtual Git author identity without modifying host repos.
type GitOverrideRequest struct {
	AccountID string `json:"account_id,omitempty"`
	Name      string `json:"name"`
	Email     string `json:"email"`
}

// GitOverrideResponse confirms the guest-only virtual Git identity override.
type GitOverrideResponse struct {
	Applied bool   `json:"applied"`
	Name    string `json:"name"`
	Email   string `json:"email"`
	Target  string `json:"target"`
}

// GitOverrideStatusResponse returns the currently saved guest virtual Git identity, if any.
type GitOverrideStatusResponse struct {
	Configured bool      `json:"configured"`
	Name       string    `json:"name,omitempty"`
	Email      string    `json:"email,omitempty"`
	AccountID  string    `json:"account_id,omitempty"`
	UpdatedAt  time.Time `json:"updated_at,omitempty"`
}

// GitOverrideClearResponse confirms the guest-only virtual Git identity override was cleared.
type GitOverrideClearResponse struct {
	Cleared bool `json:"cleared"`
}

func (s *Service) handleGetGitOverride(c *gin.Context) {
	prof := s.profile()
	if prof == "" {
		c.JSON(http.StatusOK, GitOverrideStatusResponse{})
		return
	}
	raw, err := os.ReadFile(filepath.Join(prof, "git-identity-override.json"))
	if err != nil {
		c.JSON(http.StatusOK, GitOverrideStatusResponse{})
		return
	}
	var rec GitOverrideRecord
	if json.Unmarshal(raw, &rec) != nil || strings.TrimSpace(rec.Name) == "" || strings.TrimSpace(rec.Email) == "" {
		c.JSON(http.StatusOK, GitOverrideStatusResponse{})
		return
	}
	c.JSON(http.StatusOK, GitOverrideStatusResponse{
		Configured: true,
		Name:       strings.TrimSpace(rec.Name),
		Email:      strings.TrimSpace(rec.Email),
		AccountID:  strings.TrimSpace(rec.AccountID),
		UpdatedAt:  rec.UpdatedAt,
	})
}

func (s *Service) handleGitScan(c *gin.Context) {
	var in GitScanRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	validated, err := core.ValidateWorkspace(strings.TrimSpace(in.Path), s.profile())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	_, gitErr := os.Lstat(filepath.Join(validated, ".git"))
	hasGit := gitErr == nil
	leaks := gitguard.ScanIdentityLeaks(c.Request.Context(), validated)
	if leaks == nil {
		leaks = []gitguard.IdentityLeak{}
	}
	c.JSON(http.StatusOK, GitScanResponse{
		Path:             validated,
		HasGitDir:        hasGit,
		ProtectedOnMount: hasGit,
		Leaks:            leaks,
	})
}

func validGitField(v string, maxLen int) bool {
	if v == "" || utf8.RuneCountInString(v) > maxLen {
		return false
	}
	return strings.IndexFunc(v, unicode.IsControl) < 0
}

func (s *Service) handleGitOverride(c *gin.Context) {
	var in GitOverrideRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	name := strings.TrimSpace(in.Name)
	email := strings.TrimSpace(in.Email)
	if !validGitField(name, 80) || !validGitField(email, 128) || !strings.Contains(email, "@") {
		core.AbortError(c, http.StatusBadRequest, "请填写有效的隔离环境 Git 姓名与邮箱（如 developer@users.noreply.github.com）")
		return
	}
	acctID := strings.TrimSpace(in.AccountID)
	if acctID == "" {
		acctID = "default"
	}
	if !core.ValidClaudeGuestID(acctID) {
		core.AbortError(c, http.StatusBadRequest, "账号标识无效")
		return
	}
	if s.deps.Guest == nil || !s.ready() {
		core.AbortError(c, http.StatusServiceUnavailable, "请先启动工作环境后再写入隔离环境 Git 身份")
		return
	}
	var (
		target string
		script string
	)
	if acctID == "default" {
		target = "~/.gitconfig + ~/.agent-vm.env"
		envPatch := fmt.Sprintf(
			`envfile="$HOME/.agent-vm.env"
touch "$envfile"
chmod 600 "$envfile"
tmp="$(mktemp "$HOME/.agent-vm.env.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
grep -Ev '^export GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)=' "$envfile" >"$tmp" 2>/dev/null || true
printf 'export GIT_AUTHOR_NAME=%%s\nexport GIT_AUTHOR_EMAIL=%%s\nexport GIT_COMMITTER_NAME=%%s\nexport GIT_COMMITTER_EMAIL=%%s\n' %s %s %s %s >>"$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$envfile"
`,
			shellescape.Quote(shellescape.Quote(name)),
			shellescape.Quote(shellescape.Quote(email)),
			shellescape.Quote(shellescape.Quote(name)),
			shellescape.Quote(shellescape.Quote(email)),
		)
		script = fmt.Sprintf(
			"set -euo pipefail\ngit config --global user.name %s\ngit config --global user.email %s\n%s",
			shellescape.Quote(name),
			shellescape.Quote(email),
			envPatch,
		)
	} else {
		rel := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", acctID, "gitconfig"))
		target = "~/" + rel
		script = fmt.Sprintf(
			"set -euo pipefail\ncfg=\"$HOME/%s\"\ninstall -d -m 700 \"$(dirname \"$cfg\")\"\ngit config --file \"$cfg\" user.name %s\ngit config --file \"$cfg\" user.email %s\n",
			rel,
			shellescape.Quote(name),
			shellescape.Quote(email),
		)
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestControl(ctx, script, "projects"); err != nil {
		if s.logger != nil {
			s.logger.Warn("write guest git identity failed", "err", err)
		}
		core.AbortError(c, http.StatusBadGateway, "写入隔离环境 Git 身份失败，请确认隔离环境运行正常后重试")
		return
	}
	if prof := s.profile(); prof != "" {
		if err := core.WritePrivate(filepath.Join(prof, "git-identity-override.json"), GitOverrideRecord{
			Name:      name,
			Email:     email,
			AccountID: acctID,
			UpdatedAt: time.Now(),
		}); err != nil {
			if s.logger != nil {
				s.logger.Warn("git override record save failed", "err", err)
			}
			core.AbortError(c, http.StatusInternalServerError, "写入隔离环境 Git 身份记录失败")
			return
		}
	}
	c.JSON(http.StatusOK, GitOverrideResponse{
		Applied: true,
		Name:    name,
		Email:   email,
		Target:  target,
	})
}

func (s *Service) handleClearGitOverride(c *gin.Context) {
	if s.deps.Guest == nil || !s.ready() {
		core.AbortError(c, http.StatusServiceUnavailable, "请先启动工作环境后再清除隔离环境虚拟 Git 身份")
		return
	}
	acctID := "default"
	prof := s.profile()
	recordPath := ""
	if prof != "" {
		recordPath = filepath.Join(prof, "git-identity-override.json")
		if raw, err := os.ReadFile(recordPath); err == nil {
			var rec GitOverrideRecord
			if json.Unmarshal(raw, &rec) == nil {
				if trimmed := strings.TrimSpace(rec.AccountID); trimmed != "" && core.ValidClaudeGuestID(trimmed) {
					acctID = trimmed
				}
			}
		}
	}
	var script string
	if acctID == "default" {
		script = `set -euo pipefail
git config --global --unset-all user.name 2>/dev/null || true
git config --global --unset-all user.email 2>/dev/null || true
envfile="$HOME/.agent-vm.env"
if [ -f "$envfile" ]; then
  tmp="$(mktemp "$HOME/.agent-vm.env.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  grep -Ev '^export GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)=' "$envfile" >"$tmp" 2>/dev/null || true
  chmod 600 "$tmp"
  mv -f "$tmp" "$envfile"
fi
`
	} else {
		rel := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", acctID, "gitconfig"))
		script = fmt.Sprintf(
			"set -euo pipefail\ncfg=\"$HOME/%s\"\nif [ -f \"$cfg\" ]; then\n  git config --file \"$cfg\" --unset-all user.name 2>/dev/null || true\n  git config --file \"$cfg\" --unset-all user.email 2>/dev/null || true\nfi\n",
			rel,
		)
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestControl(ctx, script, "projects"); err != nil {
		if s.logger != nil {
			s.logger.Warn("clear guest git identity failed", "err", err)
		}
		core.AbortError(c, http.StatusBadGateway, "清除隔离环境虚拟 Git 身份失败，请确认隔离环境运行正常后重试")
		return
	}
	if recordPath != "" {
		if err := os.Remove(recordPath); err != nil && !os.IsNotExist(err) {
			if s.logger != nil {
				s.logger.Warn("remove git override record failed", "err", err)
			}
			core.AbortError(c, http.StatusInternalServerError, "删除隔离环境虚拟 Git 身份记录失败")
			return
		}
	}
	c.JSON(http.StatusOK, GitOverrideClearResponse{Cleared: true})
}
