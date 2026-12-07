package projects

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func groupFixture(t *testing.T) (*projectsHarness, string, string) {
	t.Helper()
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	a, _ := filepath.EvalSymlinks(t.TempDir())
	b, _ := filepath.EvalSymlinks(t.TempDir())
	h.service.projectShares = map[string]*projectShare{a: {done: make(chan struct{})}, b: {done: make(chan struct{})}}
	return h, a, b
}

func saveGroupRequest(t *testing.T, h *projectsHarness, group core.ProjectGroup, code int) {
	t.Helper()
	data, _ := json.Marshal(group)
	w := h.request(http.MethodPost, "/api/projects/save", h.origin, string(data), true)
	if w.Code != code {
		t.Fatalf("save status=%d want=%d body=%s", w.Code, code, w.Body.String())
	}
}

func TestProjectGroupSaveReloadLegacyAndLaunchDirectories(t *testing.T) {
	h, a, b := groupFixture(t)
	h.prefs.prefs.Workspace = a // legacy selection absent from projects.json
	other := t.TempDir()
	if err := h.service.rememberSharedProject(other); err != nil {
		t.Fatal(err)
	}
	saveGroupRequest(t, h, core.ProjectGroup{Name: "课程系统", Folders: []string{a, b, b}}, http.StatusOK)

	reloadedRT := newFakeRuntime(h.profile, h.origin)
	reloaded := New(Deps{
		Runtime: reloadedRT,
		Prefs:   &fakePrefs{profile: h.profile, prefs: h.prefs.GetPreferences()},
		Profile: h.profile,
	})
	groups, err := reloaded.ProjectGroups()
	if err != nil || len(groups) != 2 {
		t.Fatalf("groups=%+v error=%v", groups, err)
	}
	group := groups[0]
	if group.Workspace != a || group.Name != "课程系统" || !slices.Equal(group.Folders, []string{a, b}) {
		t.Fatalf("group=%+v", group)
	}
	paths, err := reloaded.ProjectPaths()
	if err != nil || len(paths) != 3 || !slices.Contains(paths, other) {
		t.Fatal(paths, err)
	}
	expected := h.service.CLIWorkspace(b)
	actual, err := h.service.ProjectAdditionalDirectories(a)
	if err != nil || !slices.Equal(actual, []string{expected}) {
		t.Fatalf("directories=%q err=%v", actual, err)
	}
}

func TestProjectGroupRejectsProtectedMemberBeforeOpeningAnyShare(t *testing.T) {
	h, a, _ := groupFixture(t)
	h.service.projectShares = nil
	saveGroupRequest(t, h, core.ProjectGroup{Name: "rejected", Folders: []string{a, h.profile}}, http.StatusBadRequest)
	if h.service.ProjectShareCount() != 0 {
		t.Fatal("opened a share before validating every directory")
	}
	if paths, _ := h.service.ProjectPaths(); len(paths) != 0 {
		t.Fatal("partial grant persisted", paths)
	}
}

func TestProjectGroupUnbindChecksDefaultSessionAndPreservesHistory(t *testing.T) {
	h, a, b := groupFixture(t)
	h.prefs.prefs.ClaudeTerminalCommand = "claude --continue"
	saveGroupRequest(t, h, core.ProjectGroup{Name: "app", Folders: []string{a, b}}, http.StatusOK)
	h.terminal.sessions = []map[string]any{{"id": "live", "workspace": a, "closed": false}}
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: a, Name: "app", Folders: []string{a}}, http.StatusConflict)
	if paths, _ := h.service.ProjectPaths(); !slices.Contains(paths, b) {
		t.Fatal("revoked a directory used by a live default-folder session")
	}
	h.terminal.sessions = nil
	h.browser.action = func(context.Context, string, any) ([]byte, error) {
		return []byte(`{"tabs":[]}`), nil
	}
	done := make(chan struct{})
	h.service.projectShares[b] = &projectShare{done: done}
	file := filepath.Join(b, "keep.txt")
	if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	h.prefs.prefs.Workspace = b
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: a, Name: "renamed", Folders: []string{a}}, http.StatusOK)
	if paths, _ := h.service.ProjectPaths(); slices.Contains(paths, b) || !slices.Contains(paths, a) {
		t.Fatal("unbound grant survived", paths)
	}
	detached := false
	select {
	case <-done:
		detached = true
	default:
	}
	if h.service.workspace() != a || !detached || h.service.projectShares[b] != nil {
		t.Fatal("selection or transport not updated")
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "keep" {
		t.Fatal("host files changed")
	}
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: a, Name: "bad", Folders: []string{b}}, http.StatusBadRequest)
}

func TestProjectGroupRemovalRevokesAllMembers(t *testing.T) {
	h, a, b := groupFixture(t)
	saveGroupRequest(t, h, core.ProjectGroup{Name: "app", Folders: []string{a, b}}, http.StatusOK)
	h.rt.SetReady(false)
	h.prefs.prefs.Workspace = b
	for _, folder := range []string{a, b} {
		done := make(chan struct{})
		close(done)
		h.service.projectShares[folder] = &projectShare{done: done}
	}
	removeProjectRequest(t, h, a, http.StatusOK)
	if paths, _ := h.service.ProjectPaths(); len(paths) != 0 {
		t.Fatal("member grant retained", paths)
	}
	if groups, _ := h.service.ProjectGroups(); len(groups) != 0 || h.service.ProjectShareCount() != 0 {
		t.Fatal("group or transport retained", groups)
	}
}

func TestProjectGroupsCannotTakeAnotherNamedProjectsFolders(t *testing.T) {
	h, a, b := groupFixture(t)
	saveGroupRequest(t, h, core.ProjectGroup{Name: "first", Folders: []string{a}}, http.StatusOK)
	saveGroupRequest(t, h, core.ProjectGroup{Name: "second", Folders: []string{b, a}}, http.StatusBadRequest)
	groups, _ := h.service.ProjectGroups()
	if len(groups) != 1 || groups[0].Name != "first" {
		t.Fatal("failed save modified groups", groups)
	}
}

func TestProjectGroupEditPersistsVirtioFSPendingRevoke(t *testing.T) {
	h, a, b := groupFixture(t)
	saveGroupRequest(t, h, core.ProjectGroup{Name: "app", Folders: []string{a, b}}, http.StatusOK)

	h.browser.action = func(context.Context, string, any) ([]byte, error) {
		return []byte(`{"tabs":[]}`), nil
	}
	h.guest.guestFn = func(context.Context, string) ([]byte, error) {
		return nil, nil
	}
	done := make(chan struct{})
	close(done)
	h.service.projectShares[b] = &projectShare{
		done:     done,
		virtiofs: true,
		guestDir: "/home/devuser/Workspace/Projects/b",
	}

	// Remove virtiofs folder b from group.
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: a, Name: "app", Folders: []string{a}}, http.StatusOK)

	raw, err := os.ReadFile(filepath.Join(h.profile, "projects.json"))
	if err != nil {
		t.Fatal(err)
	}
	var saved sharedProjects
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(saved.PendingRevoke, b) {
		t.Fatalf("expected %q in pending_revoke after removing virtiofs folder from group, got %+v", b, saved.PendingRevoke)
	}

	// Re-adding b clears it from pending_revoke.
	h.service.projectShares[b] = &projectShare{done: make(chan struct{})}
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: a, Name: "app", Folders: []string{a, b}}, http.StatusOK)
	raw, err = os.ReadFile(filepath.Join(h.profile, "projects.json"))
	if err != nil {
		t.Fatal(err)
	}
	saved = sharedProjects{}
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if slices.Contains(saved.PendingRevoke, b) {
		t.Fatalf("expected %q removed from pending_revoke after re-adding folder, got %+v", b, saved.PendingRevoke)
	}
}

func TestProjectGroupsNormalizedCaseInsensitivePathEquality(t *testing.T) {
	h, a, b := groupFixture(t)
	prevNoCase := paths.NoCase
	paths.NoCase = func() bool { return true }
	t.Cleanup(func() { paths.NoCase = prevNoCase })

	// Persist paths in canonical casing, then query & match with differing case / trailing slash.
	saved := sharedProjects{
		Paths: []string{a, b},
		Groups: []core.ProjectGroup{{
			Workspace: a + string(filepath.Separator),
			Name:      "MixedCaseGroup",
			Folders:   []string{a, b + string(filepath.Separator)},
		}},
	}
	if err := core.WritePrivate(filepath.Join(h.profile, "projects.json"), saved); err != nil {
		t.Fatal(err)
	}

	groups, err := h.service.ProjectGroups()
	if err != nil || len(groups) != 1 {
		t.Fatalf("ProjectGroups with trailing slash/case mismatch = %+v err=%v", groups, err)
	}
	if !equalProjectPath(groups[0].Workspace, a) || len(groups[0].Folders) != 2 {
		t.Fatalf("unexpected normalized group: %+v", groups[0])
	}

	folders, err := h.service.ProjectFolders(a + string(filepath.Separator))
	if err != nil || len(folders) != 2 {
		t.Fatalf("ProjectFolders failed normalized lookup: %v err=%v", folders, err)
	}

	extra, err := h.service.ProjectAdditionalDirectories(a + string(filepath.Separator))
	if err != nil || len(extra) != 1 || extra[0] != h.service.CLIWorkspace(b) {
		t.Fatalf("ProjectAdditionalDirectories failed normalized exclusion: %v err=%v", extra, err)
	}
}

func TestProjectGroupsQuarantinesCorruptAndZeroByteProjectsJSON(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{"zero_bytes", ""},
		{"truncated", `{"paths":["/tmp/a"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newProjectsHarness(t)
			path := filepath.Join(h.profile, "projects.json")
			if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			groups, err := h.service.ProjectGroups()
			if err != nil {
				t.Fatalf("ProjectGroups on %s projects.json failed: %v", tc.name, err)
			}
			if len(groups) != 0 {
				t.Fatalf("expected empty groups on recovery, got %+v", groups)
			}
			matches, _ := filepath.Glob(path + ".corrupt.*")
			if len(matches) != 1 {
				t.Fatalf("expected 1 quarantined projects.json backup, got %v", matches)
			}
			// Subsequent ProjectPaths also succeeds cleanly once quarantined.
			if paths, err := h.service.ProjectPaths(); err != nil || len(paths) != 0 {
				t.Fatalf("ProjectPaths after quarantine = (%v, %v)", paths, err)
			}
		})
	}
}
