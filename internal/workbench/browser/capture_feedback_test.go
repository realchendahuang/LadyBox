package browser

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCaptureBrowserFeedbackSavesPNGUpdatesGitExcludeAndRedactsSecrets(t *testing.T) {
	env := newTestEnv(t)
	env.rt.SetReady(true)

	authorizedRepo := filepath.Join(t.TempDir(), "demo-app")
	if err := os.MkdirAll(filepath.Join(authorizedRepo, ".git", "info"), 0o755); err != nil {
		t.Fatalf("mkdir .git/info: %v", err)
	}
	excludeFile := filepath.Join(authorizedRepo, ".git", "info", "exclude")
	if err := os.WriteFile(excludeFile, []byte("# local excludes\n*.swp\n"), 0o644); err != nil {
		t.Fatalf("seed .git/info/exclude: %v", err)
	}
	env.prefs.SetWorkspace(authorizedRepo)

	pngB64 := testPNG(t)
	var seenTabID string
	env.setBrowserControl(browserClientForTest(t, env, browserTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/capture-feedback" {
			t.Fatalf("unexpected browser path: %s", r.URL.Path)
		}
		raw, _ := io.ReadAll(r.Body)
		var reqMap map[string]string
		_ = json.Unmarshal(raw, &reqMap)
		seenTabID = reqMap["tab_id"]

		payload := map[string]any{
			"png_base64": pngB64,
			"url":        "http://localhost:3000/checkout?token=secret-query-tok&step=2",
			"title":      "Checkout — sk-ant-api03-1234567890abcdef",
			"viewport":   map[string]int{"width": 1280, "height": 800},
			"console_errors": []map[string]any{
				{
					"level":     "error",
					"message":   "Request failed with Authorization: Bearer sk-ant-sid01-secret987654321 and sessionKey=secret_sess_999",
					"source":    "http://localhost:3000/src/api.ts?api_key=myapikey123",
					"line":      88,
					"timestamp": 1700000000111,
				},
				{
					"level":     "warning",
					"message":   "Deprecated prop on CheckoutButton",
					"source":    "http://localhost:3000/src/CheckoutButton.tsx",
					"line":      14,
					"timestamp": 1700000000222,
				},
			},
			"captured_at": 1700000000333,
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(bytes.NewReader(encoded)),
			Request:    r,
		}, nil
	})))

	body, _ := json.Marshal(BrowserCaptureFeedbackRequest{
		Project: authorizedRepo,
		TabID:   "tab-42",
	})
	w := env.request(http.MethodPost, "/api/browser/capture-feedback", env.origin, string(body), true)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/browser/capture-feedback status=%d body=%s", w.Code, w.Body.String())
	}
	if seenTabID != "tab-42" {
		t.Fatalf("expected tab_id=tab-42 forwarded, got %q", seenTabID)
	}

	var resp BrowserCaptureFeedbackResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !resp.OK {
		t.Fatalf("expected ok=true, got %+v", resp)
	}
	if !strings.HasPrefix(resp.RelativeImagePath, ".ladybox-tmp/browser-") || !strings.HasSuffix(resp.RelativeImagePath, ".png") {
		t.Fatalf("unexpected relative_image_path: %q", resp.RelativeImagePath)
	}
	expectedGuestPrefix := env.projects.CLIWorkspace(authorizedRepo) + "/.ladybox-tmp/browser-"
	if !strings.HasPrefix(resp.GuestImagePath, expectedGuestPrefix) {
		t.Fatalf("guest_image_path=%q, want prefix %q", resp.GuestImagePath, expectedGuestPrefix)
	}

	// Screenshot file must exist on disk with 0600 permissions and valid PNG magic header.
	savedPath := filepath.Join(authorizedRepo, filepath.FromSlash(resp.RelativeImagePath))
	st, err := os.Stat(savedPath)
	if err != nil {
		t.Fatalf("saved screenshot missing: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("saved screenshot mode=%o, want 0600", st.Mode().Perm())
	}
	savedBytes, err := os.ReadFile(savedPath)
	if err != nil || !bytes.HasPrefix(savedBytes, pngMagicHeader) {
		t.Fatalf("saved screenshot is not a valid PNG: err=%v", err)
	}

	// .git/info/exclude must contain .ladybox-tmp/ (idempotently), and .gitignore must NOT be created.
	excludeBytes, err := os.ReadFile(excludeFile)
	if err != nil {
		t.Fatalf("read .git/info/exclude: %v", err)
	}
	if !strings.Contains(string(excludeBytes), "*.swp\n.ladybox-tmp/\n") {
		t.Fatalf("unexpected .git/info/exclude contents: %q", string(excludeBytes))
	}
	if _, err := os.Stat(filepath.Join(authorizedRepo, ".gitignore")); !os.IsNotExist(err) {
		t.Fatal("capture-feedback must never create or modify tracked .gitignore")
	}

	// Second call must not duplicate .ladybox-tmp/ in .git/info/exclude.
	w2 := env.request(http.MethodPost, "/api/browser/capture-feedback", env.origin, string(body), true)
	if w2.Code != http.StatusOK {
		t.Fatalf("second capture status=%d", w2.Code)
	}
	excludeAfter, _ := os.ReadFile(excludeFile)
	if strings.Count(string(excludeAfter), ".ladybox-tmp/") != 1 {
		t.Fatalf("expected single .ladybox-tmp/ entry in .git/info/exclude, got %q", string(excludeAfter))
	}

	// Secrets must be scrubbed from URL, title, console_errors, and prompt_snippet while preserving localhost path & line numbers.
	for _, secret := range []string{"secret-query-tok", "sk-ant-api03-1234567890abcdef", "sk-ant-sid01-secret987654321", "secret_sess_999", "myapikey123"} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatalf("response leaked secret %q: %s", secret, w.Body.String())
		}
	}
	if !strings.HasPrefix(resp.PromptSnippet, "@"+resp.RelativeImagePath+" ") {
		t.Fatalf("prompt_snippet must start with @%s, got %q", resp.RelativeImagePath, resp.PromptSnippet)
	}
	if !strings.Contains(resp.PromptSnippet, "http://localhost:3000/src/api.ts?api_key=[REDACTED]:88") {
		t.Fatalf("expected sanitized source:line in prompt_snippet, got %q", resp.PromptSnippet)
	}

	// Unauthorized project path must be rejected with 403 Forbidden.
	unauthDir := filepath.Join(t.TempDir(), "unshared-repo")
	_ = os.MkdirAll(unauthDir, 0o755)
	badBody, _ := json.Marshal(BrowserCaptureFeedbackRequest{Project: unauthDir})
	wUnauth := env.request(http.MethodPost, "/api/browser/capture-feedback", env.origin, string(badBody), true)
	if wUnauth.Code != http.StatusForbidden {
		t.Fatalf("unauthorized project status=%d, want 403: %s", wUnauth.Code, wUnauth.Body.String())
	}

	// Symlinked .ladybox-tmp inside authorized project must be refused with 400 Bad Request.
	symlinkRepo := filepath.Join(t.TempDir(), "symlink-repo")
	_ = os.MkdirAll(symlinkRepo, 0o755)
	_ = os.Symlink(t.TempDir(), filepath.Join(symlinkRepo, ".ladybox-tmp"))
	env.prefs.SetWorkspace(symlinkRepo)
	symBody, _ := json.Marshal(BrowserCaptureFeedbackRequest{Project: symlinkRepo})
	wSym := env.request(http.MethodPost, "/api/browser/capture-feedback", env.origin, string(symBody), true)
	if wSym.Code != http.StatusBadRequest {
		t.Fatalf("symlinked .ladybox-tmp status=%d, want 400: %s", wSym.Code, wSym.Body.String())
	}
}
