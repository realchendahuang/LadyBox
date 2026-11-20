package browser

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBrowserPreferencesPatchAndFailure(t *testing.T) {
	env := newTestEnv(t)
	env.rt.SetReady(true)
	env.prefs.claudeTerminalCommand = "claude --continue"
	env.prefs.SetWorkspace(t.TempDir())
	var homes []string
	env.setBrowserControl(browserClientForTest(t, env, browserTransport(func(r *http.Request) (*http.Response, error) {
		var input BrowserInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		if r.URL.Path != "/homepage" {
			t.Fatalf("unexpected lifecycle operation %s", r.URL.Path)
		}
		homes = append(homes, input.URL)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`)), Header: http.Header{}}, nil
	})))
	response := env.request("POST", "/api/browser/preferences", env.origin, `{"browser_home_url":"https://example.test/new"}`, true)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	if env.prefs.BrowserHomeURL() != "https://example.test/new" || env.prefs.claudeTerminalCommand != "claude --continue" {
		t.Fatal("unrelated preferences changed")
	}
	if !env.rt.IsReady() {
		t.Fatal("browser preference stopped environment")
	}
	beforeHome := env.prefs.BrowserHomeURL()
	for _, body := range []string{`{"browser_home_url":"file:///etc/passwd"}`, `{"browser_home_url":"https://user:secret@example.test"}`, `{"browser_home_url":"javascript:alert(1)"}`} {
		if w := env.request("POST", "/api/browser/preferences", env.origin, body, true); w.Code != 400 {
			t.Fatal("invalid URL accepted", w.Code)
		}
	}
	if len(homes) != 1 {
		t.Fatal("invalid URL reached guest")
	}
	if err := os.Remove(filepath.Join(env.rt.Profile(), "workbench.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(env.rt.Profile(), "workbench.json"), 0700); err != nil {
		t.Fatal(err)
	}
	response = env.request("POST", "/api/browser/preferences", env.origin, `{"browser_home_url":"https://example.test/rejected"}`, true)
	if response.Code == 200 || env.prefs.BrowserHomeURL() != beforeHome {
		t.Fatal("failed write committed preferences")
	}
	if strings.Join(homes, ",") != "https://example.test/new,https://example.test/rejected,https://example.test/new" {
		t.Fatal("guest homepage was not rolled back", homes)
	}
}
