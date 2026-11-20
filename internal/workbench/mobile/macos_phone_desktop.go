package mobile

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image/jpeg"
	"net/http"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// macOSPhoneDesktop uses a host-generated phone token on the private signed GUI agent.
// Ordinary desktop window endpoints cannot submit these phone surface actions.
func (s *Service) macOSPhoneDesktop(ctx context.Context, token, op string, input core.PhoneSurfaceInput) ([]byte, int, error) {
	if token == "" || s.deps.Desktop == nil {
		return nil, http.StatusGone, nil
	}
	out, err := s.deps.Desktop.MacOSWindowCall(ctx, core.MacOSWindowRequest{
		Action:     "phone-" + op,
		Phone:      &input,
		PhoneToken: token,
	})
	if err != nil {
		return nil, http.StatusBadGateway, err
	}
	body, status := macOSPhoneDesktopReply(out, op, input.ID)
	return body, status, nil
}

func macOSPhoneDesktopReply(out []byte, op, id string) ([]byte, int) {
	limit := 4096
	if op == "frame" {
		limit = 3 << 20
	}
	var reply struct {
		Error         string  `json:"error"`
		ID            string  `json:"id"`
		Document      string  `json:"document"`
		Image         string  `json:"image"`
		Width         int     `json:"width"`
		Height        int     `json:"height"`
		ContentWidth  float64 `json:"content_width"`
		ContentHeight float64 `json:"content_height"`
	}
	if len(out) > limit || json.Unmarshal(out, &reply) != nil {
		return nil, http.StatusBadGateway
	}
	if reply.Error != "" {
		status := http.StatusBadGateway
		switch reply.Error {
		case "phone_session_ended", "gui_session_changed", "requires_gui_login":
			status = http.StatusGone
		case "window_changed", "phone_document_changed", "phone_focus_changed", "not_running", "no_visible_window":
			status = http.StatusConflict
		case "screen_recording_permission", "accessibility_permission":
			status = http.StatusForbidden
		case "invalid_input":
			status = http.StatusBadRequest
		case "not_installed":
			status = http.StatusNotImplemented
		}
		return nil, status
	}
	if reply.ID != id {
		return nil, http.StatusBadGateway
	}
	if op == "frame" {
		if reply.Document == "" || len(reply.Document) > 128 || reply.Width < 240 || reply.Width > 1440 || reply.Height < 160 || reply.Height > 1600 {
			return nil, http.StatusBadGateway
		}
		if reply.ContentWidth <= 0 || reply.ContentWidth > 2560 || reply.ContentHeight <= 0 || reply.ContentHeight > 1600 {
			return nil, http.StatusBadGateway
		}
		imageData, err := base64.StdEncoding.DecodeString(reply.Image)
		if err != nil {
			return nil, http.StatusBadGateway
		}
		config, err := jpeg.DecodeConfig(bytes.NewReader(imageData))
		if err != nil || config.Width < 1 || config.Height < 1 || config.Width > 5120 || config.Height > 3200 {
			return nil, http.StatusBadGateway
		}
	}
	return out, http.StatusOK
}
