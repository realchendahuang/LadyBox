package display

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestAudioBoundary(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.setOrigin("http://127.0.0.1:8080")
	svc := New(Deps{Runtime: rt})
	handler := newTestRouter(rt, svc, "session-secret")

	r := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/audio", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatal("audio allowed without session", w.Code)
	}

	r = httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/audio", nil)
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Origin", "https://other.example")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatal("cross-origin audio allowed", w.Code)
	}
}

func TestAudioStreamsWholeFramesAndClosesOnCancellation(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	finished := make(chan struct{})
	engine := gin.New()
	engine.GET("/", func(c *gin.Context) {
		defer close(finished)
		c.Request = c.Request.WithContext(ctx)
		svc.streamAudio(c, reader)
	})
	server := httptest.NewServer(engine)
	defer server.Close()
	rt.setOrigin(server.URL)

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	_, header, err := ws.ReadMessage()
	var format map[string]any
	if err != nil || json.Unmarshal(header, &format) != nil || format["sample_rate"] != float64(48000) {
		t.Fatal("missing audio format", err)
	}
	packet := bytes.Repeat([]byte{0, 128, 255, 127}, 960)
	go func() { _, _ = writer.Write(packet[:13]); _, _ = writer.Write(packet[13:]) }()
	kind, data, err := ws.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(data, packet) {
		t.Fatal("PCM frame changed", err)
	}
	cancel()
	_ = ws.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err = ws.ReadMessage(); err == nil {
		t.Fatal("cancelled stream stayed open")
	}
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("audio handler leaked")
	}
}

func TestVNCCredentialsEndpoint(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.setOrigin("http://127.0.0.1:8080")
	svc := New(Deps{Runtime: rt})
	handler := newTestRouter(rt, svc, "session-secret")

	req := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/vnc-credentials", nil)
	req.Header.Set("Origin", rt.Origin())
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 when not ready, got %d (%s)", w.Code, w.Body.String())
	}

	rt.creds.DisplayScale = 2
	rt.SetReady(true)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	var resp VNCCredentialsResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil || resp.DisplayScale != 2 || resp.DynamicScale || !resp.PixelWheel {
		t.Fatalf("unexpected linux credentials response: status=%d body=%s", w.Code, w.Body.String())
	}

	rt.winProfile = &guestos.WindowsProfile{}
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if json.Unmarshal(w.Body.Bytes(), &resp) != nil || !resp.DynamicScale || resp.PixelWheel {
		t.Fatalf("unexpected windows credentials response: %s", w.Body.String())
	}
}
