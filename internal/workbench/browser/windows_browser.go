package browser

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

func (s *Service) nativeBrowserClient() *WindowsBrowserClient {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.windowsBrowserControl == nil {
		if s.deps.Runtime != nil && s.deps.Runtime.MacOSProfile() != nil {
			ctx, cancel := context.WithCancel(s.lifetimeContext())
			s.windowsBrowserControl = &WindowsBrowserClient{
				ctx:         ctx,
				cancel:      cancel,
				ownsBrowser: true,
				logger:      s.logger,
				start: func(ctx context.Context) (*exec.Cmd, error) {
					if s.deps.Guest == nil {
						return nil, errors.New("工作区命令执行器不可用")
					}
					const base = guestos.MacOSBrowserTools + "/"
					// Older guests launch their headless browser even on a tabs/health poll.
					const command = "test -f " + base + "controller/macos-browser-window.mjs || exit 78; exec " +
						base + "editor/lib/node " + base + "controller/macos-native-browser.mjs"
					return s.deps.Guest.MacOSSSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command), nil
				},
			}
		} else {
			profile := ""
			if s.deps.Runtime != nil {
				profile = s.deps.Runtime.Profile()
			}
			s.windowsBrowserControl = NewWindowsBrowserClient(s.lifetimeContext(), profile)
			s.windowsBrowserControl.logger = s.logger
		}
	}
	return s.windowsBrowserControl
}

// CloseWindowsBrowser terminates and clears the cached native guest browser client.
func (s *Service) CloseWindowsBrowser() {
	s.mu.Lock()
	browser := s.windowsBrowserControl
	s.windowsBrowserControl = nil
	s.mu.Unlock()
	if browser != nil {
		browser.Close()
	}
}

func (s *Service) nativeBrowserAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	if method == http.MethodPost && path == "/paste-image" {
		var input struct {
			ID       string `json:"id"`
			PNG      string `json:"png"`
			Transfer string `json:"transfer"`
		}
		if json.Unmarshal(body, &input) != nil {
			return nil, core.BrowserInputError{Err: errors.New("图片粘贴请求无效")}
		}
		data, err := core.DecodeInputImage(input.PNG)
		if err != nil {
			return nil, core.BrowserInputError{Err: err}
		}
		return s.nativeBrowserClient().PasteImage(ctx, input.ID, data, input.Transfer)
	}
	var input any
	if len(body) != 0 && json.Unmarshal(body, &input) != nil {
		return nil, core.BrowserInputError{Err: errors.New("浏览器请求无效")}
	}
	return s.nativeBrowserClient().Request(ctx, method, path, input)
}

func (s *Service) browserClipboard(c *gin.Context) {
	var input BrowserClipboardInput
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.IsValidBrowserFileID(input.ID) || !core.ValidInputToken(input.Tab) || !core.ValidInputToken(input.Context) || !core.ValidInputToken(input.Document) {
		core.AbortError(c, http.StatusBadRequest, "复制内容或网页上下文无效")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	if s.deps.Runtime.MacOSProfile() == nil {
		core.AbortError(c, http.StatusNotImplemented, "当前客机使用系统共享剪贴板")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
	defer cancel()
	reader, size, mimeType, err := s.nativeBrowserClient().DownloadClipboard(ctx, input)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, err.Error())
		return
	}
	defer reader.Close()
	limit := int64(core.MaxImageBytes)
	if mimeType == "text/plain" {
		limit = 2 << 20
	}
	if (mimeType != "image/png" && mimeType != "text/plain") || size > limit {
		core.AbortError(c, http.StatusBadGateway, "客机复制内容的类型或大小无效")
		return
	}
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil || int64(len(data)) != size {
		core.AbortError(c, http.StatusBadGateway, "复制内容未完整收到，请重新复制")
		return
	}
	if mimeType == "text/plain" {
		if !utf8.Valid(data) {
			core.AbortError(c, http.StatusBadGateway, "复制文字的编码无效")
			return
		}
		c.JSON(http.StatusOK, map[string]string{"text": string(data)})
		return
	}
	if _, err := core.ValidateInputImage(data); err != nil {
		core.AbortError(c, http.StatusBadGateway, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]string{"png": base64.StdEncoding.EncodeToString(data)})
}

const (
	nativeBrowserEventPoll     = 300 * time.Millisecond
	nativeBrowserEventIdlePoll = 1200 * time.Millisecond
	nativeBrowserEventActive   = 10 * time.Second
)

// nativeBrowserEventDelay is the wait before the next event poll. Copies and
// tab changes follow a viewer's input or a page that is still changing; with
// neither, each poll only makes the guest answer that nothing happened.
func nativeBrowserEventDelay(now, used, changed time.Time) time.Duration {
	if now.Sub(used) < nativeBrowserEventActive || now.Sub(changed) < nativeBrowserEventActive {
		return nativeBrowserEventPoll
	}
	return nativeBrowserEventIdlePoll
}

func (s *Service) subscribeNativeBrowser(parent context.Context) io.ReadCloser {
	ctx, cancel := context.WithCancel(parent)
	reader, writer := io.Pipe()
	go func() {
		defer writer.Close()
		defer cancel()
		timer := time.NewTimer(nativeBrowserEventPoll)
		defer timer.Stop()
		changed := time.Now()
		var previous string
		var latest json.RawMessage
		var sequence uint64
		var downloadRevision uint64
		for {
			body, _ := json.Marshal(map[string]any{"after": sequence, "onlyChanges": true})
			data, err := s.nativeBrowserAPI(ctx, http.MethodGet, "/events", body)
			if err != nil {
				_ = writer.CloseWithError(err)
				return
			}
			var update struct {
				Sequence uint64          `json:"sequence"`
				State    json.RawMessage `json:"state"`
				Events   []struct {
					Sequence uint64          `json:"sequence"`
					Type     string          `json:"type"`
					Value    json.RawMessage `json:"value"`
				} `json:"events"`
			}
			if err = json.Unmarshal(data, &update); err != nil {
				_ = writer.CloseWithError(err)
				return
			}
			if update.Sequence < sequence {
				// A restarted guest service has a new event sequence. Read its
				// retained events before advancing this subscription's cursor.
				sequence, previous, latest = 0, "", nil
				continue
			}
			for _, event := range update.Events {
				if event.Sequence <= sequence || event.Sequence > update.Sequence {
					continue
				}
				changed = time.Now()
				switch event.Type {
				case "clipboard", "native-clipboard", "copy-expired":
					if len(event.Value) == 0 {
						continue
					}
					if _, err = fmt.Fprintf(writer, "id: %d\nevent: %s\ndata: %s\n\n", event.Sequence, event.Type, event.Value); err != nil {
						return
					}
				}
			}
			sequence = update.Sequence
			if len(update.State) != 0 {
				latest = update.State
			}
			var revision uint64
			if s.deps.Files != nil {
				revision = s.deps.Files.NativeDownloadRevision()
			}
			// Host copies finish independently of browser events. Re-emit the
			// current guest snapshot so the common mapper publishes that result.
			if len(latest) != 0 && (string(latest) != previous || revision != downloadRevision) {
				if _, err = writer.Write(append(append([]byte("data: "), latest...), '\n', '\n')); err != nil {
					return
				}
				previous, downloadRevision = string(latest), revision
				changed = time.Now()
			}
			timer.Reset(nativeBrowserEventDelay(time.Now(), time.Unix(0, s.nativeBrowserUsed.Load()), changed))
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
		}
	}()
	return &windowsBrowserEventStream{ReadCloser: reader, cancel: cancel}
}

type windowsBrowserEventStream struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (s *windowsBrowserEventStream) Close() error { s.cancel(); return s.ReadCloser.Close() }

// NativeBrowserFile relays upload or download binary streams for macOS/Windows native browsers.
func (s *Service) NativeBrowserFile(c *gin.Context, method, path string, body io.Reader) {
	request, err := url.Parse(path)
	if err != nil {
		core.AbortError(c, http.StatusBadRequest, "浏览器文件操作无效")
		return
	}
	query := request.Query()
	if method == http.MethodPost && request.Path == "/upload-file" {
		result, err := s.nativeBrowserClient().Upload(c.Request.Context(), query.Get("id"), query.Get("name"), body, c.Request.ContentLength)
		if err != nil {
			core.AbortError(c, http.StatusBadGateway, err.Error())
			return
		}
		c.Data(http.StatusOK, "application/json", result)
		return
	}
	if method == http.MethodGet && request.Path == "/download-file" {
		reader, size, _, err := s.nativeBrowserClient().Download(c.Request.Context(), query.Get("id"))
		if err != nil {
			core.AbortError(c, http.StatusBadGateway, err.Error())
			return
		}
		defer reader.Close()
		if size < 0 {
			core.AbortError(c, http.StatusBadGateway, "文件大小无效")
			return
		}
		c.Header("Content-Type", "application/octet-stream")
		c.Header("Content-Length", fmt.Sprint(size))
		c.Status(http.StatusOK)
		_, _ = io.Copy(c.Writer, reader)
		return
	}
	core.AbortError(c, http.StatusNotImplemented, "Windows 浏览器文件操作尚未接通")
}

// NativeBrowserVNC streams an RFB framebuffer session over WebSocket for a macOS or Windows guest browser.
func (s *Service) NativeBrowserVNC(c *gin.Context) {
	if s.deps.Display == nil || s.deps.Desktop == nil || s.deps.Runtime == nil {
		core.AbortError(c, http.StatusConflict, "原生浏览器显示尚未连接")
		return
	}
	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()

	var client *WindowsBrowserClient
	release := func() {}
	isMacOS := s.deps.Runtime.MacOSProfile() != nil
	// Whether this viewer's guest connection is its own, so that ending it
	// releases only this viewer's held input.
	ownConnection := !isMacOS
	if isMacOS {
		client = s.nativeBrowserClient()
	} else {
		client = NewWindowsBrowserClient(ctx, s.deps.Runtime.Profile())
		client.logger = s.logger
		release = client.Close
	}
	defer func() { release() }()

	var current core.WindowsWindowFrame
	inputSuspended := false
	request := func(input map[string]any, output any) error {
		var data []byte
		var err error
		s.NoteNativeBrowserUse()
		switch input["action"] {
		case "frame":
			if inputSuspended {
				delete(input, "after") // Require a fresh proof before accepting input.
			}
			data, err = requestBrowserFrame(ctx, client.Request, input)
			if err == nil {
				var next core.WindowsWindowFrame
				if err = json.Unmarshal(data, &next); err == nil {
					if !next.Unchanged {
						current = next
						inputSuspended = false
					}
					*output.(*core.WindowsWindowFrame) = next
				}
			}
			return err
		case "pointer", "key":
			if inputSuspended {
				return nil // Drop queued events bound to the rejected old frame.
			}
			input["kind"] = input["action"]
			delete(input, "action")
			keyboard := ""
			if s.deps.Preferences != nil {
				keyboard = s.deps.Preferences.GetPreferences().Keyboard
			}
			if input["kind"] == "key" && s.deps.Runtime.WindowsProfile() != nil {
				if key, ok := input["keysym"].(uint32); ok {
					input["keysym"] = s.deps.Desktop.WindowsGuestKeysym(key, keyboard)
				}
			}
			// An older macOS guest runs its browser on the shared connection.
			// Ending that one would close the browser, so the display
			// reconnects there as before.
			var releaseInput func()
			if ownConnection {
				releaseInput = func() {
					inputSuspended = true
					client.ReleaseViewerInput()
				}
			}
			data, err = recoverBrowserInputFocus(ctx, client.Request, input, releaseInput)
		case "text":
			if inputSuspended {
				return nil
			}
			data, err = client.Request(ctx, http.MethodPost, "/insert-text", map[string]any{
				"id":       current.ID,
				"document": current.Document,
				"text":     input["text"],
			})
		default:
			return errors.New("浏览器画面操作无效")
		}
		if err != nil {
			return err
		}
		if output != nil {
			return json.Unmarshal(data, output)
		}
		return nil
	}
	if err := request(map[string]any{"action": "frame"}, &current); err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	if isMacOS {
		owner := client
		client, release = owner.Viewer(ctx)
		ownConnection = client != owner
		if client != owner {
			if err := request(map[string]any{"action": "frame"}, &current); err != nil {
				core.AbortError(c, http.StatusConflict, err.Error())
				return
			}
		}
	}

	local, remote := net.Pipe()
	defer local.Close()

	g, _ := errgroup.WithContext(ctx)
	g.Go(func() error {
		defer remote.Close()
		err := s.deps.Desktop.ServeWindowRFB(remote, current, request)
		if err != nil && ctx.Err() == nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrClosedPipe) && !errors.Is(err, net.ErrClosed) {
			s.logger.Warn("native browser RFB stopped",
				slog.String("source", "native-browser-display"),
				slog.Any("error", err),
			)
		}
		return nil
	})

	s.deps.Display.StreamVNC(c, local, local, func() {
		cancel()
		_ = local.Close()
		_ = remote.Close()
		release()
	})
	_ = g.Wait()
}

// Focus rejection is not a broken display. Drop the rejected event rather than
// replaying it: a key or click may already have been partially delivered. A
// host blur also releases keys, so recovery must never steal focus in response.
// The guest's foreground-window and input-target validation stay unchanged.
// Without a way to release this viewer's input the rejection stays an error.
func recoverBrowserInputFocus(ctx context.Context, request func(context.Context, string, string, any) ([]byte, error), input map[string]any, release func()) ([]byte, error) {
	data, err := request(ctx, http.MethodPost, "/input", input)
	var failure WindowsBrowserFailure
	if release == nil || !errors.As(err, &failure) {
		return data, err
	}
	switch failure.Code {
	case "browser_focus_required", "browser_window_unavailable", "browser_target_changed", "target_changed":
	default:
		return data, err
	}
	// End this viewer's input lease so a rejected key-up cannot leave a held
	// key behind. The persistent guest browser survives; the next frame opens
	// a fresh authenticated relay without interrupting the host display socket.
	release()
	return nil, nil
}

// A window can move between the guest's before/after capture checks. Retry
// only that read, never an input event. Every attempt still runs the guest's
// full identity/session validation; persistent transitions remain an error.
func requestBrowserFrame(ctx context.Context, request func(context.Context, string, string, any) ([]byte, error), input map[string]any) ([]byte, error) {
	for attempt := 0; ; attempt++ {
		data, err := request(ctx, http.MethodGet, "/frame", input)
		var failure WindowsBrowserFailure
		if attempt >= 5 || !errors.As(err, &failure) || !core.TransientWindowFrame(failure.Code) {
			return data, err
		}
		timer := time.NewTimer(80 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
