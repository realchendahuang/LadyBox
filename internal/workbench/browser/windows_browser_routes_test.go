package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestWindowsBrowserImagePasteUsesBoundedNativePNGChunks(t *testing.T) {
	env := newTestEnv(t)
	env.rt.mu.Lock()
	env.rt.winProfile = &guestos.WindowsProfile{}
	env.rt.ready = true
	env.rt.mu.Unlock()
	env.setWindowsBrowserControl(fixtureWindowsBrowserClient(t))

	img := image.NewRGBA(image.Rect(0, 0, 512, 512))
	var state uint32 = 0x7450133
	for y := 0; y < 512; y++ {
		for x := 0; x < 512; x++ {
			state = state*1664525 + 1013904223
			img.SetRGBA(x, y, color.RGBA{byte(state), byte(state >> 8), byte(state >> 16), 255})
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	if data.Len() < 128<<10 {
		t.Fatal("PNG fixture did not exercise bounded relay chunks")
	}
	body, _ := json.Marshal(map[string]any{"target": "browser", "id": strings.Repeat("a", 32), "png": base64.StdEncoding.EncodeToString(data.Bytes())})
	if _, err := env.svc.GuestAPI(context.Background(), http.MethodPost, "/paste-image", body); err != nil {
		t.Fatal("Windows PNG seam failed", err)
	}
	env.svc.mu.Lock()
	linuxClient := env.svc.browserControl
	env.svc.mu.Unlock()
	if linuxClient != nil {
		t.Fatal("PNG used Linux transport")
	}
	bad, _ := json.Marshal(map[string]any{"target": "browser", "id": strings.Repeat("a", 32), "png": "not png"})
	if _, err := env.svc.GuestAPI(context.Background(), http.MethodPost, "/paste-image", bad); err == nil {
		t.Fatal("invalid PNG accepted")
	}
}

func TestNativeBrowserTextPastePreservesTwoMiBAndRequiresValidTransfer(t *testing.T) {
	env := newTestEnv(t)
	env.rt.mu.Lock()
	env.rt.winProfile = &guestos.WindowsProfile{}
	env.rt.ready = true
	env.rt.mu.Unlock()
	env.setWindowsBrowserControl(fixtureWindowsBrowserClient(t))

	id := strings.Repeat("a", 32)
	text := strings.Repeat("中", (2<<20)/3) + "ab"
	if len(text) != 2<<20 {
		t.Fatal("fixture is not at the UTF-8 byte limit")
	}
	reply, err := env.svc.NativeBrowserRequest(context.Background(), http.MethodPost, "/paste-start", map[string]any{"id": id, "length": len(text), "mime": "text/plain"})
	if err != nil {
		t.Fatalf("paste-start failed: %v", err)
	}
	var binding struct {
		Transfer string `json:"transfer"`
	}
	if json.Unmarshal(reply, &binding) != nil || !core.ValidInputToken(binding.Transfer) {
		t.Fatalf("clipboard preparation failed: %s", reply)
	}
	if _, err := env.svc.NativeBrowserPasteData(context.Background(), id, []byte(text), binding.Transfer, "text/plain"); err != nil {
		t.Fatalf("bounded text paste failed: %v", err)
	}
	if _, err := env.svc.NativeBrowserPasteData(context.Background(), id, []byte(text+"c"), binding.Transfer, "text/plain"); err == nil {
		t.Fatal("oversized text was accepted")
	}
}

func TestNativeBrowserClipboardHTTPReadsBoundPNGAndLargeText(t *testing.T) {
	env := newTestEnv(t)
	env.rt.mu.Lock()
	env.rt.macProfile = &guestos.MacOSProfile{}
	env.rt.ready = true
	env.rt.mu.Unlock()
	env.setWindowsBrowserControl(fixtureWindowsBrowserClient(t))

	for _, id := range []string{"11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"} {
		input := BrowserClipboardInput{ID: id, Tab: strings.Repeat("a", 32), Context: strings.Repeat("b", 32), Document: strings.Repeat("c", 32)}
		body, _ := json.Marshal(input)
		response := env.trustedRequest(http.MethodPost, "/api/browser/clipboard", body)
		var result map[string]string
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatalf("clipboard reference failed: %d %s", response.Code, response.Body.String())
		}
		if strings.HasPrefix(id, "11111111") {
			if result["png"] != testPNG(t) {
				t.Fatal("PNG reference changed its bytes")
			}
		} else if result["text"] != strings.Repeat("中", (2<<20)/3)+"ab" {
			t.Fatal("large UTF-8 clipboard text changed")
		}
		input.Context = strings.Repeat("d", 32)
		body, _ = json.Marshal(input)
		if response := env.trustedRequest(http.MethodPost, "/api/browser/clipboard", body); response.Code == http.StatusOK {
			t.Fatal("superseded copy context was accepted")
		}
		input.Context = ""
		body, _ = json.Marshal(input)
		if response := env.trustedRequest(http.MethodPost, "/api/browser/clipboard", body); response.Code != http.StatusBadRequest {
			t.Fatal("unbound copy reference was accepted")
		}
	}
	env.svc.mu.Lock()
	linuxClient := env.svc.browserControl
	env.svc.mu.Unlock()
	if linuxClient != nil {
		t.Fatal("private clipboard used Linux transport")
	}
}

func TestWindowsBrowserExtensionHTTPUsesNativeChunkedPreview(t *testing.T) {
	env := newTestEnv(t)
	env.rt.mu.Lock()
	env.rt.winProfile = &guestos.WindowsProfile{}
	env.rt.ready = true
	env.rt.mu.Unlock()
	env.setWindowsBrowserControl(fixtureWindowsBrowserClient(t))

	body := bytes.Repeat([]byte{0xab}, 131089)
	w := env.trustedRequest(http.MethodPost, "/api/browser/extensions/upload", body)
	var preview struct {
		Session string `json:"session"`
		Size    int    `json:"size"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || !core.IsValidBrowserFileID(preview.Session) || preview.Size != len(body) {
		t.Fatal("Windows extension upload did not return its preview", w.Code)
	}
	env.svc.mu.Lock()
	linuxClient := env.svc.browserControl
	env.svc.mu.Unlock()
	if linuxClient != nil {
		t.Fatal("Windows extension upload created the Linux browser transport")
	}
}

func TestWindowsClientBrowserExtensionRouteBoundary(t *testing.T) {
	for _, path := range []string{"/api/vault", "/api/vault/export", "/api/vault/browser", "/api/vault/browser/extra", "/api/account", "/api/account/unlock"} {
		if core.WindowsWorkbenchRoute(path) {
			t.Fatalf("removed account/vault route admitted: %s", path)
		}
	}
	if !core.WindowsWorkbenchRoute("/api/client/browser-extensions") || core.WindowsWorkbenchRoute("/api/client/browser-extensions/extra") {
		t.Fatal("host extension import route boundary changed")
	}
}
