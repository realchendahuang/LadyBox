package terminal

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestTerminalLoginLinkUsesGuestPrivateBrowser(t *testing.T) {
	const address = "https://claude.com/cai/oauth/authorize?state=fixture&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback"
	h := newTerminalHarness(t)
	h.rt.SetReady(true)
	terminal := newTerminalSession(nil)
	terminal.id = "1234567890abcdef"
	h.service.sessions = map[string]*TerminalSession{terminal.id: terminal}

	finished := make(chan struct{})
	guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ URL, Login string }
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Login != terminal.id {
			t.Error("incorrect login request")
		}
		switch r.URL.Path {
		case "/login-open":
			if in.URL != address {
				t.Error("lost authorization parameters")
			}
			_, _ = w.Write([]byte(`{"id":"tab","url":"private"}`))
		case "/login-finish":
			if in.URL != "" {
				t.Error("cleanup exposed URL")
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
			close(finished)
		default:
			t.Error("unexpected browser route")
		}
	}))
	defer guest.Close()

	h.guestAPI.fn = func(ctx context.Context, _ string, method, path string, body []byte) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, method, guest.URL+path, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		res, err := guest.Client().Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		return io.ReadAll(res.Body)
	}

	req := httptest.NewRequest(http.MethodPost, h.origin+"/api/terminals/"+terminal.id+"/login-link", strings.NewReader(`{"url":"`+address+`"}`))
	req.Header.Set("Origin", h.origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, req)

	var resp LoginLinkResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil || resp.ID != "tab" {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	close(terminal.done)
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("closing the terminal retained its login tab")
	}
}

func TestClaudeAuthorizationURL(t *testing.T) {
	for _, valid := range []string{
		"https://claude.ai/oauth/authorize?x=1",
		"https://claude.com/cai/oauth/authorize/?x=1",
	} {
		if !claudeAuthorizationURL(valid) {
			t.Fatalf("rejected %q", valid)
		}
	}
	for _, invalid := range []string{
		"https://example.org/cai/oauth/authorize?x=1",
		"https://claude.com/extra/cai/oauth/authorize?x=1",
		"https://claude.com/cai/oauth/authorize/next?x=1",
		"http://claude.ai/oauth/authorize?x=1",
		"https://claude.ai:90/oauth/authorize?x=1",
		"https://claude.ai@elsewhere.test/oauth/authorize?x=1",
		"https://claude.ai/redirect?x=1",
		"https://claude.ai/oauth/authorize",
	} {
		if claudeAuthorizationURL(invalid) {
			t.Fatalf("accepted %q", invalid)
		}
	}
}
