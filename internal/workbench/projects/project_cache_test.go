package projects

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestProjectShareOptionsUseShortMetadataCache(t *testing.T) {
	opts := projectShareOptions()
	// Confined sshfs fallback keeps content cache off while using a short metadata TTL.
	if !strings.Contains(opts, "cache=no") || !strings.Contains(opts, "entry_timeout=2,attr_timeout=2") {
		t.Fatalf("unexpected fallback sshfs options: %q", opts)
	}
}

func TestEnsureProjectShareReusesVerifiedVirtioFSWithoutSSHFS(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	repo, _ := filepath.EvalSymlinks(t.TempDir())
	guestDir := h.service.CLIWorkspace(repo)

	probePattern := regexp.MustCompile(`cat -- ([^ ]+) 2>/dev/null`)
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if !strings.Contains(cmd, "findmnt -n -o FSTYPE --mountpoint") || !strings.Contains(cmd, "| tail -n 1") {
			t.Fatalf("unexpected guest command before virtiofs probe: %s", cmd)
		}
		m := probePattern.FindStringSubmatch(cmd)
		if len(m) != 2 {
			t.Fatalf("missing probe path in virtiofs check command: %s", cmd)
		}
		probeHost := filepath.Join(repo, filepath.Base(m[1]))
		content, err := os.ReadFile(probeHost)
		if err != nil {
			t.Fatalf("failed reading host probe %s: %v", probeHost, err)
		}
		return []byte("virtiofs\n"), func() error {
			if !strings.Contains(cmd, string(content)) {
				t.Fatalf("challenge token %q missing from verify cmd %s", string(content), cmd)
			}
			return nil
		}()
	}

	if err := h.service.EnsureProjectShare(repo); err != nil {
		t.Fatalf("EnsureProjectShare virtiofs failed: %v", err)
	}
	share := h.service.projectShares[repo]
	if share == nil || !share.virtiofs || share.guestDir != guestDir {
		t.Fatalf("expected active virtiofs share recorded for %s, got %+v", guestDir, share)
	}
	// Second EnsureProjectShare call returns immediately without disturbing guest.
	h.guest.guestFn = func(context.Context, string) ([]byte, error) {
		t.Fatal("EnsureProjectShare should cache live virtiofs share")
		return nil, nil
	}
	if err := h.service.EnsureProjectShare(repo); err != nil {
		t.Fatalf("cached EnsureProjectShare failed: %v", err)
	}
}
