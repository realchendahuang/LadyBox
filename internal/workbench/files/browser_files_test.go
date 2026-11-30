package files

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestBrowserUploadStreamsOnlyToLiveChooser(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.creds.Token = "guest-token"
	data := bytes.Repeat([]byte{0, 1, 255, 0, 127}, 1<<18)
	posts := 0

	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
			if token != "guest-token" {
				t.Fatal("missing guest authentication")
			}
			return []byte(`{"uploads":[{"id":"` + testBrowserFileID + `"}]}`), nil
		},
	}
	linuxFile := func(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error) {
		if token != "guest-token" {
			t.Fatal("missing guest authentication")
		}
		posts++
		parsed, _ := url.Parse(path)
		if method != http.MethodPost || parsed.Path != "/upload-file" || parsed.Query().Get("id") != testBrowserFileID || parsed.Query().Get("name") != "参考视频.mp4" {
			t.Fatal("wrong upload target", method, path)
		}
		got, err := io.ReadAll(body)
		if err != nil || !bytes.Equal(got, data) {
			t.Fatal("binary bytes changed", err)
		}
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
	}

	svc := New(Deps{Runtime: rt, GuestAPI: guestAPI, LinuxBrowserFile: linuxFile})
	handler := newTestRouter(rt, svc, "session-secret")

	call := func(origin string, auth bool, name string, size int64) int {
		r := httptest.NewRequest(http.MethodPost, rt.Origin()+"/api/browser/files/uploads/"+testBrowserFileID+"?name="+name, bytes.NewReader(data))
		r.Header.Set("Origin", origin)
		r.ContentLength = size
		if auth {
			r.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	if code := call(rt.Origin(), false, "video.mp4", int64(len(data))); code != http.StatusUnauthorized {
		t.Fatal(code)
	}
	if code := call("https://example.com", true, "video.mp4", int64(len(data))); code != http.StatusForbidden {
		t.Fatal(code)
	}
	if code := call(rt.Origin(), true, "../private", 1); code != http.StatusBadRequest {
		t.Fatal(code)
	}
	if code := call(rt.Origin(), true, "video.mp4", core.BrowserFileLimit+1); code != http.StatusRequestEntityTooLarge {
		t.Fatal(code)
	}
	if posts != 0 {
		t.Fatal("rejected stream reached guest")
	}
	if code := call(rt.Origin(), true, "%E5%8F%82%E8%80%83%E8%A7%86%E9%A2%91.mp4", int64(len(data))); code != http.StatusOK || posts != 1 {
		t.Fatal(code, posts)
	}
}

type failedDownloadReader struct{}

func (failedDownloadReader) Read([]byte) (int, error) { return 0, errors.New("interrupted") }

func TestSaveDownloadNeverPublishesPartialOrClobbersOnFailure(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "video.mp4")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, reader := range []io.Reader{failedDownloadReader{}, strings.NewReader("short")} {
		if err := saveDownloadedStream(path, reader, 100); err == nil {
			t.Fatal("partial save accepted")
		}
		got, _ := os.ReadFile(path)
		if string(got) != "original" {
			t.Fatal("original overwritten")
		}
	}
	data := bytes.Repeat([]byte{0, 255, 77}, 1<<19)
	if err := saveDownloadedStream(path, bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(path)
	if !bytes.Equal(got, data) {
		t.Fatal("saved content changed")
	}
	files, _ := filepath.Glob(filepath.Join(directory, ".cage-download-*.part"))
	if len(files) != 0 {
		t.Fatal("partial files retained")
	}
}

func TestSavedDownloadLocationSurvivesDefaultSnapshot(t *testing.T) {
	profile := t.TempDir()
	chosen := core.SavedDownload{ID: testBrowserFileID, Name: "movie.mp4", Path: filepath.Join(t.TempDir(), "movie.mp4")}
	if err := core.RememberDownload(profile, chosen, false); err != nil {
		t.Fatal(err)
	}
	fallback := chosen
	fallback.Path = filepath.Join(t.TempDir(), "fallback.mp4")
	if err := core.RememberDownload(profile, fallback, true); err != nil {
		t.Fatal(err)
	}
	got, err := core.ReadSavedDownload(profile, testBrowserFileID)
	if err != nil || got.Path != chosen.Path {
		t.Fatal("chosen destination lost", err)
	}
	if _, err := core.ReadSavedDownload(profile, "../outside"); err == nil {
		t.Fatal("path escape accepted")
	}
}

func TestCompletedDownloadsRemainAvailableAfterVMStops(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	directory, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(filepath.Join(directory, "Downloads"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "Downloads", "video.mp4")
	data := []byte{0, 1, 255, 0, 127}
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	snapshot, _ := json.Marshal(map[string]any{
		"tabs":      []any{},
		"downloads": []core.BrowserDownloadInfo{{ID: testBrowserFileID, Name: "video.mp4", State: "saved", Path: core.GuestPath(path)}},
	})
	svc := New(Deps{
		Runtime:  rt,
		Guest:    &fakeGuestExecutor{envDir: directory},
		GuestAPI: &fakeGuestAPI{fn: func(context.Context, string, string, string, []byte) ([]byte, error) { return snapshot, nil }},
	})
	if _, err = svc.DownloadInfo(t.Context(), testBrowserFileID); err != nil {
		t.Fatal(err)
	}
	rt.SetReady(false)
	handler := newTestRouter(rt, svc, "session-secret")
	route := "/api/browser/files/downloads/" + testBrowserFileID + "/content"
	w := doRequest(handler, rt, http.MethodGet, route, rt.Origin(), "", true)
	if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), data) {
		t.Fatal(w.Code, w.Body.String())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	reader := cancelableDownload{ReadSeeker: bytes.NewReader(data), ctx: ctx}
	if _, err = reader.Read(make([]byte, 16)); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled file read continued", err)
	}
}

func TestNativeSaveUsesAuthenticatedControllerAndPersistsChosenPath(t *testing.T) {
	rt := newFakeRuntime(t)
	lock, err := core.OpenControllerLock(rt.Profile(), os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := core.LockController(lock); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = core.UnlockController(lock) }()

	svc := New(Deps{Runtime: rt})
	engine := gin.New()
	engine.POST("/api/launch", func(c *gin.Context) {
		c.JSON(http.StatusOK, core.LaunchResponse{URL: rt.Origin() + "/#launch-secret"})
	})
	engine.POST("/api/session", func(c *gin.Context) {
		c.SetCookie(core.SessionCookieName(rt.Origin()), "session-secret", 0, "/", "", false, true)
		c.JSON(http.StatusOK, map[string]bool{"ok": true})
	})
	engine.GET("/api/client/context", func(c *gin.Context) {
		c.JSON(http.StatusOK, core.ClientContext{Mode: "local"})
	})
	filesRouter := newTestRouter(rt, svc, "session-secret")
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/launch" || r.URL.Path == "/api/session" || r.URL.Path == "/api/client/context" {
			engine.ServeHTTP(w, r)
			return
		}
		filesRouter.ServeHTTP(w, r)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	endpoint, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(endpoint.Port())
	rt.setOrigin("http://localhost:" + endpoint.Port())
	controlToken := core.RandomToken()
	if err := core.WritePrivate(filepath.Join(rt.Profile(), "control.json"), core.ControlFile{Port: port, Token: controlToken, PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	directory, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(directory, "source.mp4")
	destination := filepath.Join(directory, "另存视频.mp4")
	data := bytes.Repeat([]byte{0, 255, 42, 77}, 1<<18)
	if err = os.WriteFile(source, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = core.RememberDownload(rt.Profile(), core.SavedDownload{ID: testBrowserFileID, Name: "source.mp4", Path: source}, false); err != nil {
		t.Fatal(err)
	}
	result, err := BrowserFile(rt.ConfigPath(), "save", testBrowserFileID, destination)
	if err != nil || result.Path != destination {
		t.Fatal(result, err)
	}
	saved, _ := os.ReadFile(destination)
	original, _ := os.ReadFile(source)
	if !bytes.Equal(saved, data) || !bytes.Equal(original, data) {
		t.Fatal("save changed source or bytes")
	}
	record, err := core.ReadSavedDownload(rt.Profile(), testBrowserFileID)
	if err != nil || record.Path != destination {
		t.Fatal("chosen path not persisted", err)
	}
}

func TestDownloadInfoAcceptsRedactedWorkspaceAndRejectsTraversal(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	envDir := t.TempDir()

	for _, tc := range []struct {
		name      string
		guestPath string
		wantErr   bool
	}{
		{name: "redacted workspace", guestPath: "/home/devuser/Workspace/Downloads/doc.pdf", wantErr: false},
		{name: "traversal user", guestPath: "/home/../Workspace/Downloads/doc.pdf", wantErr: true},
		{name: "nested user traversal", guestPath: "/home/a/../b/Workspace/Downloads/doc.pdf", wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			subRT := newFakeRuntime(t)
			subRT.SetReady(true)
			snapshot, _ := json.Marshal(map[string]any{
				"tabs":      []any{},
				"downloads": []core.BrowserDownloadInfo{{ID: testBrowserFileID, Name: "doc.pdf", State: "saved", Path: tc.guestPath}},
			})
			svc := New(Deps{
				Runtime:  subRT,
				Guest:    &fakeGuestExecutor{envDir: envDir},
				GuestAPI: &fakeGuestAPI{fn: func(context.Context, string, string, string, []byte) ([]byte, error) { return snapshot, nil }},
			})
			info, err := svc.DownloadInfo(t.Context(), testBrowserFileID)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got %+v", tc.guestPath, info)
				}
				return
			}
			if err != nil || info.Path != filepath.Join(envDir, "Downloads", "doc.pdf") {
				t.Fatalf("unexpected result for %q: info=%+v err=%v", tc.guestPath, info, err)
			}
		})
	}
}

func TestBrowserDownloadContentRetryOnlyProxiesBrowserTarget(t *testing.T) {
	t.Run("desktop failed retryable does not hit browser download endpoint", func(t *testing.T) {
		rt := newFakeRuntime(t)
		rt.SetReady(true)
		browserProxyCalls := 0
		desktopPayload, _ := json.Marshal(map[string]any{
			"downloads": []core.BrowserDownloadInfo{{
				ID:        testBrowserFileID,
				Name:      "export.pdf",
				State:     "failed",
				Retryable: true,
			}},
		})
		guest := &fakeGuestExecutor{
			sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
				return exec.CommandContext(ctx, "sh", "-c", "printf '%s\\nCAGE_FILE_HTTP:200' \"$CAGE_DESKTOP_JSON\"")
			},
		}
		t.Setenv("CAGE_DESKTOP_JSON", string(desktopPayload))
		svc := New(Deps{
			Runtime:  rt,
			Guest:    guest,
			GuestAPI: &fakeGuestAPI{fn: func(context.Context, string, string, string, []byte) ([]byte, error) { return []byte(`{"downloads":[]}`), nil }},
			LinuxBrowserFile: func(context.Context, string, string, string, io.Reader, int64) (*http.Response, error) {
				browserProxyCalls++
				return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("bad"))}, nil
			},
		})
		handler := newTestRouter(rt, svc, "session-secret")
		w := doRequest(handler, rt, http.MethodGet, "/api/browser/files/downloads/"+testBrowserFileID+"/content", rt.Origin(), "", true)
		if w.Code != http.StatusConflict {
			t.Fatalf("desktop retryable download content status = %d, want 409 (body=%s)", w.Code, w.Body.String())
		}
		if browserProxyCalls != 0 {
			t.Fatalf("desktop download wrongly proxied to browser /download-file (%d calls)", browserProxyCalls)
		}
	})

	t.Run("browser failed retryable proxies to browser download endpoint", func(t *testing.T) {
		rt := newFakeRuntime(t)
		rt.SetReady(true)
		browserProxyCalls := 0
		browserPayload, _ := json.Marshal(map[string]any{
			"downloads": []core.BrowserDownloadInfo{{
				ID:        testBrowserFileID,
				Name:      "web.pdf",
				State:     "failed",
				Retryable: true,
			}},
		})
		svc := New(Deps{
			Runtime:  rt,
			GuestAPI: &fakeGuestAPI{fn: func(context.Context, string, string, string, []byte) ([]byte, error) { return browserPayload, nil }},
			LinuxBrowserFile: func(_ context.Context, _ string, method, path string, _ io.Reader, _ int64) (*http.Response, error) {
				browserProxyCalls++
				if method != http.MethodGet || path != "/download-file?id="+testBrowserFileID {
					t.Errorf("unexpected proxy call: %s %s", method, path)
				}
				return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("pdf-bytes"))}, nil
			},
		})
		handler := newTestRouter(rt, svc, "session-secret")
		w := doRequest(handler, rt, http.MethodGet, "/api/browser/files/downloads/"+testBrowserFileID+"/content", rt.Origin(), "", true)
		if w.Code != http.StatusOK || w.Body.String() != "pdf-bytes" || browserProxyCalls != 1 {
			t.Fatalf("browser retryable download failed: code=%d body=%q calls=%d", w.Code, w.Body.String(), browserProxyCalls)
		}
	})
}
