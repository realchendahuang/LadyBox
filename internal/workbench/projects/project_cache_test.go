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

func TestProjectShareOptionsUseAutoCacheAndDirectoryCache(t *testing.T) {
	opts := projectShareOptions()
	if strings.Contains(opts, "cache=no") {
		t.Fatalf("fallback sshfs options must not disable caching with cache=no: %q", opts)
	}
	want := "auto_cache,dir_cache=yes,dcache_timeout=10,entry_timeout=5,attr_timeout=5,negative_timeout=5"
	if !strings.Contains(opts, want) {
		t.Fatalf("fallback sshfs options missing %q: %q", want, opts)
	}
	for _, flag := range []string{"slave", "allow_other", "nodev", "nosuid"} {
		if !strings.Contains(opts, flag) {
			t.Fatalf("fallback sshfs options missing required flag %q: %q", flag, opts)
		}
	}
}

func TestEnsureProjectShareReusesVerifiedVirtioFSWithoutSSHFS(t *testing.T) {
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

func TestEnsureProjectShareRejectsRemovedSFTPFallbackOnMacOS(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	repo, _ := filepath.EvalSymlinks(t.TempDir())
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if strings.Contains(cmd, "findmnt -n -o FSTYPE,SOURCE --mountpoint") {
			return nil, nil
		}
		if strings.Contains(cmd, "unmount_tree") || strings.Contains(cmd, "sudo mkdir -p") {
			return nil, nil
		}
		return nil, errors.New("not mounted")
	}
	err := h.service.EnsureProjectShare(repo)
	if err == nil || !strings.Contains(err.Error(), "VirtioFS") {
		t.Fatalf("expected VirtioFS-only error when hotplug unavailable, got %v", err)
	}
}

func TestProjectMountModesAndVirtioFSUpgradeAvailable(t *testing.T) {
	h := newProjectsHarness(t)
	h.service.supportsVirtioFSFn = func() bool { return true }

	if modes := h.service.ProjectMountModes(); modes != nil {
		t.Fatalf("expected nil mount modes with no shares, got %v", modes)
	}
	if h.service.VirtioFSUpgradeAvailable() {
		t.Fatal("expected VirtioFSUpgradeAvailable=false with no shares")
	}

	virtioDir, _ := filepath.EvalSymlinks(t.TempDir())
	sshfsDir, _ := filepath.EvalSymlinks(t.TempDir())
	closedSSHFS, _ := filepath.EvalSymlinks(t.TempDir())
	closedDone := make(chan struct{})
	close(closedDone)

	h.service.projectShares = map[string]*projectShare{
		virtioDir:   {virtiofs: true, done: make(chan struct{})},
		closedSSHFS: {virtiofs: false, done: closedDone},
	}

	modes := h.service.ProjectMountModes()
	if len(modes) != 1 || modes[virtioDir] != "virtiofs" {
		t.Fatalf("unexpected mount modes when only virtiofs is alive: %v", modes)
	}
	if h.service.VirtioFSUpgradeAvailable() {
		t.Fatal("expected VirtioFSUpgradeAvailable=false when only virtiofs and closed shares exist")
	}

	h.service.projectShares[sshfsDir] = &projectShare{virtiofs: false, done: make(chan struct{})}
	modes = h.service.ProjectMountModes()
	if len(modes) != 2 || modes[virtioDir] != "virtiofs" || modes[sshfsDir] != "sshfs" {
		t.Fatalf("unexpected mixed mount modes: %v", modes)
	}
	if !h.service.VirtioFSUpgradeAvailable() {
		t.Fatal("expected VirtioFSUpgradeAvailable=true when host supports virtiofs and sshfs share is active")
	}

	h.service.supportsVirtioFSFn = func() bool { return false }
	if h.service.VirtioFSUpgradeAvailable() {
		t.Fatal("expected VirtioFSUpgradeAvailable=false when host does not support virtiofs")
	}
}
