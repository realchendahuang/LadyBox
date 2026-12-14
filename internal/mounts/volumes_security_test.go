package mounts

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFilterNonCredentialEntriesRefusesHostCredentialsAndClaudeConfig(t *testing.T) {
	home := t.TempDir()
	sshDir := filepath.Join(home, ".ssh")
	awsDir := filepath.Join(home, ".aws")
	claudeDir := filepath.Join(home, ".claude")
	safeDir := filepath.Join(home, "datasets")
	projDir := filepath.Join(home, "proj")
	for _, d := range []string{sshDir, awsDir, claudeDir, safeDir, projDir} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	volFile := filepath.Join(home, "volumes")
	content := strings.Join([]string{
		"~/.ssh:/mnt/ssh:ro",
		"~/.aws:/mnt/aws:ro",
		"~/.claude:/mnt/claude:ro",
		"~/datasets:/mnt/datasets:ro",
	}, "\n") + "\n"
	if err := os.WriteFile(volFile, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	refs := Refs(home, "", filepath.Join(home, ".agent-vm", "state"))
	var warn bytes.Buffer
	rawEntries := Entries(volFile, projDir, home, refs, &warn)
	filtered := FilterNonCredentialEntries(rawEntries, refs, &warn)
	if len(filtered) != 1 || filtered[0].Dst != "/mnt/datasets" {
		t.Fatalf("expected only /mnt/datasets to survive credential filter, got %+v (warnings=%s)", filtered, warn.String())
	}
}

func TestFilterNonCredentialEntriesRefusesSingleFileCredentialsAndSymlinks(t *testing.T) {
	home := t.TempDir()
	projDir := filepath.Join(home, "proj")
	safeDir := filepath.Join(home, "datasets")
	dotfilesDir := filepath.Join(home, "dotfiles")
	if err := os.MkdirAll(projDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(safeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dotfilesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gem"), 0o700); err != nil {
		t.Fatal(err)
	}

	credFiles := []string{
		".netrc",
		".git-credentials",
		".npmrc",
		".pypirc",
		".pgpass",
		".my.cnf",
		".gem/credentials",
		".yarnrc.yml",
		".bash_history",
		".zsh_history",
	}
	for _, rel := range credFiles {
		p := filepath.Join(home, rel)
		if err := os.WriteFile(p, []byte("secret-token\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Symlink inside a seemingly safe folder pointing to ~/.netrc.
	netrcLink := filepath.Join(safeDir, "netrc-link")
	if err := os.Symlink(filepath.Join(home, ".netrc"), netrcLink); err != nil {
		t.Fatal(err)
	}
	// Chained symlink pointing to ~/.git-credentials.
	chain1 := filepath.Join(safeDir, "cred-link-1")
	chain2 := filepath.Join(safeDir, "cred-link-2")
	if err := os.Symlink(filepath.Join(home, ".git-credentials"), chain1); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(chain1, chain2); err != nil {
		t.Fatal(err)
	}
	// Credential file ~/.vault-token that is itself a symlink to ~/dotfiles/vault-token.
	vaultTarget := filepath.Join(dotfilesDir, "vault-token")
	if err := os.WriteFile(vaultTarget, []byte("hvs.secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(vaultTarget, filepath.Join(home, ".vault-token")); err != nil {
		t.Fatal(err)
	}
	// Safe regular file in datasets and project-local .npmrc should NOT be blocked.
	safeFile := filepath.Join(safeDir, "readme.txt")
	if err := os.WriteFile(safeFile, []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	projNpmrc := filepath.Join(projDir, ".npmrc")
	if err := os.WriteFile(projNpmrc, []byte("registry=https://registry.npmjs.org/\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var lines []string
	for i, rel := range credFiles {
		lines = append(lines, "~/"+rel+":/mnt/cred-"+strings.ReplaceAll(rel, "/", "-")+"-"+string(rune('a'+i))+":ro")
	}
	lines = append(lines,
		netrcLink+":/mnt/netrc-link:ro",
		chain2+":/mnt/cred-chain:ro",
		vaultTarget+":/mnt/vault-target:ro",
		"~/.gem:/mnt/gem-dir:ro",
		safeFile+":/mnt/safe-file:ro",
	)
	volFile := filepath.Join(home, "volumes")
	if err := os.WriteFile(volFile, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	refs := Refs(home, "", filepath.Join(home, ".agent-vm", "state"))
	var warn bytes.Buffer
	rawEntries := Entries(volFile, projDir, home, refs, &warn)
	filtered := FilterNonCredentialEntries(rawEntries, refs, &warn)
	if len(filtered) != 1 || filtered[0].Dst != "/mnt/safe-file" {
		t.Fatalf("expected only /mnt/safe-file to survive single-file credential filter, got %+v (warnings=%s)", filtered, warn.String())
	}
	if _, bad := CredentialLocation(projDir, refs); bad {
		t.Fatal("project directory containing project-local .npmrc should not be rejected")
	}
	if _, bad := CredentialLocation(projNpmrc, refs); bad {
		t.Fatal("project-local .npmrc should not be rejected")
	}
}
