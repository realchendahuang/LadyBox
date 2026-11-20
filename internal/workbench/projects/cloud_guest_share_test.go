package projects

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// A client project has no directory on the cloud host. It must be usable by
// the normal project picker and CLI workspace resolver without ever becoming a
// persisted host-directory grant, even when the user makes it current.
func TestGuestClientMountActivationAndRevocation(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	h.prefs.prefs.Workspace = t.TempDir()
	prefsFile := filepath.Join(h.profile, "workbench.json")
	if err := core.WritePrivate(prefsFile, h.prefs.prefs); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(prefsFile)
	if err != nil {
		t.Fatal(err)
	}
	p := clientMountRoot + "/" + strings.Repeat("b", 32)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mount := &guestClientMount{ctx: ctx}
	h.service.clientMounts = map[string]*guestClientMount{p: mount}
	if _, err := h.service.ConnectProject(p, true); !errors.Is(err, errClientMountGone) {
		t.Fatalf("accepted project before mount verification: %v", err)
	}
	mount.ready = true
	body := `{"workspace":"` + p + `","add":false,"activate":true}`
	if got := h.request(http.MethodPost, "/api/projects/open", h.origin, body, true); got.Code != http.StatusOK {
		t.Fatalf("activate: %d %s", got.Code, got.Body.String())
	}
	cwd, err := h.service.ConnectProject("", false)
	if err != nil || cwd != p {
		t.Fatalf("default terminal workspace = %q, %v", cwd, err)
	}
	if !h.service.IsClientMountLive(p) || h.service.CLIWorkspace(p) != p {
		t.Fatalf("mounted client workspace resolution invalid: live=%v cli=%q", h.service.IsClientMountLive(p), h.service.CLIWorkspace(p))
	}
	after, err := os.ReadFile(prefsFile)
	if err != nil || string(after) != string(before) {
		t.Fatal("activating a client mount persisted it as the default")
	}
	if _, err := os.Stat(filepath.Join(h.profile, "projects.json")); !os.IsNotExist(err) {
		t.Fatal("created a persistent grant for the ephemeral guest path")
	}
	cancel()
	h.service.mu.Lock()
	delete(h.service.clientMounts, p)
	h.service.mu.Unlock()
	for _, name := range []string{"", p, p + "/..", p + "/subdir"} {
		if _, err := h.service.ConnectProject(name, true); !errors.Is(err, errClientMountGone) {
			t.Fatalf("admitted revoked/unregistered guest path %q: %v", name, err)
		}
	}
	paths, err := h.service.ProjectPaths()
	if err != nil || slices.Contains(paths, p) {
		t.Fatal("revoked share remained in available projects", err)
	}
}

func TestGuestClientShareRequiresWorkbenchSessionAndOrigin(t *testing.T) {
	h := newProjectsHarness(t)
	url := "/api/projects/client-share?id=" + strings.Repeat("c", 32)
	if got := h.request(http.MethodPost, url, h.origin, "", false); got.Code != http.StatusUnauthorized {
		t.Fatalf("missing session: HTTP %d", got.Code)
	}
	if got := h.request(http.MethodPost, url, "https://untrusted.example", "", true); got.Code != http.StatusForbidden {
		t.Fatalf("foreign origin: HTTP %d", got.Code)
	}
}
