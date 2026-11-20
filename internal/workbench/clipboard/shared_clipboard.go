package clipboard

import (
	"bufio"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/clipboardfiles"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

func compressedClipboardCommand(script string) (string, error) {
	var compressed bytes.Buffer
	writer := zlib.NewWriter(&compressed)
	if _, err := io.WriteString(writer, script); err != nil {
		return "", err
	}
	if err := writer.Close(); err != nil {
		return "", err
	}
	// 移除载荷参数后，辅助脚本仍收到原有操作参数，stdin 也仍用于剪贴板协议。
	const bootstrap = `import base64,sys,zlib; exec(compile(zlib.decompress(base64.b64decode(sys.argv.pop(1))), '<ws-shared-clipboard>', 'exec'))`
	return "exec sudo -n /usr/bin/python3 -c " + shellescape.Quote(bootstrap) + " " +
		base64.StdEncoding.EncodeToString(compressed.Bytes()), nil
}

type clipboardPayload struct {
	Hello   *clipboardHello `json:"hello,omitempty"`
	Text    *string         `json:"text,omitempty"`
	PNG     string          `json:"png,omitempty"`
	Files   json.RawMessage `json:"files,omitempty"`
	Error   string          `json:"error,omitempty"`
	Source  string          `json:"source,omitempty"`
	Serial  int             `json:"serial,omitempty"`
	Ack     int             `json:"ack,omitempty"`
	Release []string        `json:"release,omitempty"`
}

type clipboardHello struct {
	Version     int      `json:"version"`
	OS          string   `json:"os"`
	Session     string   `json:"session"`
	Formats     []string `json:"formats"`
	Available   bool     `json:"available"`
	FileRelease bool     `json:"file_release,omitempty"`
}

type clipboardFileSelection struct {
	Paths []string
	User  string
	lease *clipboardFileLease
}

type clipboardFileLease struct {
	readers int
	retired bool
	release func()
}

// ClipboardUploadCommand builds a guest helper command configured to upload
// host files via the clipboard helper protocol on Windows or macOS guests.
func (s *Service) ClipboardUploadCommand(ctx context.Context) (*exec.Cmd, error) {
	cmd, _, err := s.clipboardCommand(ctx, "upload", clipboardFileSelection{})
	return cmd, err
}

// The profile chooses the transport. A guest file selection can never choose
// an executable, account, remote command or host path.
func (s *Service) clipboardCommand(ctx context.Context, operation string, selection clipboardFileSelection) (*exec.Cmd, string, error) {
	if s.deps.Runtime == nil {
		return nil, "", errors.New("运行环境不可用")
	}
	profile := s.deps.Runtime.Profile()
	win, err := guestos.LoadWindowsProfile(profile)
	if err != nil {
		return nil, "", err
	}
	mac := s.deps.Runtime.MacOSProfile()
	if win != nil {
		if mac != nil {
			return nil, "", errors.New("客机绑定冲突")
		}
		var args []string
		if operation == "export" {
			args = append(args, "--paths-stdin")
		}
		cmd, err := guestos.WindowsRelayCommand(ctx, profile, operation, args...)
		if err == nil && operation == "export" {
			data, _ := json.Marshal(selection.Paths)
			cmd.Stdin = bytes.NewReader(data)
		}
		return cmd, "guest", err
	}
	if s.deps.Guest == nil {
		return nil, "", errors.New("工作区命令执行器不可用")
	}
	if mac != nil {
		if operation != "stream" && operation != "import" && operation != "export" && operation != "upload" && operation != "request" {
			return nil, "", errors.New("剪贴板操作无效")
		}
		if operation == "export" && selection.User != "guest" {
			return nil, "", errors.New("剪贴板文件来源无效")
		}
		command := "exec '/Applications/Workspace Clipboard.app/Contents/MacOS/WsGuestClipboard' --client " + operation
		cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
		if operation == "export" {
			data, _ := json.Marshal(selection.Paths)
			cmd.Stdin = bytes.NewReader(data)
		}
		return cmd, "guest", nil
	}
	helper, err := s.deps.Guest.LinuxTemplate(cage.SharedClipboardHelper)
	if err != nil {
		return nil, "", err
	}
	command, err := compressedClipboardCommand(helper)
	if err != nil {
		return nil, "", err
	}
	switch operation {
	case "stream":
	case "import":
		s.mu.Lock()
		session := s.clipboardGuestSession
		s.mu.Unlock()
		command += " --import --session " + shellescape.Quote(session)
	case "export":
		if selection.User != "devuser" && selection.User != "webuser" {
			return nil, "", errors.New("剪贴板文件来源无效")
		}
		command += " --export-user " + selection.User + " --paths-stdin"
	default:
		return nil, "", errors.New("剪贴板操作无效")
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
	if operation == "export" {
		data, _ := json.Marshal(selection.Paths)
		cmd.Stdin = bytes.NewReader(data)
	}
	return cmd, "devuser", nil
}

func (s *Service) registerClipboardFiles(paths []string, user string) string {
	s.mu.Lock()
	if s.clipboardFiles == nil {
		s.clipboardFiles = map[string]clipboardFileSelection{}
	}
	for id, previous := range s.clipboardFiles {
		if previous.User == user && slices.Equal(previous.Paths, paths) {
			s.mu.Unlock()
			return id
		}
	}
	// These are transient selection references, never file contents or history.
	var releases []func()
	if len(s.clipboardFiles) >= 100 {
		releases = s.retireClipboardFilesLocked()
	}
	id := uuid.NewString()
	ownedPaths := append([]string(nil), paths...)
	lease := &clipboardFileLease{}
	if release := s.clipboardRelease; release != nil {
		lease.release = func() { release(ownedPaths) }
	}
	s.clipboardFiles[id] = clipboardFileSelection{Paths: ownedPaths, User: user, lease: lease}
	s.mu.Unlock()
	for _, release := range releases {
		release()
	}
	return id
}

func (s *Service) retireClipboardFilesLocked() []func() {
	var releases []func()
	for id, selection := range s.clipboardFiles {
		delete(s.clipboardFiles, id)
		if selection.lease != nil {
			selection.lease.retired = true
			if selection.lease.readers == 0 && selection.lease.release != nil {
				releases = append(releases, selection.lease.release)
			}
		}
	}
	return releases
}

func (s *Service) clearClipboardFiles() {
	s.mu.Lock()
	releases := s.retireClipboardFilesLocked()
	s.mu.Unlock()
	for _, release := range releases {
		release()
	}
}

func (s *Service) releaseClipboardFiles(id string) {
	s.mu.Lock()
	selection := s.clipboardFiles[id]
	delete(s.clipboardFiles, id)
	var release func()
	if selection.lease != nil {
		selection.lease.retired = true
		if selection.lease.readers == 0 {
			release = selection.lease.release
		}
	}
	s.mu.Unlock()
	if release != nil {
		release()
	}
}

func (s *Service) acquireClipboardFiles(id string) (clipboardFileSelection, func()) {
	s.mu.Lock()
	selection := s.clipboardFiles[id]
	if selection.lease != nil {
		selection.lease.readers++
	}
	s.mu.Unlock()
	return selection, func() {
		var release func()
		s.mu.Lock()
		if selection.lease != nil {
			selection.lease.readers--
			if selection.lease.retired && selection.lease.readers == 0 {
				release = selection.lease.release
			}
		}
		s.mu.Unlock()
		if release != nil {
			release()
		}
	}
}

func (s *Service) clipboardFileSelection(id string) clipboardFileSelection {
	s.mu.Lock()
	defer s.mu.Unlock()
	selection := s.clipboardFiles[id]
	selection.Paths = append([]string(nil), selection.Paths...)
	return selection
}

func (s *Service) sharedClipboard(c *gin.Context) {
	if s.deps.Runtime == nil {
		core.AbortError(c, http.StatusConflict, "剪贴板连接暂不可用")
		return
	}
	s.mu.Lock()
	available := s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing() && s.clipboardCancel == nil
	ctx, cancel := context.WithCancel(c.Request.Context())
	if available {
		s.clipboardCancel = cancel
	}
	s.mu.Unlock()
	if !available {
		cancel()
		core.AbortError(c, http.StatusConflict, "剪贴板连接暂不可用")
		return
	}
	defer func() {
		cancel()
		s.mu.Lock()
		s.clipboardCancel = nil
		s.clipboardRelease = nil
		s.mu.Unlock()
	}()

	// 以当前后端配套的辅助脚本启动连接，保留 stdin/stdout 传输剪贴板数据。
	cmd, source, err := s.clipboardCommand(ctx, "stream", clipboardFileSelection{})
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "剪贴板客机配置无效")
		return
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "剪贴板连接失败")
		return
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		core.AbortError(c, http.StatusBadGateway, "剪贴板连接失败")
		return
	}
	if err = cmd.Start(); err != nil {
		_ = in.Close()
		_ = out.Close()
		core.AbortError(c, http.StatusBadGateway, "剪贴板连接失败")
		return
	}
	defer func() {
		cancel()
		_ = in.Close()
		_ = out.Close()
		_ = cmd.Wait()
	}()

	c.Request = c.Request.WithContext(ctx)
	ws, err := core.UpgradeWebSocket(c, s.deps.Runtime.Origin(), false)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(core.ClipboardWireLimit)

	var writeMu sync.Mutex
	writeGuest := func(payload clipboardPayload) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		timeout := time.AfterFunc(8*time.Second, func() {
			cancel()
			_ = in.Close()
		})
		defer timeout.Stop()
		return json.NewEncoder(in).Encode(payload)
	}

	g, gctx := errgroup.WithContext(ctx)
	stop := context.AfterFunc(gctx, func() {
		_ = in.Close()
		_ = out.Close()
		_ = ws.Close()
	})
	defer func() {
		stop()
		cancel()
		_ = in.Close()
		_ = out.Close()
		_ = ws.Close()
		_ = g.Wait()
		s.clearClipboardFiles()
	}()

	g.Go(func() error {
		defer func() {
			cancel()
			_ = ws.Close()
		}()
		scanner := bufio.NewScanner(out)
		scanner.Buffer(make([]byte, 64<<10), core.ClipboardWireLimit)
		for scanner.Scan() {
			var payload clipboardPayload
			if json.Unmarshal(scanner.Bytes(), &payload) != nil {
				return errors.New("invalid clipboard payload from guest")
			}
			if payload.Hello != nil {
				hello := payload.Hello
				expectedOS := "linux"
				if source == "guest" {
					expectedOS = "windows"
					if s.deps.Runtime.MacOSProfile() != nil {
						expectedOS = "darwin"
					}
				}
				if hello.Version != 1 || hello.OS != expectedOS || len(hello.Session) == 0 || len(hello.Session) > 256 {
					s.logger.Warn("rejected clipboard hello", slog.String("os", hello.OS), slog.Int("version", hello.Version))
					return errors.New("invalid clipboard hello")
				}
				s.mu.Lock()
				changed := s.clipboardGuestSession != "" && s.clipboardGuestSession != hello.Session
				s.mu.Unlock()
				if changed {
					s.clearClipboardFiles()
				}
				s.mu.Lock()
				s.clipboardGuestSession = hello.Session
				if hello.FileRelease {
					s.clipboardRelease = func(paths []string) { _ = writeGuest(clipboardPayload{Release: paths}) }
				} else {
					s.clipboardRelease = nil
				}
				s.mu.Unlock()
			}
			if payload.Files != nil {
				var paths []string
				if json.Unmarshal(payload.Files, &paths) != nil || len(paths) == 0 || len(paths) > 100 {
					return errors.New("invalid clipboard files payload")
				}
				if payload.Source != source && !(source == "devuser" && payload.Source == "webuser") {
					return errors.New("clipboard file source mismatch")
				}
				payload.Files, _ = json.Marshal(s.registerClipboardFiles(paths, payload.Source))
				payload.Source = ""
			}
			_ = ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if writeErr := ws.WriteJSON(payload); writeErr != nil {
				return writeErr
			}
		}
		return scanner.Err()
	})

	for {
		var payload clipboardPayload
		if ws.ReadJSON(&payload) != nil {
			return
		}
		if payload.Release != nil {
			return
		}
		if payload.Files != nil {
			var id string
			if json.Unmarshal(payload.Files, &id) != nil {
				return
			}
			paths := s.clipboardFileSelection(id).Paths
			if len(paths) == 0 {
				return
			}
			payload.Files, _ = json.Marshal(paths)
		}
		if writeGuest(payload) != nil {
			return
		}
	}
}

func (s *Service) deleteClipboardFiles(c *gin.Context) {
	s.releaseClipboardFiles(c.Param("id"))
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) exportClipboardFiles(c *gin.Context) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "请先启动环境")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Minute)
	defer cancel()

	selection, release := s.acquireClipboardFiles(c.Param("id"))
	defer release()
	if len(selection.Paths) == 0 {
		core.AbortError(c, http.StatusNotFound, "剪贴板文件已过期，请重新复制")
		return
	}
	// Export with the copying application's permissions. A URI written by
	// a guest application cannot grant access to root-only files.
	cmd, _, err := s.clipboardCommand(ctx, "export", selection)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "读取剪贴板文件失败")
		return
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		core.AbortError(c, http.StatusBadGateway, "读取剪贴板文件失败")
		return
	}
	defer out.Close()

	h := c.Writer.Header()
	h.Set("Content-Type", "application/x-tar")
	h.Set("Trailer", "X-Cage-Clipboard-Status")
	_, copied := io.Copy(c.Writer, out)
	if copied != nil {
		cancel()
	}
	finished := cmd.Wait()
	status := "failed"
	if copied == nil && finished == nil {
		status = "ok"
	}
	h.Set("X-Cage-Clipboard-Status", status)
}

func (s *Service) importClipboardFiles(c *gin.Context) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "请先启动环境")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Minute)
	defer cancel()

	cmd, source, err := s.clipboardCommand(ctx, "import", clipboardFileSelection{})
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "传递剪贴板文件失败")
		return
	}
	cmd.Stdin = http.MaxBytesReader(c.Writer, c.Request.Body, 201<<30)
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		core.AbortError(c, http.StatusBadGateway, "传递剪贴板文件失败")
		return
	}
	data, err := io.ReadAll(io.LimitReader(out, 65537))
	_ = out.Close()
	finished := cmd.Wait()
	var result struct {
		Paths []string `json:"paths"`
	}
	if err != nil || finished != nil || len(data) > 65536 || json.Unmarshal(data, &result) != nil || len(result.Paths) == 0 {
		core.AbortError(c, http.StatusBadGateway, "传递剪贴板文件失败，请核对文件大小和名称")
		return
	}
	c.JSON(http.StatusOK, ClipboardFilesResponse{Files: s.registerClipboardFiles(result.Paths, source)})
}

// clipboardCopy reads only the new text produced by an explicit web copy.
// The UI sends the keys on its existing window input queue between both phases.
func (s *Service) clipboardCopy(c *gin.Context) {
	if s.deps.Runtime == nil || s.deps.Runtime.MacOSProfile() == nil {
		core.AbortError(c, http.StatusNotFound, "Not found")
		return
	}
	var request ClipboardCopyRequest
	if !core.ReadJSON(c, &request) {
		return
	}
	if (request.Phase != "prepare" && request.Phase != "read") ||
		(request.Phase == "read" && (request.Revision == nil || *request.Revision < 0 || len(request.Session) == 0 || len(request.Session) > 256)) {
		core.AbortError(c, http.StatusBadRequest, "剪贴板复制请求无效")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	cmd, _, err := s.clipboardCommand(ctx, "request", clipboardFileSelection{})
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "无法连接客机剪贴板")
		return
	}
	body, _ := json.Marshal(map[string]any{"operation": "copy-" + request.Phase, "revision": request.Revision, "session": request.Session})
	cmd.Stdin = bytes.NewReader(append(body, '\n'))
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		core.AbortError(c, http.StatusBadGateway, "无法连接客机剪贴板")
		return
	}
	data, readErr := io.ReadAll(io.LimitReader(out, core.ClipboardWireLimit+1))
	_ = out.Close()
	finished := cmd.Wait()
	var result ClipboardCopyResponse
	if readErr != nil || finished != nil || len(data) > core.ClipboardWireLimit || json.Unmarshal(data, &result) != nil || result.Error != "" ||
		len(result.Session) == 0 || (request.Phase == "read" && (result.Text == nil || len(*result.Text) > 2<<20 || result.Session != request.Session || result.Revision == *request.Revision)) {
		core.AbortError(c, http.StatusConflict, "未收到新的选中文本，请确认客机已解锁并重新复制")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

// WriteClipboardArchive streams a tar archive of paths to output.
func WriteClipboardArchive(output io.Writer, paths []string) error {
	return clipboardfiles.Write(output, paths)
}

// ReadClipboardArchive extracts an incoming clipboard tar archive into a temporary directory.
func ReadClipboardArchive(input io.Reader) ([]string, error) {
	return clipboardfiles.Read(input)
}

// ReceiveClipboardArchive caches an incoming HTTP tar response, draining the stream
// before checking the trailing X-Cage-Clipboard-Status header.
// A tar EOF only ends the archive, not the guest process. Drain the HTTP body
// before checking the producer's completion trailer or publishing local paths.
func ReceiveClipboardArchive(response *http.Response, cache clipboardfiles.CacheStore) (clipboardfiles.CachedSelection, error) {
	selection, err := cache.Read(response.Body)
	if err == nil {
		_, err = io.Copy(io.Discard, response.Body)
	}
	if err == nil && response.Trailer.Get("X-Cage-Clipboard-Status") != "ok" {
		err = errors.New("剪贴板文件传递中断，请重新复制")
	}
	if err != nil {
		if selection.ID != "" {
			_ = cache.Release(selection.ID)
		}
		return clipboardfiles.CachedSelection{}, err
	}
	return selection, nil
}

// ClipboardFilesForConnection relays clipboard tar archives or release calls from a native helper over the local controller IPC.
// Native helpers stream bytes directly, keeping host paths out of the WebView.
func ClipboardFilesForConnection(configPath, connectionID, operation string, args []string) (map[string]any, error) {
	cache, err := clipboardfiles.UserCacheStore()
	if err != nil {
		return nil, err
	}
	if operation == "cache" && len(args) == 1 {
		var request clipboardfiles.CacheRequest
		if json.Unmarshal([]byte(args[0]), &request) != nil {
			return nil, errors.New("剪贴板缓存请求无效")
		}
		return cache.Control(request)
	}
	client, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return nil, err
	}
	defer client.Close()
	entry, _ := url.Parse(client.Launch.URL)
	status, err := client.Call(http.MethodPost, "/api/session", map[string]string{"token": entry.Fragment}, nil)
	if err != nil || status != http.StatusOK {
		return nil, errors.New("无法连接剪贴板会话")
	}
	if _, err = client.BindConnection(connectionID); err != nil {
		return nil, err
	}
	client.Client.Timeout = 30 * time.Minute
	path := client.Origin + "/api/clipboard/files"
	var body io.Reader
	method := http.MethodPost
	if (operation == "receive" || operation == "release") && len(args) == 1 && core.IsValidBrowserFileID(args[0]) {
		path += "/" + args[0]
		method = http.MethodGet
		if operation == "release" {
			method = http.MethodDelete
			client.Client.Timeout = 5 * time.Second
		}
	} else if operation == "send" {
		reader, writer := io.Pipe()
		defer reader.Close()
		body = reader
		go func() { writer.CloseWithError(WriteClipboardArchive(writer, args)) }()
	} else {
		return nil, errors.New("剪贴板文件操作无效")
	}
	request, err := http.NewRequest(method, path, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Origin", client.Origin)
	request.Header.Set("Content-Type", "application/x-tar")
	response, err := client.Client.Do(request)
	if err != nil {
		return nil, errors.New("剪贴板文件传递中断，请重新复制")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, errors.New("剪贴板文件传递失败，请重新复制")
	}
	if method == http.MethodGet {
		selection, err := ReceiveClipboardArchive(response, cache)
		if err != nil {
			return nil, err
		}
		return map[string]any{"paths": selection.Paths, "cache_id": selection.ID}, nil
	}
	var result map[string]any
	err = json.NewDecoder(io.LimitReader(response.Body, 65537)).Decode(&result)
	return result, err
}
