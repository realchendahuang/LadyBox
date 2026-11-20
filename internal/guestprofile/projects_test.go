package guestprofile

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestLinuxProjectPathRedactsHostUserAndSanitizesBrandSlug(t *testing.T) {
	got := LinuxProjectPath("/home/workuser", "/Users/alice/code/my-app")
	if strings.Contains(got, "alice") || !strings.HasPrefix(got, "/home/workuser/Projects/my-app-") {
		t.Fatalf("unexpected redacted project path: %q", got)
	}
	sanitized := LinuxProjectPath("/home/workuser", "/Users/alice/LadyBox-Workspace")
	if strings.Contains(strings.ToLower(sanitized), "ladybox") || !strings.HasPrefix(sanitized, "/home/workuser/Projects/project-") {
		t.Fatalf("brand keyword was not redacted: %q", sanitized)
	}
	tmp := t.TempDir()
	if tempGot := LinuxProjectPath("/home/workuser", tmp); tempGot != filepath.ToSlash(tmp) {
		t.Fatalf("temp path should map verbatim, got %q want %q", tempGot, filepath.ToSlash(tmp))
	}
}
