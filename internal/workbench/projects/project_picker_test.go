package projects

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestProjectPickerConsumerAddsOnceAndReusesAuthorizedDirectory(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	a, _ := filepath.EvalSymlinks(t.TempDir())
	b, _ := filepath.EvalSymlinks(t.TempDir())
	h.prefs.prefs.Workspace = a
	if err := h.service.rememberSharedProject(a); err != nil {
		t.Fatal(err)
	}
	share := &projectShare{done: make(chan struct{})}
	h.service.projectShares = map[string]*projectShare{a: {done: make(chan struct{})}, b: share}
	configPath := filepath.Join(h.profile, "config.json")
	_ = core.WritePrivate(configPath, cage.DefaultConfig())
	config, _ := os.ReadFile(configPath)

	call := func(path string, add bool) string {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"workspace": path, "add": add})
		w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true)
		if w.Code != http.StatusOK {
			t.Fatal(w.Code, w.Body.String())
		}
		var result OpenProjectResponse
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result.Workspace
	}
	body, _ := json.Marshal(map[string]any{"workspace": b})
	if w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true); w.Code != http.StatusBadRequest {
		t.Fatal("consumer granted an unregistered directory", w.Code, w.Body.String())
	}
	if call(b, true) != b || call(b, false) != b || call(b, true) != b {
		t.Fatal("project path changed")
	}
	alias := filepath.Join(t.TempDir(), "project-link")
	if err := os.Symlink(b, alias); err == nil {
		if call(alias, false) != b {
			t.Fatal("authorized alias did not use canonical project")
		}
	}
	paths, err := h.service.ProjectPaths()
	if err != nil || !slices.Equal(paths, []string{a, b}) {
		t.Fatal("list diverged or repeated grants", paths, err)
	}
	reloaded := New(Deps{
		Runtime: newFakeRuntime(h.profile, h.origin),
		Prefs:   &fakePrefs{profile: h.profile, prefs: h.prefs.GetPreferences()},
		Profile: h.profile,
	})
	if saved, err := reloaded.ProjectPaths(); err != nil || !slices.Equal(paths, saved) {
		t.Fatal("project list did not persist", saved, err)
	}
	if h.service.workspace() != a || h.service.projectShares[b] != share || !h.rt.IsReady() {
		t.Fatal("consumer selection changed existing context")
	}
	after, _ := os.ReadFile(configPath)
	if !bytes.Equal(config, after) {
		t.Fatal("project selection rewrote network configuration")
	}
}

func TestProjectPickerWorkbenchActivationPreservesOtherPreferences(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	h.service.projectShares = map[string]*projectShare{root: {done: make(chan struct{})}}
	h.prefs.prefs = core.Preferences{Workspace: h.guest.EnvironmentDir(), Keyboard: "mac", AutoTimezone: true}
	original := h.prefs.prefs
	body, _ := json.Marshal(map[string]any{"workspace": root, "add": true, "activate": true})
	w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	var saved core.Preferences
	data, err := os.ReadFile(filepath.Join(h.profile, "workbench.json"))
	if err != nil || json.Unmarshal(data, &saved) != nil {
		t.Fatal("activation was not persisted", err)
	}
	original.Workspace = root
	if h.prefs.GetPreferences() != original || saved != original {
		t.Fatal("activation changed unrelated preferences", saved, h.prefs.GetPreferences())
	}
}

func TestProjectPickerRejectsLifecycleRacesAndUntrustedRequests(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	body, _ := json.Marshal(map[string]any{"workspace": root, "add": true})
	for _, c := range []struct {
		origin string
		auth   bool
		code   int
	}{{h.origin, false, http.StatusUnauthorized}, {"https://example.com", true, http.StatusForbidden}} {
		if w := h.request(http.MethodPost, "/api/projects/open", c.origin, string(body), c.auth); w.Code != c.code {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	h.rt.OpLocker().Lock()
	w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true)
	h.rt.OpUnlock()
	if w.Code != http.StatusConflict {
		t.Fatal("project access raced lifecycle operation", w.Code, w.Body.String())
	}
	if _, err := os.Stat(filepath.Join(h.profile, "projects.json")); !os.IsNotExist(err) {
		t.Fatal("busy request granted project access")
	}
	h.rt.SetReady(false)
	if w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true); w.Code != http.StatusConflict {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestProjectDirectoryPickerHandlesEmptyProjectsAndBlocksPrivateSymlinks(t *testing.T) {
	h := newProjectsHarness(t)
	empty := t.TempDir()
	w := h.request(http.MethodGet, "/api/projects/directories?path="+url.QueryEscape(empty), "", "", true)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	var result struct {
		Directories []any `json:"directories"`
		Selectable  bool  `json:"selectable"`
	}
	if json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Directories) != 0 || !result.Selectable {
		t.Fatal("empty project unavailable", w.Body.String())
	}
	link := filepath.Join(t.TempDir(), "private-link")
	paths := []string{h.profile}
	if err := os.Symlink(h.profile, link); err == nil {
		paths = append(paths, link)
	}
	for _, p := range paths {
		resp := h.request(http.MethodGet, "/api/projects/directories?path="+url.QueryEscape(p), "", "", true)
		if resp.Code != http.StatusForbidden {
			t.Fatalf("private directory was listed: %d", resp.Code)
		}
	}
}
