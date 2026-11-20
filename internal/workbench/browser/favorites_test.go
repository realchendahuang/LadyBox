package browser

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestFavoritesPersistenceAndFolders(t *testing.T) {
	env := newTestEnv(t)
	post := func(body string) core.Favorites {
		t.Helper()
		w := env.request("POST", "/api/favorites", env.origin, body, true)
		if w.Code != 200 {
			t.Fatalf("%d: %s", w.Code, w.Body.String())
		}
		var f core.Favorites
		if err := json.Unmarshal(w.Body.Bytes(), &f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	f := post(`{"action":"save_folder","title":"开发"}`)
	folder := f.Folders[0].ID
	f = post(fmt.Sprintf(`{"action":"save","title":"文档","url":"https://example.com/docs","folder_id":%q}`, folder))
	id := f.Items[0].ID
	f = post(`{"action":"save","title":"文档新版","url":"https://example.com/docs"}`)
	if len(f.Items) != 1 || f.Items[0].ID != id || f.Items[0].Title != "文档新版" {
		t.Fatal("repeated save duplicated a favorite")
	}
	f = post(fmt.Sprintf(`{"action":"save","id":%q,"title":"已移动","url":"https://example.com/new","folder_id":%q}`, id, folder))
	if f.Items[0].FolderID != folder {
		t.Fatal("move failed")
	}
	post(fmt.Sprintf(`{"action":"save_folder","id":%q,"title":"工作"}`, folder))
	// A new service instance reads the saved file without an active VM.
	reopened := New(Deps{Runtime: env.rt})
	f, err := reopened.ReadFavorites()
	if err != nil || f.Folders[0].Title != "工作" || f.Items[0].URL != "https://example.com/new" {
		t.Fatalf("persistence: %+v %v", f, err)
	}
	if host.CheckPrivateFile(filepath.Join(env.rt.Profile(), "favorites.json")) != nil {
		t.Fatal("favorites file must be private")
	}
	f = post(fmt.Sprintf(`{"action":"delete_folder","id":%q}`, folder))
	if len(f.Folders) != 0 || len(f.Items) != 1 || f.Items[0].FolderID != "" {
		t.Fatal("deleting folder must retain its favorites in unfiled")
	}
	f = post(fmt.Sprintf(`{"action":"delete","id":%q}`, id))
	if len(f.Items) != 0 {
		t.Fatal("delete failed")
	}
}

func TestFavoritesBoundaryAndFailedWrites(t *testing.T) {
	env := newTestEnv(t)
	if w := env.request("GET", "/api/favorites", "", "", false); w.Code != 401 {
		t.Fatal("unauthenticated favorites readable")
	}
	if w := env.request("POST", "/api/favorites", "https://example.com", `{}`, true); w.Code != 403 {
		t.Fatal("cross-origin mutation accepted")
	}
	for _, body := range []string{
		`{"action":"save","title":"x","url":"javascript:alert(1)"}`,
		`{"action":"save","title":"x","url":"file:///etc/passwd"}`,
		`{"action":"save","title":"x","url":"https://user:secret@example.com"}`,
		`{"action":"save","title":"x","url":"https://example.com","folder_id":"missing"}`,
		`{"action":"save_folder","title":" "}`,
	} {
		if w := env.request("POST", "/api/favorites", env.origin, body, true); w.Code == 200 {
			t.Fatalf("accepted invalid favorite: %s", body)
		}
	}
	path := filepath.Join(env.rt.Profile(), "favorites.json")
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	w := env.request("POST", "/api/favorites", env.origin, `{"action":"save_folder","title":"x"}`, true)
	b, _ := os.ReadFile(path)
	if w.Code == 200 || string(b) != "broken" {
		t.Fatal("unreadable saved data was overwritten")
	}
}

func TestConcurrentFavoritesKeepBothAdditions(t *testing.T) {
	env := newTestEnv(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Go(func() {
			body := fmt.Sprintf(`{"action":"save","title":"Page %d","url":"https://example.com/%d"}`, i, i)
			if w := env.request("POST", "/api/favorites", env.origin, body, true); w.Code != 200 {
				t.Errorf("save: %d", w.Code)
			}
		})
	}
	wg.Wait()
	f, err := env.svc.ReadFavorites()
	if err != nil || len(f.Items) != 8 {
		t.Fatalf("concurrent additions lost: %+v, %v", f, err)
	}
}
