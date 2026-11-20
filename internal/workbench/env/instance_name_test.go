package env

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/vmname"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestInstanceNameUsesEnvironmentDirAcrossConcurrentReads(t *testing.T) {
	h := newTestHarness(t)
	p1 := t.TempDir()
	p2 := t.TempDir()

	base := h.svc.EnvironmentDir()
	expected := "lima-" + cage.InstanceName(h.svc.profile, base)
	if got := h.svc.SSHTarget(); got != expected {
		t.Fatalf("initial SSHTarget = %q, want %q", got, expected)
	}

	var g errgroup.Group
	for i := range 16 {
		proj := p1
		if i%2 == 1 {
			proj = p2
		}
		g.Go(func() error {
			h.svc.SetClientWorkspace(proj)
			if got := h.svc.SSHTarget(); got != expected {
				return os.ErrInvalid
			}
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		t.Fatalf("concurrent SSHTarget/workspace check failed: %v", err)
	}
}

func TestInstanceNamePreservesStoppedShortenedSocketVM(t *testing.T) {
	profile := filepath.Join(t.TempDir(), strings.Repeat("deep-", 10))
	workspace := core.EnvironmentWorkspace(profile)
	bn := cage.InstanceName(profile, workspace)
	if bn == "" {
		t.Fatal("empty instance name")
	}
	old := vmname.Limit(len(bn) + 4).Name(workspace)
	dir := filepath.Join(profile, "state", "lima", old)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lima.yaml"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	got := cage.InstanceName(profile, workspace)
	if got != old {
		t.Fatalf("existing disk %s not reused; InstanceName returned %s", old, got)
	}
}
