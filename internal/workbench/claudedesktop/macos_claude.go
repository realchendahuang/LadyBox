package claudedesktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func macOSBrowserWindowRoute(r *http.Request) bool {
	return strings.HasPrefix(r.URL.Path, "/api/macos-browser/")
}

func (s *Service) macOSClaudeWindow(c *gin.Context) {
	if s.deps.Runtime.MacOSProfile() == nil {
		core.AbortError(c, http.StatusNotFound, "not found")
		return
	}
	var input core.MacOSWindowRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !validMacOSWindowRequest(input) {
		core.AbortError(c, http.StatusBadRequest, "客机窗口操作或尺寸无效")
		return
	}
	s.MacOSWindowRPC(c, macOSWindowClientRequest(input, false, macOSBrowserWindowRoute(c.Request)))
}

var (
	errMacWindowInput   = errors.New("单次窗口输入过长")
	errMacWindowConnect = errors.New("无法连接虚拟 Mac")
)

// MacOSWindowRPC dispatches a single macOS guest window RPC and writes the raw JSON reply.
func (s *Service) MacOSWindowRPC(c *gin.Context, input core.MacOSWindowRequest) {
	var reply []byte
	var err error
	if input.Action == "status" {
		reply, err = s.statusCache.read(c.Request.Context(), s.deps.Runtime.LifetimeContext(), func(ctx context.Context) ([]byte, error) {
			return s.MacOSWindowQuick(ctx, input)
		})
	} else {
		// Input and capture retain their own live guest ownership validation.
		if input.Action == "launch" {
			s.InvalidateDesktopStatus()
			defer s.InvalidateDesktopStatus()
		}
		reply, err = s.MacOSWindowCall(c.Request.Context(), input)
	}
	if err != nil {
		code := http.StatusServiceUnavailable
		if errors.Is(err, errMacWindowInput) {
			code = http.StatusBadRequest
		}
		if errors.Is(err, errMacWindowConnect) {
			code = http.StatusBadGateway
		}
		core.AbortError(c, code, err.Error())
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Data(http.StatusOK, "application/json", reply)
}

// MacOSWindowCall executes a one-shot macOS guest window RPC over SSH.
func (s *Service) MacOSWindowCall(parent context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	body, err := json.Marshal(input)
	limit := 8000
	if strings.HasPrefix(input.Action, "phone-") || input.Action == "text" || input.Action == "ime" || input.Action == "browser-text" || input.Action == "browser-ime" {
		// An 8 KiB UTF-8 message can expand sixfold when JSON escapes controls.
		limit = 64 << 10
	}
	if err != nil || len(body) > limit {
		return nil, errMacWindowInput
	}

	timeout := 12 * time.Second
	socketWait := "9"
	if input.Action == "launch" || input.Action == "browser-launch" || input.Action == "phone-open" {
		// On a cold guest disk macOS verifies the signed Electron bundle
		// before LaunchServices reports success.
		timeout = 55 * time.Second
		socketWait = "50"
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	command := `exec /usr/bin/nc -w ` + socketWait + ` -U "$HOME/Library/Caches/local.ws.GuestClaudeWindow/window.sock"`
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
	cmd.Stdin = bytes.NewReader(append(body, '\n'))
	reader, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		return nil, errMacWindowConnect
	}
	// The agent returns one PNG (base64) or a small JSON status. Do not relay
	// partial replies or log input, frame data, or guest application contents.
	const maxReply = 12 << 20
	reply, readErr := io.ReadAll(io.LimitReader(reader, maxReply+1))
	if readErr != nil || len(reply) > maxReply {
		cancel()
	}
	waitErr := cmd.Wait()
	if readErr != nil || waitErr != nil || len(reply) > maxReply || !json.Valid(reply) {
		return nil, errors.New("请先登录虚拟 Mac 的普通账户，并完成 Apple 设置助理。")
	}
	return reply, nil
}
