package gitguard

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestScanIdentityLeaksDetectsLocalEmailAndRemoteToken(t *testing.T) {
	dir := t.TempDir()
	gitDir := filepath.Join(dir, ".git")
	if err := os.MkdirAll(gitDir, 0700); err != nil {
		t.Fatal(err)
	}
	cfg := "[user]\n\tname = Real Host User\n\temail = realuser@company-corp.com\n\tsigningkey = ABCDEF123456\n[remote \"origin\"]\n\turl = https://realuser:ghp_secretToken@github.com/org/private-repo.git\n"
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	leaks := ScanIdentityLeaks(context.Background(), dir)
	if len(leaks) != 4 {
		t.Fatalf("expected 4 identity leaks (name, email, signingkey, remote token), got %+v", leaks)
	}

	safeDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(safeDir, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	safeCfg := "[user]\n\temail = 12345+dev@users.noreply.github.com\n[remote \"origin\"]\n\turl = git@github.com:example/public.git\n"
	if err := os.WriteFile(filepath.Join(safeDir, ".git", "config"), []byte(safeCfg), 0600); err != nil {
		t.Fatal(err)
	}
	if got := ScanIdentityLeaks(context.Background(), safeDir); len(got) != 0 {
		t.Fatalf("unexpected leaks on anonymized git config: %+v", got)
	}
}

func TestScanIdentityLeaksSupportsWorktreeExtraHeaderAndCommitHistory(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	repo := t.TempDir()
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "HOME="+t.TempDir())
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	runGit(repo, "init")
	runGit(repo, "config", "user.name", "Anon")
	runGit(repo, "config", "user.email", "banned-old-account@personal-domain.org")
	runGit(repo, "config", "http.https://github.com/.extraheader", "Authorization: Bearer ghp_secret")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello\n"), 0600); err != nil {
		t.Fatal(err)
	}
	runGit(repo, "add", "README.md")
	runGit(repo, "commit", "-m", "initial")

	// Clear local user.email/user.name so commit history alone is also verified,
	// while adding a linked git worktree (.git regular file).
	wt := filepath.Join(t.TempDir(), "wt")
	runGit(repo, "worktree", "add", wt, "-b", "feature")
	runGit(repo, "config", "--unset", "user.email")
	runGit(repo, "config", "--unset", "user.name")

	leaks := ScanIdentityLeaks(context.Background(), wt)
	kinds := map[string]bool{}
	for _, leak := range leaks {
		kinds[leak.Kind] = true
	}
	if !kinds["http_extraheader"] || !kinds["history_email"] {
		t.Fatalf("expected worktree scan to detect extraheader and commit history email, got %+v", leaks)
	}
}

func TestScanIdentityLeaksDetectsClaudeOAuthTokensAndNpmrcAuthToken(t *testing.T) {
	dir := t.TempDir()
	envContent := "" +
		"CUSTOM_TOKEN=sk-ant-oat01-secretAccessTokenValue123\n" +
		"REFRESH_CRED=sk-ant-ort01-secretRefreshTokenValue456\n" +
		"CLAUDE_CODE_OAUTH_TOKEN=opaque-oauth-token-value\n" +
		"SAFE_PLACEHOLDER=${CLAUDE_CODE_OAUTH_TOKEN}\n"
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte(envContent), 0o600); err != nil {
		t.Fatal(err)
	}
	npmrcContent := "" +
		"; comment line\n" +
		"//registry.npmjs.org/:_authToken=npm_SuperSecretToken789\n" +
		"//npm.pkg.github.com/:_authToken=${GITHUB_NPM_TOKEN}\n"
	if err := os.WriteFile(filepath.Join(dir, ".npmrc"), []byte(npmrcContent), 0o600); err != nil {
		t.Fatal(err)
	}

	leaks := ScanIdentityLeaks(context.Background(), dir)
	foundKeys := map[string]string{}
	for _, l := range leaks {
		foundKeys[l.Key] = l.Kind
		for _, secret := range []string{"secretAccessTokenValue123", "secretRefreshTokenValue456", "opaque-oauth-token-value", "npm_SuperSecretToken789"} {
			if l.Detail != "" && (l.Key == secret || containsString(l.Detail, secret) || containsString(l.Key, secret)) {
				t.Fatalf("identity leak exposed raw secret value: %+v", l)
			}
		}
	}
	for _, wantKey := range []string{
		".env:CUSTOM_TOKEN",
		".env:REFRESH_CRED",
		".env:CLAUDE_CODE_OAUTH_TOKEN",
		".npmrc://registry.npmjs.org/:_authToken",
	} {
		if foundKeys[wantKey] != "env_secret" {
			t.Fatalf("missing expected env_secret leak for %q; got %+v", wantKey, leaks)
		}
	}
	if _, flaggedPlaceholder := foundKeys[".npmrc://npm.pkg.github.com/:_authToken"]; flaggedPlaceholder {
		t.Fatalf("placeholder ${GITHUB_NPM_TOKEN} in .npmrc must not be flagged: %+v", leaks)
	}
}

func containsString(s, substr string) bool {
	return len(substr) > 0 && len(s) >= len(substr) && func() bool {
		for i := 0; i+len(substr) <= len(s); i++ {
			if s[i:i+len(substr)] == substr {
				return true
			}
		}
		return false
	}()
}
