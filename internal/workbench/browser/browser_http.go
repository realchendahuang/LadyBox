package browser

import (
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
	case "tabs", "split", "new", "activate", "close", "navigate", "back", "forward", "reload", "stop",
		"download-retry", "upload-finish", "upload-cancel",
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
	// The authenticated workbench endpoint shares browser transport with the
	// graphical session; it does not create another guest listener.
	var input BrowserInput
	if !core.ReadJSON(c, &input) {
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
