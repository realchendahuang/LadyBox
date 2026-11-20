package clipboard

import (
	"archive/tar"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/clipboardfiles"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestLinuxClipboardCommandFitsWindowsProcessLimit(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt, Guest: &fakeGuestExecutor{}})
	command, _, err := svc.clipboardCommand(t.Context(), "stream", clipboardFileSelection{})
	if err != nil {
		t.Fatal(err)
	}
	// 给 SSH 路径、选项和 Windows 参数转义留足空间，防止脚本增长后重现启动失败。
	if len(strings.Join(command.Args, " ")) > 24<<10 {
		t.Fatal("Linux 客机剪贴板命令过长，可能超过 Windows 进程限制")
	}

	// 校验实际命令里的载荷，确保运行的是随当前后端发布的完整脚本。
	if len(command.Args) < 2 {
		t.Fatal("剪贴板启动命令缺少载荷")
	}
	fields := strings.Fields(command.Args[len(command.Args)-1])
	if len(fields) == 0 {
		t.Fatal("剪贴板启动命令缺少载荷")
	}
	compressed, err := base64.StdEncoding.DecodeString(fields[len(fields)-1])
	if err != nil {
		t.Fatal(err)
	}
	reader, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	script, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if string(script) != cage.SharedClipboardHelper {
		t.Fatal("剪贴板脚本在压缩传输中发生变化")
	}
}

func TestClipboardFileReleaseWaitsForArchiveReader(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	var released [][]string
	svc.clipboardRelease = func(paths []string) { released = append(released, append([]string(nil), paths...)) }
	id := svc.registerClipboardFiles([]string{"/created/fixture"}, "guest")
	selection, finish := svc.acquireClipboardFiles(id)
	if len(selection.Paths) != 1 {
		t.Fatal("selection was not acquired")
	}
	svc.releaseClipboardFiles(id)
	if len(svc.clipboardFileSelection(id).Paths) != 0 || len(released) != 0 {
		t.Fatal("retirement interrupted an existing reader")
	}
	finish()
	if len(released) != 1 || released[0][0] != "/created/fixture" {
		t.Fatal("last reader did not release the guest copy")
	}
	svc.releaseClipboardFiles(id)
	if len(released) != 1 {
		t.Fatal("selection was released twice")
	}
}

func TestClipboardFileReleaseSupportsLegacyAgents(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	id := svc.registerClipboardFiles([]string{"/legacy/fixture"}, "guest")
	svc.releaseClipboardFiles(id)
	if len(svc.clipboardFileSelection(id).Paths) != 0 {
		t.Fatal("legacy selection reference remained")
	}
}

func TestClipboardCopyRejectsMissingRevisionAndInvalidPhaseBeforeGuestAccess(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "guestdev"}
	svc := New(Deps{Runtime: rt})
	handler := newTestRouter(rt, svc, "session-secret")

	for _, body := range []string{
		`{"phase":"unknown"}`,
		`{"phase":"read","session":"gui-a"}`,
		`{"phase":"read","session":"gui-a","revision":-1}`,
		`{"phase":"read","session":"","revision":1}`,
	} {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, rt.Origin()+"/api/clipboard/copy", strings.NewReader(body))
		request.Header.Set("Origin", rt.Origin())
		request.Header.Set("Content-Type", "application/json")
		request.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("invalid copy request reached the guest: %d (%s)", response.Code, response.Body.String())
		}
	}
}

func TestClipboardReceiveRequiresProducerCompletion(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "content")
	if err := os.WriteFile(path, []byte("complete bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	if err := WriteClipboardArchive(&archive, []string{path}); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"ok", "failed", ""} {
		t.Run(status, func(t *testing.T) {
			temp := t.TempDir()
			t.Setenv("TMPDIR", temp)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Trailer", "X-Cage-Clipboard-Status")
				_, _ = w.Write(archive.Bytes())
				w.Header().Set("X-Cage-Clipboard-Status", status)
			}))
			defer server.Close()
			response, err := server.Client().Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			cache := clipboardfiles.CacheStore{Directory: filepath.Join(t.TempDir(), "records")}
			selection, err := ReceiveClipboardArchive(response, cache)
			paths := selection.Paths
			if status == "ok" {
				if err != nil || len(paths) != 1 {
					t.Fatalf("completed transfer failed: %v", err)
				}
				defer cache.Release(selection.ID)
				data, _ := os.ReadFile(paths[0])
				if string(data) != "complete bytes" {
					t.Fatal("file content changed")
				}
			} else {
				if err == nil || len(paths) != 0 {
					t.Fatal("failed guest published paths")
				}
				entries, _ := os.ReadDir(temp)
				if len(entries) != 0 {
					t.Fatal("failed transfer retained temporary files")
				}
			}
		})
	}
	// Losing the connection before all file bytes arrive must not create a file.
	response := &http.Response{Body: io.NopCloser(bytes.NewReader(archive.Bytes()[:520])), Trailer: http.Header{"X-Cage-Clipboard-Status": {"ok"}}}
	cache := clipboardfiles.CacheStore{Directory: filepath.Join(t.TempDir(), "records")}
	if selection, err := ReceiveClipboardArchive(response, cache); err == nil || len(selection.Paths) != 0 {
		t.Fatal("truncated archive succeeded")
	}
}

func TestClipboardExportRouteEmitsTrailerViaGin(t *testing.T) {
	rt := newFakeRuntime(t)
	guest := &fakeGuestExecutor{
		sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
			// Emit the real archive from a tiny local subshell reading tar from a fixture file.
			return exec.CommandContext(ctx, "sh", "-c", "cat >/dev/null && cat \"$CAGE_TEST_TAR\"")
		},
	}
	root := t.TempDir()
	sample := filepath.Join(root, "hello.txt")
	if err := os.WriteFile(sample, []byte("via gin trailer"), 0600); err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	if err := WriteClipboardArchive(&archive, []string{sample}); err != nil {
		t.Fatal(err)
	}
	tarFile := filepath.Join(root, "archive.tar")
	if err := os.WriteFile(tarFile, archive.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAGE_TEST_TAR", tarFile)

	svc := New(Deps{Runtime: rt, Guest: guest})
	sessionToken := "session-secret"
	server := httptest.NewServer(newTestRouter(rt, svc, sessionToken))
	defer server.Close()
	rt.setOrigin(server.URL)

	id := svc.registerClipboardFiles([]string{"/guest/hello.txt"}, "devuser")
	req, _ := http.NewRequest(http.MethodGet, server.URL+"/api/clipboard/files/"+id, nil)
	req.Header.Set("Origin", server.URL)
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(server.URL), Value: sessionToken})
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unexpected export status %d", resp.StatusCode)
	}
	cache := clipboardfiles.CacheStore{Directory: filepath.Join(t.TempDir(), "records")}
	selection, err := ReceiveClipboardArchive(resp, cache)
	if err != nil || len(selection.Paths) != 1 {
		t.Fatalf("Gin trailer export failed: selection=%+v err=%v", selection, err)
	}
	_ = cache.Release(selection.ID)
}

func TestSharedClipboardArchivePreservesFilesFoldersAndBytes(t *testing.T) {
	root := t.TempDir()
	folder := filepath.Join(root, "资料")
	if err := os.MkdirAll(filepath.Join(folder, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	data := []byte{0, 0xff, 0x80, '\n'}
	if err := os.WriteFile(filepath.Join(folder, "中文.bin"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "blank.txt"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	var wire bytes.Buffer
	if err := WriteClipboardArchive(&wire, []string{folder, filepath.Join(root, "blank.txt")}); err != nil {
		t.Fatal(err)
	}
	paths, err := ReadClipboardArchive(&wire)
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(filepath.Dir(paths[0]))
	actual, err := os.ReadFile(filepath.Join(paths[0], "中文.bin"))
	if err != nil || !bytes.Equal(actual, data) {
		t.Fatalf("binary changed: %v", err)
	}
	if info, err := os.Stat(filepath.Join(paths[0], "empty")); err != nil || !info.IsDir() {
		t.Fatal("empty folder lost")
	}
	if info, err := os.Stat(paths[1]); err != nil || info.Size() != 0 {
		t.Fatal("empty file lost")
	}
}

func TestSharedClipboardRequiresSession(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	handler := newTestRouter(rt, svc, "session-secret")
	for _, endpoint := range []string{"/api/clipboard", "/api/clipboard/files", "/api/clipboard/files/10000000-2222-4333-8444-123456789abc"} {
		method := http.MethodGet
		if endpoint == "/api/clipboard/files" {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, rt.Origin()+endpoint, nil)
		req.Header.Set("Origin", rt.Origin())
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s: %d", endpoint, w.Code)
		}
	}
}

func TestSharedClipboardArchiveRejectsTraversalAndLinks(t *testing.T) {
	for _, header := range []tar.Header{
		{Name: "../escape", Typeflag: tar.TypeReg},
		{Name: "/absolute", Typeflag: tar.TypeReg},
		{Name: "folder/../escape", Typeflag: tar.TypeReg},
		{Name: "file:stream", Typeflag: tar.TypeReg},
		{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "/secret"},
		{Name: "hard", Typeflag: tar.TypeLink, Linkname: "other"},
		{Name: "large", Typeflag: tar.TypeReg, Size: core.BrowserFileLimit + 1},
	} {
		t.Run(header.Name, func(t *testing.T) {
			var wire bytes.Buffer
			writer := tar.NewWriter(&wire)
			if err := writer.WriteHeader(&header); err != nil {
				t.Fatal(err)
			}
			_ = writer.Close()
			if _, err := ReadClipboardArchive(&wire); err == nil {
				t.Fatal("invalid archive accepted")
			}
		})
	}
}

func TestSharedClipboardArchiveRejectsSelectedSymlinks(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "source"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "source"), filepath.Join(root, "link")); err != nil {
		t.Skip(err)
	}
	var wire bytes.Buffer
	if err := WriteClipboardArchive(&wire, []string{filepath.Join(root, "link")}); err == nil {
		t.Fatal("selected symlink accepted")
	}
}

func TestClipboardCopyRequestMarshaling(t *testing.T) {
	rev := 4
	raw, _ := json.Marshal(ClipboardCopyRequest{Phase: "read", Session: "s1", Revision: &rev})
	if !strings.Contains(string(raw), `"revision":4`) {
		t.Fatalf("unexpected encoding: %s", raw)
	}
}
