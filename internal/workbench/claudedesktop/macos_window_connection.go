package claudedesktop

import (
	"bufio"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func validMacOSWindowRequest(input core.MacOSWindowRequest) bool {
	switch input.Action {
	case "status", "launch", "stop", "request-screen", "request-input", "frame", "text", "key", "click", "scroll", "pointer", "ime", "input-reset":
	default:
		return false
	}
	if len(input.After) > 128 || len(input.Geometry) > 128 || input.Width < 0 || input.Width > 2560 || input.Height < 0 || input.Height > 1600 || input.Scale < 0 || input.Scale > 2 {
		return false
	}
	if len(input.Text) > 8192 || len(input.Key) > 64 || len(input.Code) > 64 {
		return false
	}
	if input.Action == "pointer" || input.Action == "ime" || (input.Action == "key" && input.Code != "") {
		if input.PID <= 0 || input.Window == 0 || input.Geometry == "" {
			return false
		}
	}
	if input.Action == "pointer" {
		if input.Phase != "down" && input.Phase != "move" && input.Phase != "up" {
			return false
		}
		if input.Buttons < 0 || input.Buttons > 7 || input.X == nil || input.Y == nil ||
			math.IsNaN(*input.X) || math.IsNaN(*input.Y) || *input.X < 0 || *input.X >= 1 || *input.Y < 0 || *input.Y >= 1 {
			return false
		}
		if input.Phase != "move" && (input.Button == nil || *input.Button < 0 || *input.Button > 2 || input.Clicks < 1 || input.Clicks > 3) {
			return false
		}
	}
	if input.Action == "key" && input.Code != "" && input.Down == nil {
		return false
	}
	if input.Action == "ime" {
		if input.Mode != "status" && input.Mode != "begin" && input.Mode != "update" && input.Mode != "commit" && input.Mode != "cancel" {
			return false
		}
		if input.Mode != "status" && (!core.ValidInputToken(input.Session) || input.Sequence < 0) {
			return false
		}
		if input.Mode == "begin" && !core.ValidInputToken(input.Context) {
			return false
		}
	}
	return (input.Width == 0 && input.Height == 0 && input.Scale == 0) ||
		(input.Action == "frame" && input.Width >= 320 && input.Height >= 240 && input.Scale >= 1)
}

func macOSWindowClientRequest(input core.MacOSWindowRequest, keepAlive, browser bool) core.MacOSWindowRequest {
	input.Project, input.Nonce = "", ""
	input.Phone, input.PhoneToken = nil, ""
	input.Transfer, input.Path, input.Error = "", "", ""
	input.IDs = nil
	input.Wait, input.Binary, input.KeepAlive = false, false, keepAlive
	if input.Action != "ime" {
		input.Sequence = 0
	}
	input.Surface = ""
	if browser {
		input.Surface = "browser"
		// Older guest helpers ignore unknown fields. A distinct action prevents
		// them from delivering browser input to Claude Desktop during an update.
		input.Action = "browser-" + input.Action
	}
	return input
}

// One authenticated WebSocket owns one ordinary-user SSH channel. Requests are
// ordered on that channel, including input and capture geometry changes.
func (s *Service) macOSWindowConnection(c *gin.Context) {
	if s.deps.Runtime.MacOSProfile() == nil {
		core.AbortError(c, http.StatusNotFound, "not found")
		return
	}
	ws, err := core.UpgradeWebSocket(c, s.deps.Runtime.Origin(), false)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 << 10)
	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()
	stop := context.AfterFunc(s.deps.Runtime.LifetimeContext(), func() { cancel(); ws.Close() })
	defer stop()
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", core.MacOSWindowSocketCommand)
	input, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	defer output.Close()
	if err = cmd.Start(); err != nil {
		return
	}
	defer func() { cancel(); input.Close(); output.Close(); _ = cmd.Wait() }()
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64<<10), 12<<20)
	metrics := newInputMetrics(s.recordInputMetrics)
	for {
		var message struct {
			ID      uint64                  `json:"id"`
			Request core.MacOSWindowRequest `json:"request"`
		}
		if err = ws.ReadJSON(&message); err != nil {
			return
		}
		if !validMacOSWindowRequest(message.Request) {
			return
		}
		browser := macOSBrowserWindowRoute(c.Request)
		if browser && s.deps.Browser != nil {
			// The visible browser view sends status and input on this channel.
			s.deps.Browser.NoteNativeBrowserUse()
		}
		message.Request = macOSWindowClientRequest(message.Request, true, browser)
		body, err := json.Marshal(message.Request)
		if err != nil || len(body) > 64<<10 {
			return
		}
		limit := 12 * time.Second
		if message.Request.Action == "launch" || message.Request.Action == "browser-launch" {
			limit = 55 * time.Second
		}
		timer := time.AfterFunc(limit, func() { cancel(); output.Close(); ws.Close() })
		requested := time.Now()
		_, err = input.Write(append(body, '\n'))
		if err != nil || !scanner.Scan() {
			timer.Stop()
			return
		}
		timer.Stop()
		metrics.observe(message.Request.Action, time.Since(requested))
		data := append(json.RawMessage(nil), scanner.Bytes()...)
		if !json.Valid(data) {
			return
		}
		_ = ws.SetWriteDeadline(time.Now().Add(12 * time.Second))
		if ws.WriteJSON(struct {
			ID     uint64          `json:"id"`
			Result json.RawMessage `json:"result"`
		}{message.ID, data}) != nil {
			return
		}
	}
}
