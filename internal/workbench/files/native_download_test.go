package files

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// The child provides the native controller protocol over a real pipe. Every
// download source is a test-owned file selected by its catalog ID.
func TestNativeDownloadRelay(t *testing.T) {
	directory := os.Getenv("CAGE_NATIVE_DOWNLOAD_FIXTURE")
	if directory == "" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	sources := make(map[string][]byte)
	for scanner.Scan() {
		var request struct {
			Path  string
			Input struct {
				ID, Transfer string
				Sequence     int
				After        int
			}
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			os.Exit(2)
		}
		raw, err := os.ReadFile(filepath.Join(directory, "catalog.json"))
		if err != nil {
			os.Exit(3)
		}
		var state struct{ Downloads []core.BrowserDownloadInfo }
		if json.Unmarshal(raw, &state) != nil {
			os.Exit(4)
		}
		var result any = map[string]any{"ok": true}
		switch request.Path {
		case "/tabs":
			result = map[string]any{"active": "tab", "tabs": []any{}, "downloads": state.Downloads}
		case "/events":
			result = map[string]any{"sequence": 1}
			if request.Input.After != 1 {
				result = map[string]any{"sequence": 1, "state": map[string]any{"active": "tab", "tabs": []any{}, "downloads": state.Downloads}}
			}
		case "/file-open":
			var selected *core.BrowserDownloadInfo
			for i := range state.Downloads {
				if state.Downloads[i].ID == request.Input.ID {
					selected = &state.Downloads[i]
				}
			}
			if selected == nil {
				os.Exit(5)
			}
			source, err := os.ReadFile(filepath.Join(directory, selected.ID))
			if err != nil {
				os.Exit(6)
			}
			transfer := strings.ReplaceAll(selected.ID, "-", "")
			sources[transfer] = source
			result = map[string]any{"transfer": transfer, "size": len(source), "name": selected.Name}
		case "/file-read":
			_ = os.WriteFile(filepath.Join(directory, "reading"), nil, 0600)
			for {
				if _, err := os.Stat(filepath.Join(directory, "block")); os.IsNotExist(err) {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if _, err := os.Stat(filepath.Join(directory, "fail")); err == nil {
				os.Exit(7)
			}
			source := sources[request.Input.Transfer]
			start := request.Input.Sequence * (64 << 10)
			end := min(start+(64<<10), len(source))
			if start > len(source) {
				os.Exit(8)
			}
			result = map[string]any{"data": base64.StdEncoding.EncodeToString(source[start:end]), "sequence": request.Input.Sequence + 1, "eof": end == len(source)}
		}
		if json.NewEncoder(os.Stdout).Encode(result) != nil {
			os.Exit(9)
		}
	}
	os.Exit(0)
}

func nativeRelayRPCFixture(t *testing.T, system string, records []core.BrowserDownloadInfo, payload []byte) (*fakeRuntime, *Service, *fakeEventRecorder, string, string) {
	t.Helper()
	rt := newFakeRuntime(t)
	if system == "macos" {
		rt.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
	} else {
		rt.winProfile = &guestos.WindowsProfile{}
	}
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	catalog, _ := json.Marshal(map[string]any{"downloads": records})
	if err = os.WriteFile(filepath.Join(directory, "catalog.json"), catalog, 0600); err != nil {
		t.Fatal(err)
	}
	for _, record := range records {
		if err = os.WriteFile(filepath.Join(directory, record.ID), payload, 0600); err != nil {
			t.Fatal(err)
		}
	}
	relayReq := func(ctx context.Context, method, path string, input any) ([]byte, error) {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeDownloadRelay$")
		cmd.Env = append(os.Environ(), "CAGE_NATIVE_DOWNLOAD_FIXTURE="+directory)
		reqLine, _ := json.Marshal(map[string]any{"Method": method, "Path": path, "Input": input})
		cmd.Stdin = bytes.NewReader(append(reqLine, '\n'))
		return cmd.Output()
	}
	// Spawn one persistent relay subprocess for chunked file-open/read/close.
	startRelay := func(ctx context.Context, id string) (io.ReadCloser, int64, string, error) {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeDownloadRelay$")
		cmd.Env = append(os.Environ(), "CAGE_NATIVE_DOWNLOAD_FIXTURE="+directory)
		in, _ := cmd.StdinPipe()
		out, _ := cmd.StdoutPipe()
		if err := cmd.Start(); err != nil {
			return nil, 0, "", err
		}
		dec := json.NewDecoder(out)
		var mu sync.Mutex
		reqFn := func(c context.Context, method, path string, input any) ([]byte, error) {
			mu.Lock()
			defer mu.Unlock()
			line, _ := json.Marshal(map[string]any{"Method": method, "Path": path, "Input": input})
			if _, err := in.Write(append(line, '\n')); err != nil {
				return nil, err
			}
			var raw json.RawMessage
			if err := dec.Decode(&raw); err != nil {
				return nil, err
			}
			return raw, nil
		}
		r, size, name, err := core.OpenNativeFileDownload(ctx, id, reqFn)
		if err != nil {
			_ = in.Close()
			_ = cmd.Wait()
			return nil, 0, "", err
		}
		return struct {
			io.Reader
			io.Closer
		}{
			Reader: r,
			Closer: closerFunc(func() error {
				err := r.Close()
				_ = in.Close()
				_ = cmd.Wait()
				return err
			}),
		}, size, name, nil
	}

	events := &fakeEventRecorder{}
	rt.SetReady(true)
	svc := New(Deps{
		Runtime: rt,
		Guest:   &fakeGuestExecutor{envDir: workspace},
		GuestAPI: &fakeGuestAPI{fn: func(ctx context.Context, _, method, path string, _ []byte) ([]byte, error) {
			return relayReq(ctx, method, path, nil)
		}},
		NativeBrowserDownload: startRelay,
		Events:                events,
	})
	t.Cleanup(func() {
		rt.beginClose()
		_ = svc.Close()
	})
	return rt, svc, events, workspace, directory
}

type closerFunc func() error

func (f closerFunc) Close() error { return f() }

func TestNativeDownloadsPublishHostCopiesAndPreserveSavedLocations(t *testing.T) {
	for _, system := range []string{"macos", "windows-11"} {
		t.Run(system, func(t *testing.T) {
			ids := []string{uuid.NewString(), uuid.NewString()}
			records := []core.BrowserDownloadInfo{
				{ID: ids[0], Name: "参考.bin", State: "saved", Path: "Downloads/参考.bin"},
				{ID: ids[1], Name: "参考.bin", State: "saved", Path: "/untrusted/guest/path"},
			}
			payload := bytes.Repeat([]byte{0, 1, 127, 255}, 40001)
			rt, svc, _, workspace, _ := nativeRelayRPCFixture(t, system, records, payload)
			if err := os.Mkdir(filepath.Join(workspace, "Downloads"), 0700); err != nil {
				t.Fatal(err)
			}
			existing := filepath.Join(workspace, "Downloads", "参考.bin")
			if err := os.WriteFile(existing, []byte("existing"), 0600); err != nil {
				t.Fatal(err)
			}
			for _, rec := range records {
				svc.NativeDownloadForHost(rec)
			}
			var workers sync.WaitGroup
			paths := make(chan string, 8)
			for n := 0; n < 8; n++ {
				id := ids[n%len(ids)]
				workers.Add(1)
				go func() {
					defer workers.Done()
					item, err := svc.DownloadInfo(t.Context(), id)
					if err != nil {
						t.Error(err)
						return
					}
					paths <- item.Path
				}()
			}
			workers.Wait()
			close(paths)
			distinct := map[string]bool{}
			for p := range paths {
				distinct[p] = true
				got, err := os.ReadFile(p)
				if err != nil || !bytes.Equal(got, payload) {
					t.Errorf("host copy differs: %v", err)
				}
			}
			if len(distinct) != 2 {
				t.Fatalf("duplicate requests created %d copies", len(distinct))
			}
			original, _ := os.ReadFile(existing)
			if string(original) != "existing" {
				t.Fatal("existing same-name file overwritten")
			}
			for _, rec := range records {
				converted := svc.NativeDownloadForHost(rec)
				if converted.State != "saved" || !filepath.IsAbs(converted.Path) || !strings.HasPrefix(converted.Path, workspace+string(filepath.Separator)) {
					t.Fatalf("not a completed host location: %#v", converted)
				}
			}
			chosen := filepath.Join(workspace, "chosen.bin")
			if err := saveDownloadedStream(chosen, bytes.NewReader(payload), int64(len(payload))); err != nil {
				t.Fatal(err)
			}
			if err := core.RememberDownload(rt.Profile(), core.SavedDownload{ID: ids[0], Name: "chosen.bin", Path: chosen}, false); err != nil {
				t.Fatal(err)
			}
			_ = svc.NativeDownloadForHost(records[0])
			rt.SetReady(false)
			handler := newTestRouter(rt, svc, "session-secret")
			response := doRequest(handler, rt, http.MethodGet, "/api/browser/files/downloads/"+ids[0]+"/content", rt.Origin(), "", true)
			if response.Code != http.StatusOK || !bytes.Equal(response.Body.Bytes(), payload) {
				t.Fatalf("offline saved copy unavailable: %d", response.Code)
			}
			saved, err := core.ReadSavedDownload(rt.Profile(), ids[0])
			if err != nil || saved.Path != chosen {
				t.Fatal("explicit saved location replaced")
			}
		})
	}
}

func TestNativeDownloadFailureRetryAndCancellation(t *testing.T) {
	for _, mode := range []string{"failed-read", "server-close", "symlink"} {
		t.Run(mode, func(t *testing.T) {
			id := uuid.NewString()
			item := core.BrowserDownloadInfo{ID: id, Name: "retry.txt", State: "saved", Path: "Downloads/retry.txt"}
			payload := bytes.Repeat([]byte("test payload"), 10000)
			rt, svc, _, workspace, directory := nativeRelayRPCFixture(t, "macos", []core.BrowserDownloadInfo{item}, payload)
			switch mode {
			case "failed-read":
				if err := os.WriteFile(filepath.Join(directory, "fail"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			case "server-close":
				if err := os.WriteFile(filepath.Join(directory, "block"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Symlink(t.TempDir(), filepath.Join(workspace, "Downloads")); err != nil {
					t.Skip(err)
				}
			}
			transfer, err := svc.StartNativeDownload(item)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "server-close" {
				deadline := time.Now().Add(5 * time.Second)
				for {
					if _, err := os.Stat(filepath.Join(directory, "reading")); err == nil {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("reader did not start")
					}
					time.Sleep(10 * time.Millisecond)
				}
				rt.beginClose()
			}
			select {
			case <-transfer.done:
			case <-time.After(5 * time.Second):
				t.Fatal("failed transfer was not retired")
			}
			if transfer.err == nil {
				t.Fatal("failed transfer published success")
			}
			if _, err := core.ReadSavedDownload(rt.Profile(), id); err == nil {
				t.Fatal("failed download has saved receipt")
			}
			files, _ := filepath.Glob(filepath.Join(workspace, "Downloads", "*"))
			if len(files) != 0 {
				t.Fatal("failed download left a host file", files)
			}
			if mode == "symlink" || mode == "server-close" {
				return
			}
			_ = os.Remove(filepath.Join(directory, "fail"))
			_ = os.Remove(filepath.Join(directory, "block"))
			handled, retryErr := svc.RetryNativeDownload(id)
			if !handled || retryErr != nil {
				t.Fatalf("retry refused: handled=%v err=%v", handled, retryErr)
			}
			saved, err := svc.DownloadInfo(t.Context(), id)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(saved.Path)
			if !bytes.Equal(got, payload) {
				t.Fatal("retry did not complete host copy")
			}
		})
	}
}

func TestNativeDownloadCompletionPublishesControlWSEvents(t *testing.T) {
	item := core.BrowserDownloadInfo{Target: "browser", ID: uuid.NewString(), Name: "event.bin", State: "saved", Path: "Downloads/event.bin"}
	_, svc, events, _, directory := nativeRelayRPCFixture(t, "macos", []core.BrowserDownloadInfo{item}, []byte("event payload"))
	block := filepath.Join(directory, "block")
	if err := os.WriteFile(block, nil, 0600); err != nil {
		t.Fatal(err)
	}
	converted := svc.NativeDownloadForHost(item)
	if converted.State != "saving" || converted.Path != "" {
		t.Fatalf("incomplete copy published a host path: %#v", converted)
	}
	if err := os.Remove(block); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, ev := range events.snapshot() {
			var list []core.BrowserDownloadInfo
			if json.Unmarshal(ev.Payload.Downloads, &list) == nil && len(list) == 1 && list[0].State == "saved" && list[0].Path != "" {
				got, err := os.ReadFile(list[0].Path)
				if err == nil && string(got) == "event payload" {
					return
				}
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("completed download did not emit saved downloads Control WS event")
}

func TestNativeBrowserFileSaveUsesProductionHostBridge(t *testing.T) {
	item := core.BrowserDownloadInfo{ID: uuid.NewString(), Name: "download.bin", State: "saved", Path: "Downloads/download.bin"}
	payload := bytes.Repeat([]byte{0, 255, 42}, 50000)
	rt, svc, _, workspace, _ := nativeRelayRPCFixture(t, "windows-11", []core.BrowserDownloadInfo{item}, payload)

	desktopDir := filepath.Join(rt.Profile(), "desktop-entry")
	if err := os.MkdirAll(desktopDir, 0700); err != nil {
		t.Fatal(err)
	}
	lock, err := core.OpenControllerLock(desktopDir, os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err = core.LockController(lock); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = core.UnlockController(lock) }()

	generation := "desktop-conn-1"
	router := newTestRouter(rt, svc, "session-secret")
	engine := gin.New()
	engine.POST("/api/launch", func(c *gin.Context) {
		c.JSON(http.StatusOK, core.LaunchResponse{URL: rt.Origin() + "/#launch-secret"})
	})
	engine.POST("/api/session", func(c *gin.Context) {
		c.SetCookie(core.SessionCookieName(rt.Origin()), "session-secret", 0, "/", "", false, true)
		c.JSON(http.StatusOK, map[string]bool{"ok": true})
	})
	engine.GET("/api/client/context", func(c *gin.Context) {
		c.JSON(http.StatusOK, core.ClientContext{
			DesktopGateway: true,
			Mode:           "local",
			ConnectionID:   generation,
		})
	})
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/launch" || r.URL.Path == "/api/session" || r.URL.Path == "/api/client/context" {
			engine.ServeHTTP(w, r)
			return
		}
		if r.Header.Get(core.ConnectionHeader) != generation {
			http.Error(w, "连接已失效", http.StatusConflict)
			return
		}
		router.ServeHTTP(w, r)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	endpoint, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(endpoint.Port())
	rt.setOrigin("http://localhost:" + endpoint.Port())
	if err = core.WritePrivate(filepath.Join(desktopDir, "control.json"), core.ControlFile{Port: port, Token: core.RandomToken(), PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	destination := filepath.Join(workspace, "chosen.bin")
	result, err := BrowserFileForConnection(filepath.Join(desktopDir, "config.json"), generation, "save", item.ID, destination)
	if err != nil || result.Path != destination {
		t.Fatalf("native bridge save: %#v %v", result, err)
	}
	for _, p := range []string{destination, filepath.Join(workspace, "Downloads", item.Name)} {
		got, err := os.ReadFile(p)
		if err != nil || !bytes.Equal(got, payload) {
			t.Errorf("save bytes mismatch: %v", err)
		}
	}
	receipt, err := core.ReadSavedDownload(rt.Profile(), item.ID)
	if err != nil || receipt.Path != destination {
		t.Fatal("native Save As did not replace the saved location")
	}
	if _, err = BrowserFileForConnection(filepath.Join(desktopDir, "config.json"), "old-connection", "save", item.ID, filepath.Join(workspace, "refused.bin")); err == nil {
		t.Fatal("old connection saved a download")
	}
}
