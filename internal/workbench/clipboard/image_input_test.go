package clipboard

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func testPNG(t *testing.T) string {
	t.Helper()
	var data bytes.Buffer
	if err := png.Encode(&data, image.NewNRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(data.Bytes())
}

func TestInputImageValidation(t *testing.T) {
	valid := testPNG(t)
	if _, err := core.DecodeInputImage(valid); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{
		"",
		"!",
		base64.StdEncoding.EncodeToString([]byte("not PNG")),
		valid[:len(valid)-16],
		strings.Repeat("A", base64.StdEncoding.EncodedLen(core.MaxImageBytes)+4),
	} {
		if _, err := core.DecodeInputImage(input); err == nil {
			t.Fatal("invalid image accepted")
		}
	}
	oversized, _ := base64.StdEncoding.DecodeString(valid)
	binary.BigEndian.PutUint32(oversized[16:20], 40_000_001)
	binary.BigEndian.PutUint32(oversized[29:33], crc32.ChecksumIEEE(oversized[12:29]))
	if _, err := core.DecodeInputImage(base64.StdEncoding.EncodeToString(oversized)); err == nil {
		t.Fatal("oversized dimensions accepted")
	}
}

func TestImageInputAuthenticationAndDestination(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.creds.Token = "guest-test-token"
	calls := 0
	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
			calls++
			if path != "/paste-image" || token != "guest-test-token" {
				t.Fatalf("wrong destination or credentials: path=%s token=%s", path, token)
			}
			var input map[string]string
			if err := json.Unmarshal(body, &input); err != nil || input["id"] != "tab-1" || input["png"] != testPNG(t) {
				t.Fatal("image or target changed", err)
			}
			return []byte(`{"ok":true}`), nil
		},
	}
	svc := New(Deps{
		Runtime:   rt,
		GuestAPI:  guestAPI,
		Terminals: &fakeTerminalInspector{readyIDs: map[string]bool{}},
	})
	handler := newTestRouter(rt, svc, "session-secret")

	sendReq := func(originHeader, body string, withSession bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, rt.Origin()+"/api/input/image", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if originHeader != "" {
			req.Header.Set("Origin", originHeader)
		}
		if withSession {
			req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}

	body := `{"target":"browser","id":"tab-1","png":"` + testPNG(t) + `"}`
	if w := sendReq(rt.Origin(), body, false); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
	if w := sendReq("https://example.com", body, true); w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
	for _, bad := range []string{
		`{"target":"browser","png":"` + testPNG(t) + `"}`,
		`{"target":"host","id":"tab-1"}`,
		`{"target":"terminal","id":"missing","png":"` + testPNG(t) + `"}`,
		`{"target":"browser","id":"tab-1","png":"broken"}`,
	} {
		if w := sendReq(rt.Origin(), bad, true); w.Code < 400 {
			t.Fatal("invalid image accepted")
		}
	}
	if calls != 0 {
		t.Fatal("invalid input reached guest")
	}
	if w := sendReq(rt.Origin(), body, true); w.Code != http.StatusOK || calls != 1 {
		t.Fatal(w.Code, w.Body.String())
	}
	rt.SetReady(false)
	if w := sendReq(rt.Origin(), body, true); w.Code != http.StatusConflict || calls != 1 {
		t.Fatal("offline input accepted")
	}
}

func TestImageInputConcurrencySemaphoreRejectsFlood(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	svc := New(Deps{
		Runtime:   rt,
		Terminals: &fakeTerminalInspector{readyIDs: map[string]bool{}},
	})
	// Fill all concurrency slots to simulate saturated in-flight image decodes.
	sem := svc.imageInputSem()
	for i := 0; i < cap(sem); i++ {
		sem <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(sem); i++ {
			<-sem
		}
	}()
	handler := newTestRouter(rt, svc, "session-secret")
	req := httptest.NewRequest(http.MethodPost, rt.Origin()+"/api/input/image", strings.NewReader(`{"target":"browser","id":"tab-1","png":"`+testPNG(t)+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", rt.Origin())
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("saturated /api/input/image status = %d, want 429 (body=%s)", w.Code, w.Body.String())
	}
}

func TestBrowserDownloadNameRejectsWindowsIllegalAndReservedNames(t *testing.T) {
	for _, bad := range []string{"CON", "nul.txt", "COM3", "LPT1.pdf", "a*b.txt", "a?b.txt", `a"b`, "a<b", "a>b", "a|b", "a:b", "dot.", "space "} {
		if core.BrowserDownloadName(bad) {
			t.Fatalf("expected BrowserDownloadName(%q) == false", bad)
		}
	}
	if !core.BrowserDownloadName("报告-2026.pdf") {
		t.Fatal("expected valid Chinese filename accepted")
	}
}

type fakeFilesBridge struct {
	core.FilesBridge
	calls []string
}

func (f *fakeFilesBridge) FileTargetReady(string, string) bool { return true }
func (f *fakeFilesBridge) GuestFiles(_ context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error) {
	if body != nil {
		_, _ = io.ReadAll(body)
	}
	f.calls = append(f.calls, target+" "+method+" "+path+" "+name)
	return map[string]any{"ok": true}, nil
}

func TestDesktopImageInputPassesUploadNameQueryParam(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	filesBridge := &fakeFilesBridge{}
	svc := New(Deps{Runtime: rt, Files: filesBridge})
	handler := newTestRouter(rt, svc, "session-secret")

	transferID := "01234567-89ab-cdef-0123-456789abcdef"
	body := `{"target":"desktop","transfer":"` + transferID + `","png":"` + testPNG(t) + `"}`
	req := httptest.NewRequest(http.MethodPost, rt.Origin()+"/api/input/image", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", rt.Origin())
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("desktop image paste status = %d, body = %s", w.Code, w.Body.String())
	}
	if len(filesBridge.calls) != 2 {
		t.Fatalf("expected 2 desktop file calls, got %v", filesBridge.calls)
	}
	wantUpload := "desktop POST /upload?id=" + transferID + "&name=image.png image.png"
	if filesBridge.calls[0] != wantUpload {
		t.Fatalf("upload call = %q, want %q", filesBridge.calls[0], wantUpload)
	}
	if filesBridge.calls[1] != "desktop POST /finish-image " {
		t.Fatalf("finish call = %q", filesBridge.calls[1])
	}
}
