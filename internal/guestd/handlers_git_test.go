package guestd

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func runGuestTestGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.com",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.com",
		"GIT_TERMINAL_PROMPT=0",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func TestHardenedGuestGitArgsBlockDangerousConfigHooks(t *testing.T) {
	args := hardenedGuestGitArgs("status", "--porcelain=v1")
	for _, want := range []string{
		"--no-pager",
		"safe.bareRepository=explicit",
		"core.hooksPath=/dev/null",
		"core.fsmonitor=false",
		"core.pager=cat",
		"diff.external=false",
		"protocol.ext.allow=never",
	} {
		if !slices.Contains(args, want) {
			t.Fatalf("hardenedGuestGitArgs missing %q: %v", want, args)
		}
	}
}

func TestIDEGitDiffAndRevertRPC(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}

	rootDir := t.TempDir()
	repoDir := filepath.Join(rootDir, "git-proj")
	nonGitDir := filepath.Join(rootDir, "no-git")
	outsideDir := t.TempDir()
	sentinelPath := filepath.Join(rootDir, "pwned-by-git-config")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(nonGitDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("keep-me"), 0o644); err != nil {
		t.Fatal(err)
	}

	runGuestTestGit(t, repoDir, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repoDir, "app.go"), []byte("package main\n\nfunc main() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "staged.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "large.txt"), []byte("init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGuestTestGit(t, repoDir, "add", ".")
	runGuestTestGit(t, repoDir, "commit", "-m", "initial")

	// Plant malicious config directives (fsmonitor, diff.external, hooksPath) to verify
	// guestd neutralizes them even inside the guest.
	maliciousConfig := "\n[core]\n\tfsmonitor = /bin/sh -c 'touch " + sentinelPath + "'\n\thooksPath = " + repoDir + "\n[diff]\n\texternal = /bin/sh -c 'touch " + sentinelPath + "'\n"
	cfgPath := filepath.Join(repoDir, ".git", "config")
	origCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, append(origCfg, []byte(maliciousConfig)...), 0o644); err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(repoDir, "app.go"), []byte("package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"hi\") }\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "staged.txt"), []byte("line1\nline2\n"), 0o644)
	runGuestTestGit(t, repoDir, "-c", "core.fsmonitor=false", "add", "staged.txt")
	_ = os.WriteFile(filepath.Join(repoDir, "notes.txt"), []byte("hello\nworld\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "blob.bin"), []byte{0x00, 0x01, 0x02, 0xff}, 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "large.txt"), []byte(strings.Repeat("0123456789abcdef\n", 5000)), 0o644)
	_ = os.MkdirAll(filepath.Join(repoDir, "sub"), 0o755)
	_ = os.Symlink(outsideDir, filepath.Join(repoDir, "sub", "escape"))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cConn, sConn := net.Pipe()
	go func() {
		_ = ServeStream(ctx, sConn, sConn)
		_ = sConn.Close()
	}()
	client := NewClient(cConn, cConn, cConn)
	defer client.Close()

	// 1. Ping advertises ide.git capability.
	var ping PingResult
	if err := client.Call(ctx, "ping", nil, &ping); err != nil {
		t.Fatalf("ping failed: %v", err)
	}
	if !ping.HasCapability(CapIDEGit) {
		t.Fatalf("expected ping capability %q, got %v", CapIDEGit, ping.Capabilities)
	}

	// 2. Non-git directory returns is_git_repo=false.
	var ngRes IDEGitDiffResult
	if err := client.Call(ctx, "ide.git_diff", IDEGitDiffRequest{Workspace: nonGitDir}, &ngRes); err != nil {
		t.Fatalf("non-git ide.git_diff failed: %v", err)
	}
	if ngRes.IsGitRepo || ngRes.DirtyCount != 0 || len(ngRes.Files) != 0 {
		t.Fatalf("unexpected non-git response: %+v", ngRes)
	}

	// 3. StatusOnly mode returns branch and status entries without diffs.
	var statusOnlyRes IDEGitDiffResult
	if err := client.Call(ctx, "ide.git_diff", IDEGitDiffRequest{Workspace: repoDir, StatusOnly: true}, &statusOnlyRes); err != nil {
		t.Fatalf("status_only ide.git_diff failed: %v", err)
	}
	if !statusOnlyRes.IsGitRepo || statusOnlyRes.Branch != "main" || statusOnlyRes.DirtyCount < 5 {
		t.Fatalf("unexpected status_only result: %+v", statusOnlyRes)
	}
	for _, f := range statusOnlyRes.Files {
		if f.Diff != "" {
			t.Fatalf("status_only must not populate diff text, got %q for %s", f.Diff, f.Path)
		}
	}

	// 4. Full diff returns expected files, binary detection, truncation, and never triggers malicious git config.
	var diffRes IDEGitDiffResult
	if err := client.Call(ctx, "ide.git_diff", IDEGitDiffRequest{Workspace: repoDir}, &diffRes); err != nil {
		t.Fatalf("ide.git_diff failed: %v", err)
	}
	if !diffRes.IsGitRepo || diffRes.Branch != "main" || diffRes.DirtyCount < 5 {
		t.Fatalf("unexpected diff summary: %+v", diffRes)
	}
	byPath := map[string]IDEGitDiffFile{}
	for _, f := range diffRes.Files {
		byPath[f.Path] = f
	}
	if f, ok := byPath["app.go"]; !ok || f.Status != "modified" || f.Staged || !strings.Contains(f.Diff, `fmt.Println`) {
		t.Fatalf("unexpected app.go diff: %+v", f)
	}
	if f, ok := byPath["staged.txt"]; !ok || !f.Staged || f.Insertions != 1 {
		t.Fatalf("unexpected staged.txt diff: %+v", f)
	}
	if f, ok := byPath["notes.txt"]; !ok || f.Status != "untracked" || f.Insertions != 2 || !strings.Contains(f.Diff, "+hello") {
		t.Fatalf("unexpected notes.txt diff: %+v", f)
	}
	if f, ok := byPath["blob.bin"]; !ok || !f.Binary || f.Diff != "" {
		t.Fatalf("expected binary flag on blob.bin: %+v", f)
	}
	if f, ok := byPath["large.txt"]; !ok || !strings.Contains(f.Diff, "diff truncated") || len(f.Diff) > ideGitMaxDiffFileBytes+128 {
		t.Fatalf("expected large.txt diff capped at 64KB, len=%d", len(f.Diff))
	}

	// 5. Reject traversal, .git, symlink escape, and system workspaces.
	for _, bad := range []string{"../secret.txt", "/etc/passwd", ".git/config", ".GIT/HEAD", "sub\\notes.txt", "sub/escape/secret.txt", "."} {
		var r IDEGitRevertResult
		err := client.Call(ctx, "ide.git_revert", IDEGitRevertRequest{Workspace: repoDir, Path: bad}, &r)
		if err == nil || (!strings.HasPrefix(err.Error(), "invalid_diff_path:") && !strings.HasPrefix(err.Error(), "forbidden_diff_path:")) {
			t.Fatalf("expected path validation error for %q, got %v", bad, err)
		}
	}
	if err := client.Call(ctx, "ide.git_diff", IDEGitDiffRequest{Workspace: "/etc"}, &ngRes); err == nil || !strings.HasPrefix(err.Error(), "workspace_invalid:") {
		t.Fatalf("expected workspace_invalid for /etc, got %v", err)
	}

	// 6. Revert modified, staged, and untracked files cleanly.
	var rev IDEGitRevertResult
	if err := client.Call(ctx, "ide.git_revert", IDEGitRevertRequest{Workspace: repoDir, Path: "app.go"}, &rev); err != nil || !rev.OK {
		t.Fatalf("revert app.go failed: %v %+v", err, rev)
	}
	if b, _ := os.ReadFile(filepath.Join(repoDir, "app.go")); string(b) != "package main\n\nfunc main() {}\n" {
		t.Fatalf("app.go not reverted: %q", string(b))
	}
	if err := client.Call(ctx, "ide.git_revert", IDEGitRevertRequest{Workspace: repoDir, Path: "staged.txt"}, &rev); err != nil || !rev.OK {
		t.Fatalf("revert staged.txt failed: %v %+v", err, rev)
	}
	if b, _ := os.ReadFile(filepath.Join(repoDir, "staged.txt")); string(b) != "line1\n" {
		t.Fatalf("staged.txt not reverted: %q", string(b))
	}
	if err := client.Call(ctx, "ide.git_revert", IDEGitRevertRequest{Workspace: repoDir, Path: "notes.txt"}, &rev); err != nil || !rev.OK {
		t.Fatalf("revert notes.txt failed: %v %+v", err, rev)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "notes.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected notes.txt removed, err=%v", err)
	}

	// 7. Malicious .git/config directives MUST NOT have executed.
	if _, err := os.Stat(sentinelPath); err == nil {
		t.Fatalf("SECURITY FAILURE: malicious .git/config hook executed and created %s", sentinelPath)
	}
}
