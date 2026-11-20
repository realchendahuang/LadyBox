package browser

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) browser(c *gin.Context) {
	action := c.Param("action")
	if c.Request.Method == http.MethodGet {
		action = "tabs"
	}
	switch action {
	case "tabs", "split", "new", "activate", "close", "navigate", "back", "forward", "reload",
		"editor", "editor-restart", "download-retry", "upload-finish", "upload-cancel",
		"resize", "wheel", "insert-text", "copy-context", "copy", "cut",
		"cookies", "settings", "extensions", "internal-page", "info":
	default:
		core.AbortError(c, http.StatusNotFound, "Not found")
		return
	}
	var input *BrowserInput
	if c.Request.Method != http.MethodGet {
		input = &BrowserInput{}
		if !core.ReadJSON(c, input) {
			return
		}
	}
	data, err := s.browserAction(c.Request.Context(), action, input)
	if err != nil {
		status := http.StatusBadGateway
		var inputError core.BrowserInputError
		switch {
		case errors.Is(err, core.ErrJobsClosed):
			status = http.StatusServiceUnavailable
		case errors.Is(err, errBrowserNotReady), errors.Is(err, errBrowserBusy):
			status = http.StatusConflict
		case errors.As(err, &inputError):
			status = http.StatusBadRequest
		}
		core.AbortError(c, status, err.Error())
		return
	}
	c.Data(http.StatusOK, "application/json", data)
}

func (s *Service) remoteInput(c *gin.Context) {
	// The authenticated workbench endpoint shares browser transport with both
	// graphical sessions; it does not create another guest listener.
	var input BrowserInput
	if !core.ReadJSON(c, &input) {
		return
	}
	if s.deps.Runtime != nil && s.deps.Runtime.WindowsProfile() != nil && input.Target == "desktop" {
		if input.ID != "desktop" || len(input.Text) > 8192 {
			core.AbortError(c, http.StatusBadRequest, "输入目标或文字无效")
			return
		}
		if s.deps.Desktop == nil {
			core.AbortError(c, http.StatusBadGateway, "Windows 桌面控制器不可用")
			return
		}
		body, _ := json.Marshal(input)
		var value map[string]any
		_ = json.Unmarshal(body, &value)
		var output map[string]any
		ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
		defer cancel()
		request := s.deps.Desktop.WindowsDesktopRequest
		if input.Mode == "status" {
			// Caret polls only read the focused control.
			request = s.deps.Desktop.WindowsDesktopQuick
		}
		if err := request(ctx, "ime", value, &output); err != nil {
			core.AbortError(c, http.StatusBadGateway, err.Error())
			return
		}
		c.JSON(http.StatusOK, output)
		return
	}
	data, err := s.browserAction(c.Request.Context(), "ime", &input)
	if err != nil {
		status := http.StatusBadGateway
		var inputError core.BrowserInputError
		if errors.As(err, &inputError) {
			status = http.StatusBadRequest
		}
		if errors.Is(err, errBrowserNotReady) {
			status = http.StatusConflict
		}
		core.AbortError(c, status, err.Error())
		return
	}
	c.Data(http.StatusOK, "application/json", data)
}

func (s *Service) browserEvents(c *gin.Context) {
	body, err := s.subscribeBrowser(c.Request.Context())
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, errBrowserNotReady) {
			status = http.StatusConflict
		}
		core.AbortError(c, status, "Browser unavailable")
		return
	}
	defer body.Close()

	controller := http.NewResponseController(c.Writer)
	// The HTTP handler cancels blocked reads and writes with the service. A
	// write deadline also bounds delivery while a connected viewer is too slow.
	defer func() {
		if c.Request.Context().Err() == nil {
			_ = controller.SetWriteDeadline(time.Time{})
		}
	}()
	c.Header("Content-Type", "text/event-stream")
	c.Header("Connection", "keep-alive")
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if c.Request.Context().Err() != nil {
		return
	}
	if err := controller.Flush(); err != nil {
		return
	}
	_ = s.writeBrowserEvents(c.Request.Context(), c.Writer, body)
}
