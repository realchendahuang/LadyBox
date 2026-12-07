package browser

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) browserClient() *browserClient {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.browserControl == nil {
		s.browserControl = newBrowserClient(s.lifetimeContext(), s.logger)
		transport := s.browserControl.http.Transport.(*http.Transport)
		lifetime := s.browserControl.ctx
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return s.dialGuestBrowser(ctx, lifetime)
		}
	}
	return s.browserControl
}

// GuestAPI executes a guest browser API request using the current runtime credential token.
func (s *Service) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	token := ""
	if s.deps.Runtime != nil {
		token = s.deps.Runtime.GuestCredentials().Token
	}
	return s.GuestAPIWithToken(ctx, token, method, path, body)
}

// GuestAPIWithToken executes a browser API request with explicit bearer credentials,
// routing transparently to the host Electron browser when active.
func (s *Service) GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	s.handleLoginLoopbackHooks(ctx, path, body)
	client, resolvedToken, _ := s.activeClientAndToken(token)
	return client.request(ctx, resolvedToken, method, path, body)
}

// BrowserAction executes a validated browser controller command on the Linux guest.
func (s *Service) BrowserAction(ctx context.Context, action string, rawInput any) ([]byte, error) {
	var input *BrowserInput
	switch v := rawInput.(type) {
	case nil:
	case *BrowserInput:
		input = v
	case BrowserInput:
		copyVal := v
		input = &copyVal
	default:
		encoded, err := json.Marshal(rawInput)
		if err != nil {
			return nil, core.BrowserInputError{Err: err}
		}
		input = &BrowserInput{}
		if err := json.Unmarshal(encoded, input); err != nil {
			return nil, core.BrowserInputError{Err: err}
		}
	}
	return s.browserAction(ctx, action, input)
}

func (s *Service) browserAction(ctx context.Context, action string, input *BrowserInput) ([]byte, error) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return nil, errBrowserNotReady
	}
	token := s.deps.Runtime.GuestCredentials().Token
	method := http.MethodGet
	var body []byte
	if input != nil {
		method = http.MethodPost
		if action == "cookies" && (input.ID == "" ||
			(input.Mode != "list" && input.Mode != "details" && input.Mode != "delete" && input.Mode != "clear") ||
			(input.Scope != "site" && input.Scope != "all") || len(input.Query) > 800 || input.Page < 0 ||
			((input.Mode == "delete" || input.Mode == "details") && len(input.CookieKey) != 64)) {
			return nil, core.BrowserInputError{Err: errors.New("Cookie 操作或目标标签无效")}
		}
		if (action == "copy-context" || action == "copy" || action == "cut") && (input.ID == "" || !core.ValidInputToken(input.Context)) {
			return nil, core.BrowserInputError{Err: errors.New("复制操作或目标标签无效")}
		}
		if action == "resize" && !core.ValidDisplayDensity(input.Scale) {
			return nil, core.BrowserInputError{Err: errors.New("画面像素密度无效")}
		}
		if action == "wheel" {
			// Only the Linux guest's controller scrolls a page by a distance.
			if !validWheel(input) {
				return nil, core.BrowserInputError{Err: errors.New("滚动位置或距离无效")}
			}
			encoded, _ := json.Marshal(map[string]int{"x": input.X, "y": input.Y, "deltaX": input.DeltaX, "deltaY": input.DeltaY})
			return s.GuestAPIWithToken(ctx, token, method, "/wheel", encoded)
		}
		if action == "insert-text" && (input.ID == "" || input.Text == "" || len(input.Text) > 8192) {
			return nil, core.BrowserInputError{Err: errors.New("输入文字或目标标签无效")}
		}
		if action == "ime" {
			selectionLimit := 0
			for _, char := range input.Text {
				selectionLimit++
				if char > 0xffff {
					selectionLimit++
				}
			}
			validMode := input.Mode == "status" || input.Mode == "begin" || input.Mode == "update" || input.Mode == "commit" || input.Mode == "cancel"
			validTarget := input.Target == "browser" && input.ID != "" || input.Target == "desktop" && input.ID == "desktop"
			validSession := input.Mode == "status" || core.ValidInputToken(input.Session)
			if !validTarget || !validMode || !validSession || input.Mode == "begin" && !core.ValidInputToken(input.Context) || input.Sequence < 0 || len(input.Text) > 8192 || input.SelectionStart < 0 || input.SelectionEnd < input.SelectionStart || input.SelectionEnd > selectionLimit {
				return nil, core.BrowserInputError{Err: errors.New("输入法组合状态无效")}
			}
		}
		if action == "new" && input.URL == "" && s.deps.Preferences != nil {
			input.URL = s.deps.Preferences.BrowserHomeURL()
		}
		if action == "editor" || action == "editor-restart" {
			if !s.deps.Runtime.OpTryLock() {
				return nil, errBrowserBusy
			}
			defer s.deps.Runtime.OpUnlock()
			if s.deps.Runtime.IsClosing() {
				return nil, core.ErrJobsClosed
			}
			if s.deps.Projects == nil {
				return nil, core.BrowserInputError{Err: errors.New("项目管理服务不可用")}
			}
			workspace, err := s.deps.Projects.ConnectProject(input.Workspace, false)
			if err != nil {
				return nil, core.BrowserInputError{Err: err}
			}
			input.Workspace = s.deps.Projects.CLIWorkspace(workspace)
		}
		body, _ = json.Marshal(input)
	}
	data, err := s.GuestAPIWithToken(ctx, token, method, "/"+action, body)
	if err != nil {
		return nil, err
	}
	if action == "tabs" {
		data, err = s.BrowserStateForHost(data)
	}
	if len(data) > browserResponseLimit {
		return nil, errors.New("浏览器响应超出大小限制")
	}
	return data, err
}

// browserWheelLimit bounds a position and a scrolled distance, both in
// framebuffer pixels. The display itself is at most this wide and high.
const browserWheelLimit = 8192

func validWheel(input *BrowserInput) bool {
	within := func(value, low int) bool { return value >= low && value <= browserWheelLimit }
	return within(input.X, 0) && within(input.Y, 0) && within(input.DeltaX, -browserWheelLimit) &&
		within(input.DeltaY, -browserWheelLimit) && (input.DeltaX != 0 || input.DeltaY != 0)
}

func (s *Service) subscribeBrowser(ctx context.Context) (io.ReadCloser, error) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return nil, errBrowserNotReady
	}
	token := s.deps.Runtime.GuestCredentials().Token
	client, resolvedToken, _ := s.activeClientAndToken(token)
	return client.events(ctx, resolvedToken)
}
