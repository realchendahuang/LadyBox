package browser

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestBrowserPrivacyHTTPContract(t *testing.T) {
	env := newTestEnv(t)
	env.rt.SetReady(true)
	calls := 0
	env.setBrowserControl(browserClientForTest(t, env, browserTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("Authorization") != "Bearer "+env.rt.GuestCredentials().Token {
			t.Fatal("guest authentication missing")
		}
		var input BrowserInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		switch r.URL.Path {
		case "/new":
			if !input.Incognito || input.URL != "https://example.test/" {
				t.Fatalf("private flag lost: %+v", input)
			}
		case "/cookies":
			if input.ID != "private-tab" || input.Mode != "delete" || input.Scope != "site" || input.Query != "session" || input.Page != 2 || input.CookieKey != strings.Repeat("a", 64) || input.URL != "https://example.test/" {
				t.Fatalf("cookie input lost: %+v", input)
			}
		default:
			t.Fatalf("unexpected action: %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`)), Header: make(http.Header)}, nil
	})))
	for _, body := range []struct{ path, input string }{
		{"new", `{"url":"https://example.test/","incognito":true}`},
		{"cookies", `{"id":"private-tab","url":"https://example.test/","mode":"delete","scope":"site","query":"session","page":2,"cookieKey":"` + strings.Repeat("a", 64) + `"}`},
	} {
		response := env.request("POST", "/api/browser/"+body.path, env.origin, body.input, true)
		if response.Code != 200 {
			t.Fatalf("%s: %d %s", body.path, response.Code, response.Body.String())
		}
	}
	if calls != 2 {
		t.Fatalf("calls = %d", calls)
	}
	for _, input := range []string{
		`{"mode":"clear","scope":"all"}`,
		`{"id":"tab","mode":"clear","scope":"arbitrary-context"}`,
		`{"id":"tab","mode":"delete","scope":"all","cookieKey":"bad"}`,
		`{"id":"tab","mode":"list","scope":"site","page":-1}`,
	} {
		response := env.request("POST", "/api/browser/cookies", env.origin, input, true)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("invalid input accepted: %s: %d", input, response.Code)
		}
	}
	if calls != 2 {
		t.Fatal("invalid request reached guest")
	}
	response := env.request("POST", "/api/browser/cookies", env.origin, `{"id":"tab","mode":"list","scope":"all"}`, false)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated request: %d", response.Code)
	}
	if calls != 2 {
		t.Fatal("unauthorized request reached guest")
	}
}
