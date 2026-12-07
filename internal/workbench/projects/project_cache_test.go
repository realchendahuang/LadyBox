package projects

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestEnsureProjectShareReusesVerifiedVirtioFS(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	repo, _ := filepath.EvalSymlinks(t.TempDir())
	guestDir := h.service.CLIWorkspace(repo)

	probePattern := regexp.MustCompile(`cat -- ([^ ]+) 2>/dev/null`)
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if !strings.Contains(cmd, "findmnt -n -o FSTYPE,SOURCE --mountpoint") || !strings.Contains(cmd, "| tail -n 1") {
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
		return []byte("virtiofs mount0\n"), func() error {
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

func TestEnsureProjectShareRejectsWhenVirtioFSUnavailable(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	repo, _ := filepath.EvalSymlinks(t.TempDir())
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if strings.Contains(cmd, "findmnt -n -o FSTYPE,SOURCE --mountpoint") {
			return nil, nil
		}
		if strings.Contains(cmd, "unmount_tree") {
			return nil, nil
		}
		return nil, errors.New("not mounted")
	}
	err := h.service.EnsureProjectShare(repo)
	if err == nil || !strings.Contains(err.Error(), "VirtioFS") {
		t.Fatalf("expected VirtioFS-only error when hotplug unavailable, got %v", err)
	}
}

func TestProjectMountModesReportsActiveVirtioFSShares(t *testing.T) {
	h := newProjectsHarness(t)

	if modes := h.service.ProjectMountModes(); modes != nil {
		t.Fatalf("expected nil mount modes with no shares, got %v", modes)
	}

	virtioDir, _ := filepath.EvalSymlinks(t.TempDir())
	closedDir, _ := filepath.EvalSymlinks(t.TempDir())
	closedDone := make(chan struct{})
	close(closedDone)

	h.service.projectShares = map[string]*projectShare{
		virtioDir: {virtiofs: true, done: make(chan struct{})},
		closedDir: {virtiofs: true, done: closedDone},
	}

	modes := h.service.ProjectMountModes()
	if len(modes) != 1 || modes[virtioDir] != "virtiofs" {
		t.Fatalf("unexpected mount modes when only one virtiofs share is alive: %v", modes)
	}
}
