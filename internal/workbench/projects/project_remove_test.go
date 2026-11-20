package projects

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func removeProjectRequest(t *testing.T, h *projectsHarness, path string, want int) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"workspace": path})
	response := h.trustedRequest(http.MethodPost, "/api/projects/remove", body)
	if response.Code != want {
		t.Fatalf("remove status=%d want=%d body=%s", response.Code, want, response.Body.String())
	}
}

func TestProjectRemovalPersistsRevocationAcrossGuests(t *testing.T) {
	for _, system := range []string{"linux", "macos", "windows"} {
		t.Run(system, func(t *testing.T) {
			h := newProjectsHarness(t)
			if system == "macos" {
				h.rt.mu.Lock()
				h.rt.macosGuest = &guestos.MacOSProfile{Instance: "mac", User: "guestdev"}
				h.rt.mu.Unlock()
			}
			if system == "windows" {
				h.rt.mu.Lock()
				h.rt.windowsGuest = &guestos.WindowsProfile{}
				h.rt.mu.Unlock()
			}
			root, _ := filepath.EvalSymlinks(t.TempDir())
			other, _ := filepath.EvalSymlinks(t.TempDir())
			file := filepath.Join(root, "keep.txt")
			if err := os.WriteFile(file, []byte("keep project data"), 0600); err != nil {
				t.Fatal(err)
			}
			h.prefs.prefs = core.Preferences{Workspace: root, Keyboard: "native", AutoLanguage: true}
			before := h.prefs.prefs
			for _, p := range []string{root, other} {
				if err := h.service.rememberSharedProject(p); err != nil {
					t.Fatal(err)
				}
			}
			detached := 0
			done := make(chan struct{})
			close(done)
			share := &projectShare{done: done, detach: func() { detached++ }}
			h.service.projectShares = map[string]*projectShare{root: share, other: {}}
			h.service.projectErrors = []core.ProjectShareError{{Path: root, Message: "old failure"}, {Path: other, Message: "keep failure"}}
			h.terminal.sessions = []map[string]any{{"id": "other", "workspace": other, "closed": false}}

			removeProjectRequest(t, h, root, http.StatusOK)
			if detached != 1 || h.service.projectShares[root] != nil || h.service.projectShares[other] == nil {
				t.Fatal("wrong share was detached")
			}
			errs := h.service.ProjectErrors()
			if len(errs) != 1 || errs[0].Path != other {
				t.Fatal("unrelated project error was changed", errs)
			}
			before.Workspace = other
			if h.prefs.GetPreferences() != before {
				t.Fatal("preferences changed beyond current project")
			}
			saved, err := os.ReadFile(filepath.Join(h.profile, "workbench.json"))
			var prefs core.Preferences
			if err != nil || json.Unmarshal(saved, &prefs) != nil || prefs != before {
				t.Fatal("current project was not persisted", err)
			}
			reloaded := New(Deps{
				Runtime: newFakeRuntime(h.profile, h.origin),
				Prefs:   &fakePrefs{profile: h.profile, prefs: prefs},
				Profile: h.profile,
			})
			paths, err := reloaded.ProjectPaths()
			if err != nil || slices.Contains(paths, root) || !slices.Contains(paths, other) {
				t.Fatal("revoked project returned after restart", paths, err)
			}
			if _, err := h.service.ProjectWorkspace(root); err == nil {
				t.Fatal("removed grant still authorizes new work")
			}
			content, _ := os.ReadFile(file)
			if string(content) != "keep project data" {
				t.Fatal("project files changed")
			}
			removeProjectRequest(t, h, root, http.StatusOK)
			if detached != 1 {
				t.Fatal("retry detached twice")
			}
		})
	}
}

func TestProjectRemovalRejectsActiveUsersAndUntrustedRequests(t *testing.T) {
	for _, kind := range []string{"terminal", "mobile", "editor", "browser-failure", "operation", "job", "closing", "origin", "unauthenticated"} {
		t.Run(kind, func(t *testing.T) {
			h := newProjectsHarness(t)
			root, _ := filepath.EvalSymlinks(t.TempDir())
			if err := h.service.rememberSharedProject(root); err != nil {
				t.Fatal(err)
			}
			h.service.projectShares = map[string]*projectShare{root: {}}
			want := http.StatusConflict
			switch kind {
			case "terminal":
				h.terminal.sessions = []map[string]any{{"id": "live", "workspace": root, "closed": false}}
			case "mobile":
				h.mobile.idleErr = errors.New("active mobile session")
			case "editor", "browser-failure":
				h.rt.SetReady(true)
				h.browser.action = func(context.Context, string, any) ([]byte, error) {
					if kind == "browser-failure" {
						return nil, errors.New("browser unavailable")
					}
					body, _ := json.Marshal(map[string]any{"tabs": []map[string]string{{"kind": "editor", "workspace": root}}})
					return body, nil
				}
			case "operation":
				h.rt.OpLocker().Lock()
				defer h.rt.OpUnlock()
			case "job":
				h.jobs.mu.Lock()
				h.jobs.job = core.Job{Running: true}
				h.jobs.mu.Unlock()
			case "closing":
				h.rt.SetClosing(true)
				want = http.StatusServiceUnavailable
			case "origin", "unauthenticated":
				origin, auth := h.origin, true
				if kind == "origin" {
					origin, want = "https://example.com", http.StatusForbidden
				} else {
					auth, want = false, http.StatusUnauthorized
				}
				body, _ := json.Marshal(map[string]string{"workspace": root})
				response := h.request(http.MethodPost, "/api/projects/remove", origin, string(body), auth)
				if response.Code != want {
					t.Fatal(response.Code, response.Body.String())
				}
			}
			if kind != "origin" && kind != "unauthenticated" {
				removeProjectRequest(t, h, root, want)
			}
			paths, err := h.service.ProjectPaths()
			if err != nil || !slices.Contains(paths, root) || h.service.projectShares[root] == nil {
				t.Fatal("rejected removal changed authorization")
			}
		})
	}
}

func TestProjectRemovalHandlesMissingDirectoriesAndLegacySelection(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(map[bool]string{false: "saved", true: "legacy-current"}[legacy], func(t *testing.T) {
			h := newProjectsHarness(t)
			path := filepath.Join(t.TempDir(), "directory-already-moved")
			if legacy {
				h.prefs.prefs.Workspace = path
			} else if err := h.service.rememberSharedProject(path); err != nil {
				t.Fatal(err)
			}
			removeProjectRequest(t, h, path, http.StatusOK)
			paths, err := h.service.ProjectPaths()
			if err != nil || slices.Contains(paths, path) {
				t.Fatal("missing directory could not be removed", err)
			}
		})
	}
	h := newProjectsHarness(t)
	removeProjectRequest(t, h, h.guest.EnvironmentDir(), http.StatusOK)
	removeProjectRequest(t, h, "", http.StatusBadRequest)
}

func TestProjectRemovalPreservesGrantWhenPreferencesWriteFails(t *testing.T) {
	h := newProjectsHarness(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	h.prefs.prefs.Workspace = root
	h.service.projectShares = map[string]*projectShare{root: {}}
	if err := os.Mkdir(filepath.Join(h.profile, "workbench.json"), 0700); err != nil {
		t.Fatal(err)
	}
	removeProjectRequest(t, h, root, http.StatusBadRequest)
	paths, err := h.service.ProjectPaths()
	if err != nil || !slices.Contains(paths, root) || h.prefs.GetPreferences().Workspace != root || h.service.projectShares[root] == nil {
		t.Fatal("write failure revoked the current project")
	}
	if err := os.Remove(filepath.Join(h.profile, "workbench.json")); err != nil {
		t.Fatal(err)
	}
	removeProjectRequest(t, h, root, http.StatusOK)
}

func TestProjectRemovalRejectsDisconnectedOrUnknownVM(t *testing.T) {
	for _, malformed := range []bool{false, true} {
		h := newProjectsHarness(t)
		project := t.TempDir()
		if err := h.service.rememberSharedProject(project); err != nil {
			t.Fatal(err)
		}
		record := filepath.Join(h.profile, "state", "lima", "guest", "cage-running.json")
		value := any(map[string]int{"pid": os.Getpid()})
		if malformed {
			value = map[string]string{"pid": "invalid"}
		}
		if err := core.WritePrivate(record, value); err != nil {
			t.Fatal(err)
		}
		removeProjectRequest(t, h, project, http.StatusConflict)
		paths, err := h.service.ProjectPaths()
		if err != nil || !slices.Contains(paths, project) {
			t.Fatal("disconnected VM lost authorization")
		}
	}
}
