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
