package cli

import (
	"bytes"
	"strings"
	"testing"
)

// A program that embeds the shared commands names itself and says how it
// updates: Cage must not send its users to agent-vm's installer.
func TestEmbeddingProgramIdentity(t *testing.T) {
	savedCommand, savedHint := Command, UpdateHint
	t.Cleanup(func() { Command, UpdateHint = savedCommand, savedHint })
	Command, UpdateHint = "ladybox", "update LadyBox with its installer"

	var stdout, stderr bytes.Buffer
	io := IO{Stdout: &stdout, Stderr: &stderr}
	if code := versionCmd([]string{"--min", "99.0.0"}, io); code != 1 {
		t.Fatalf("an unmet minimum returned %d", code)
	}
	got := stderr.String()
	for _, want := range []string{"Error: ladybox ", "Update it:  update LadyBox with its installer"} {
		if !strings.Contains(got, want) {
			t.Errorf("the version error lacks %q: %q", want, got)
		}
	}
	if strings.Contains(got, "agent-vm") {
		t.Errorf("the version error names agent-vm: %q", got)
	}

	stderr.Reset()
	if code := licensesCmd([]string{"x"}, io); code != 2 || !strings.Contains(stderr.String(), "Usage: ladybox licenses") {
		t.Errorf("licenses usage: %d %q", code, stderr.String())
	}

	stderr.Reset()
	if code := (&app{io: io}).main(t.Context(), []string{"run"}); code != exitUsage || !strings.Contains(stderr.String(), "Usage: ladybox run") {
		t.Errorf("run usage: %d %q", code, stderr.String())
	}
	if strings.Contains(stderr.String(), "agent-vm") {
		t.Errorf("run usage leaked agent-vm: %q", stderr.String())
	}
}
