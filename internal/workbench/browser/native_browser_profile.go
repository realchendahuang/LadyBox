package browser

import (
	"context"
	"net/http"

	"github.com/sylvinus/agent-vm/internal/guestprofile"
)

// SyncNativeProfile pushes window geometry and hardware fingerprint settings to
// the native guest browser controller.
func (s *Service) SyncNativeProfile(ctx context.Context) error {
	if s.deps.Runtime == nil {
		return nil
	}
	p, err := guestprofile.Load(s.deps.Runtime.Profile())
	if err != nil || p == nil {
		return err
	}
	input := map[string]any{
		"browser_width":  p.BrowserWidth,
		"browser_height": p.BrowserHeight,
		"webgl":          p.WebGL,
		"canvas":         p.Canvas,
	}
	if p.GraphicsBackend != "" {
		input["graphics_backend"] = p.GraphicsBackend
	}
	_, err = s.nativeBrowserClient().Request(ctx, http.MethodPost, "/profile", input)
	return err
}
