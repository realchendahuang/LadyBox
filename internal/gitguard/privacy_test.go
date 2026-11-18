package gitguard

import (
	"context"
	"os"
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
	if len(leaks) != 3 {
		t.Fatalf("expected 3 identity leaks, got %+v", leaks)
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
