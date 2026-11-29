package files

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestFileInputBrowserGestureAuthorizationAndTarget(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.creds.Token = "guest-token"
	calls := 0
	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, reqBody []byte) ([]byte, error) {
			calls++
			var body map[string]any
			if json.Unmarshal(reqBody, &body) != nil || body["id"] != "chromium-tab" || body["kind"] != "drop" || body["x"] != 0.25 || path != "/upload-start" || token != "guest-token" {
				t.Fatal("gesture changed", body, path)
			}
			return []byte(`{"id":"` + testBrowserFileID + `"}`), nil
		},
	}
	svc := New(Deps{Runtime: rt, GuestAPI: guestAPI})
	handler := newTestRouter(rt, svc, "session-secret")

	body := `{"target":"browser","id":"chromium-tab","kind":"drop","x":0.25,"y":0.75}`
	path := "/api/input/files/start"
	for _, c := range []struct {
		origin string
		auth   bool
		code   int
	}{{rt.Origin(), false, http.StatusUnauthorized}, {"https://example.com", true, http.StatusForbidden}, {rt.Origin(), true, http.StatusOK}} {
		if w := doRequest(handler, rt, http.MethodPost, path, c.origin, body, c.auth); w.Code != c.code {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if calls != 1 {
		t.Fatalf("expected 1 guest call, got %d", calls)
	}
}

func TestDesktopDownloadsRegisterOnlyCompletedFilesInSharedDownloadDirectory(t *testing.T) {
	rt := newFakeRuntime(t)
	envDir := t.TempDir()
	svc := New(Deps{Runtime: rt, Guest: &fakeGuestExecutor{envDir: envDir}})

	name := "视频.mp4"
	item := map[string]any{
		"id":    testBrowserFileID,
		"name":  name,
		"state": "saved",
		"path":  strings.TrimRight(core.GuestPath(envDir), "/") + "/Downloads/" + name,
	}
	result := map[string]any{"downloads": []any{item}}
	svc.RememberDesktopDownloads(result)
	saved, err := core.ReadSavedDownload(rt.Profile(), testBrowserFileID)
	if err != nil || saved.Path != filepath.Join(envDir, "Downloads", name) {
		t.Fatal(saved, err)
	}
	// A user-chosen host destination must survive later guest polling.
	saved.Path = filepath.Join(t.TempDir(), name)
	if err := core.RememberDownload(rt.Profile(), saved, false); err != nil {
		t.Fatal(err)
	}
	item["path"] = strings.TrimRight(core.GuestPath(envDir), "/") + "/Downloads/" + name
	svc.RememberDesktopDownloads(result)
	again, _ := core.ReadSavedDownload(rt.Profile(), testBrowserFileID)
	if again.Path != saved.Path {
		t.Fatal("poll replaced user destination", again)
	}
	item["path"] = "/old-workspace/Downloads/" + name
	svc.RememberDesktopDownloads(result)
	if item["path"] != saved.Path {
		t.Fatal("stale guest path replaced host receipt", item)
	}
	if err := os.Remove(core.SavedDownloadPath(rt.Profile(), testBrowserFileID)); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{
		"/etc/passwd",
		strings.TrimRight(core.GuestPath(envDir), "/") + "/Downloads/../secret",
		"/home/../Workspace/Downloads/" + name,
		"/home/a/../b/Workspace/Downloads/" + name,
	} {
		item["path"], item["state"] = p, "saved"
		svc.RememberDesktopDownloads(result)
		if item["state"] != "failed" || item["path"] != nil {
			t.Fatal("untrusted path accepted", item)
		}
	}
	// Redacted /home/<workuser>/Workspace/Downloads/<name> layout must be accepted.
	item["path"], item["state"] = "/home/devuser/Workspace/Downloads/"+name, "saved"
	delete(item, "error")
	svc.RememberDesktopDownloads(result)
	if item["state"] != "saved" || item["path"] != filepath.Join(envDir, "Downloads", name) {
		t.Fatalf("redacted workspace download rejected: %+v", item)
	}
	savedRedacted, err := core.ReadSavedDownload(rt.Profile(), testBrowserFileID)
	if err != nil || savedRedacted.Path != filepath.Join(envDir, "Downloads", name) {
		t.Fatalf("redacted workspace download not persisted: %+v (%v)", savedRedacted, err)
	}
	if err := os.Remove(core.SavedDownloadPath(rt.Profile(), testBrowserFileID)); err != nil {
		t.Fatal(err)
	}
	item["name"] = "../secret"
	svc.RememberDesktopDownloads(result)
	if len(result["downloads"].([]any)) != 0 {
		t.Fatal("path-like name accepted")
	}
	item["name"], item["state"] = name, "downloading"
	result["downloads"] = []any{item}
	svc.RememberDesktopDownloads(result)
	if _, err := core.ReadSavedDownload(rt.Profile(), testBrowserFileID); err == nil {
		t.Fatal("partial file registered")
	}
	if _, exists := item["path"]; exists {
		t.Fatal("partial host path leaked")
	}
}

func TestDesktopFilePollKeepsChooserAlongsideStaleDownload(t *testing.T) {
	rt := newFakeRuntime(t)
	envDir := t.TempDir()
	svc := New(Deps{Runtime: rt, Guest: &fakeGuestExecutor{envDir: envDir}})

	const chooser = "61c716bb-5e8f-4a32-b872-cfa099a695ef"
	const current = "769fca45-8026-44bc-8952-79a4501f6998"
	result := map[string]any{
		"uploads": []any{map[string]any{"id": chooser, "target": "desktop"}},
		"downloads": []any{
			map[string]any{"id": testBrowserFileID, "name": "old.mp4", "state": "saved", "path": "/previous/Downloads/old.mp4"},
			map[string]any{"id": current, "name": "new.mp4", "state": "saved", "path": core.GuestPath(filepath.Join(envDir, "Downloads", "new.mp4"))},
		},
	}
	svc.RememberDesktopDownloads(result)
	pending := result["uploads"].([]any)
	items := result["downloads"].([]any)
	if len(pending) != 1 || pending[0].(map[string]any)["id"] != chooser || len(items) != 2 {
		t.Fatal("poll lost independent file requests", result)
	}
	if _, err := core.ReadSavedDownload(rt.Profile(), testBrowserFileID); err == nil {
		t.Fatal("old guest location became a host receipt")
	}
	if _, err := core.ReadSavedDownload(rt.Profile(), current); err != nil {
		t.Fatal("old download blocked a new download", err)
	}
}

func TestFileInputTerminalRequiresOriginalLiveSession(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	id := "1234567890abcdef"
	terms := &fakeTerminalInspector{ready: map[string]bool{id: true}}
	svc := New(Deps{Runtime: rt, Terminals: terms})
	handler := newTestRouter(rt, svc, "session-secret")

	body := `{"target":"terminal","id":"` + id + `","kind":"paste"}`
	if w := doRequest(handler, rt, http.MethodPost, "/api/input/files/start", rt.Origin(), body, true); w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	terms.ready[id] = false
	if w := doRequest(handler, rt, http.MethodPost, "/api/input/files/start", rt.Origin(), body, true); w.Code != http.StatusConflict {
		t.Fatal("closed terminal accepted files", w.Code)
	}
	for _, target := range []string{"terminal", "browser", "desktop", "host"} {
		if w := doRequest(handler, rt, http.MethodPost, "/api/input/files/"+target+"/invalid?name=file.mp4", rt.Origin(), "bytes", true); w.Code < 400 {
			t.Fatal("invalid upload accepted", target)
		}
	}
}

func TestDesktopDirectorySelectionRequiresAuthorizedProject(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	svc := New(Deps{Runtime: rt, Projects: &fakeProjectResolver{}})
	handler := newTestRouter(rt, svc, "session-secret")

	workspace, _ := json.Marshal(t.TempDir())
	w := doRequest(handler, rt, http.MethodPost, "/api/input/files/directory", rt.Origin(),
		`{"target":"desktop","id":"`+testBrowserFileID+`","workspace":`+string(workspace)+`}`, true)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "请先通过打开项目") {
		t.Fatal("existing unshared directory accepted", w.Code, w.Body.String())
	}
	for _, body := range []string{
		`{"target":"desktop","id":"` + testBrowserFileID + `","workspace":"/unshared-project"}`,
		`{"target":"desktop","id":"` + testBrowserFileID + `"}`,
		`{"target":"browser","id":"` + testBrowserFileID + `","workspace":"/unshared-project"}`,
		`{"target":"terminal","id":"1234567890abcdef","workspace":"/unshared-project"}`,
	} {
		w := doRequest(handler, rt, http.MethodPost, "/api/input/files/directory", rt.Origin(), body, true)
		if w.Code < 400 || w.Code >= 500 {
			t.Fatal("unapproved directory reached guest", w.Code, w.Body.String())
		}
	}
}
