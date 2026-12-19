package display

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// A short native popup capture can hold the serialized RFB reader. Mouse
// bursts during it must arrive in order once capture finishes, not disconnect.
func TestVNCInputBurstSurvivesBriefGuestCapture(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	remote, peer := net.Pipe()
	finished := make(chan struct{})
	engine := gin.New()
	engine.GET("/", func(c *gin.Context) {
		defer close(finished)
		svc.StreamVNC(c, remote, remote, func() { _ = remote.Close() })
	})
	server := httptest.NewServer(engine)
	rt.setOrigin(server.URL)
	defer func() { remote.Close(); peer.Close(); server.Close() }()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()

	want := make([]byte, 0, 120)
	for i := byte(0); i < 20; i++ {
		packet := []byte{5, 0, 0, i, 0, i}
		want = append(want, packet...)
		if err := ws.WriteMessage(websocket.BinaryMessage, packet); err != nil {
			t.Fatal(err)
		}
	}
	// The previous four-message / one-second queue failed this condition.
	select {
	case <-finished:
		t.Fatal("display disconnected during a brief capture")
	case <-time.After(1300 * time.Millisecond):
	}
	_ = peer.SetReadDeadline(time.Now().Add(3 * time.Second))
	got := make([]byte, len(want))
	if _, err := io.ReadFull(peer, got); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("input was dropped or reordered")
	}
	_ = ws.Close()
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("disconnect did not cancel transport")
	}
}

type observedVNCTransport struct {
	net.Conn
	readEntered, readExited   chan struct{}
	writeEntered, writeExited chan struct{}
	readOnce, writeOnce       sync.Once
}

func (c *observedVNCTransport) Read(data []byte) (int, error) {
	c.readOnce.Do(func() { close(c.readEntered) })
	n, err := c.Conn.Read(data)
	if err != nil {
		close(c.readExited)
	}
	return n, err
}

func (c *observedVNCTransport) Write(data []byte) (int, error) {
	c.writeOnce.Do(func() { close(c.writeEntered) })
	n, err := c.Conn.Write(data)
	if err != nil {
		close(c.writeExited)
	}
	return n, err
}

func TestVNCClosesBlockedTransportAndWaitsForReader(t *testing.T) {
	for _, condition := range []string{"cancel-read", "cancel-write", "disconnect-read", "disconnect-write"} {
		t.Run(condition, func(t *testing.T) {
			rt := newFakeRuntime(t)
			svc := New(Deps{Runtime: rt})
			ctx, cancel := context.WithCancel(context.Background())
			remote, peer := net.Pipe()
			transport := &observedVNCTransport{
				Conn:         remote,
				readEntered:  make(chan struct{}),
				readExited:   make(chan struct{}),
				writeEntered: make(chan struct{}),
				writeExited:  make(chan struct{}),
			}
			finished := make(chan struct{})
			var closed atomic.Int32
			engine := gin.New()
			engine.GET("/", func(c *gin.Context) {
				defer close(finished)
				c.Request = c.Request.WithContext(ctx)
				svc.StreamVNC(c, transport, transport, func() {
					closed.Add(1)
					_ = remote.Close()
				})
			})
			server := httptest.NewServer(engine)
			rt.setOrigin(server.URL)
			defer func() { cancel(); _ = remote.Close(); _ = peer.Close(); server.Close() }()

			ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
			if err != nil {
				t.Fatal(err)
			}
			defer ws.Close()
			awaitSignal(t, transport.readEntered)
			writeBlocked := strings.HasSuffix(condition, "write")
			if writeBlocked {
				if err := ws.WriteMessage(websocket.BinaryMessage, []byte("client input")); err != nil {
					t.Fatal(err)
				}
				// The peer never reads: writing to the remote transport cannot finish.
				awaitSignal(t, transport.writeEntered)
			}
			if strings.HasPrefix(condition, "cancel") {
				cancel()
			} else {
				_ = ws.Close()
			}
			select {
			case <-finished:
			case <-time.After(3 * time.Second):
				t.Fatal("VNC handler survived cancellation or client disconnection with blocked transport I/O")
			}
			if closed.Load() != 1 {
				t.Fatalf("transport closed %d times", closed.Load())
			}
			select {
			case <-transport.readExited:
			default:
				t.Fatal("VNC handler returned before the remote reader exited")
			}
			if writeBlocked {
				select {
				case <-transport.writeExited:
				default:
					t.Fatal("VNC handler returned before the remote writer exited")
				}
			}
		})
	}
}

type trackingGuestDialer struct {
	fakeGuestExecutor
	dialCalls atomic.Int32
}

func (d *trackingGuestDialer) DialGuestTCP(context.Context, string) (net.Conn, error) {
	d.dialCalls.Add(1)
	a, b := net.Pipe()
	_ = b.Close()
	return a, nil
}

func TestVNCRejectsNonUpgradeAndCrossOriginBeforeSideEffects(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.setOrigin("http://localhost:17777")
	var visibilityCalls atomic.Int32
	guestAPI := &fakeGuestAPI{
		fn: func(context.Context, string, string, string, []byte) ([]byte, error) {
			visibilityCalls.Add(1)
			return []byte(`{"ok":true}`), nil
		},
	}
	dialer := &trackingGuestDialer{}
	svc := New(Deps{Runtime: rt, Guest: dialer, GuestAPI: guestAPI})
	handler := newTestRouter(rt, svc, "session-secret")

	// Plain GET with valid session cookie must fail before AcquireBrowserView / DialGuestTCP.
	req := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/vnc", nil)
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("plain GET /api/vnc status = %d, want 400", w.Code)
	}
	if visibilityCalls.Load() != 0 || dialer.dialCalls.Load() != 0 {
		t.Fatalf("plain GET caused side effects: visibility=%d dial=%d", visibilityCalls.Load(), dialer.dialCalls.Load())
	}

	// Cross-origin WebSocket upgrade must fail with 403 directly in handler before side effects.
	direct := gin.New()
	direct.GET("/api/vnc", svc.vnc)
	wsReq := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/vnc", nil)
	wsReq.Header.Set("Connection", "Upgrade")
	wsReq.Header.Set("Upgrade", "websocket")
	wsReq.Header.Set("Origin", "http://localhost:19999")
	w2 := httptest.NewRecorder()
	direct.ServeHTTP(w2, wsReq)
	if w2.Code != http.StatusForbidden {
		t.Fatalf("cross-origin WS /api/vnc status = %d, want 403", w2.Code)
	}
	if visibilityCalls.Load() != 0 || dialer.dialCalls.Load() != 0 {
		t.Fatalf("cross-origin WS caused side effects: visibility=%d dial=%d", visibilityCalls.Load(), dialer.dialCalls.Load())
	}
}

func TestVNCHighFrequencyPointerInputAndDownlinkStreaming(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	remote, peer := net.Pipe()
	finished := make(chan struct{})
	var closeCount atomic.Int32
	engine := gin.New()
	engine.GET("/", func(c *gin.Context) {
		defer close(finished)
		svc.StreamVNC(c, remote, remote, func() {
			closeCount.Add(1)
			_ = remote.Close()
		})
	})
	server := httptest.NewServer(engine)
	rt.setOrigin(server.URL)
	defer func() { _ = remote.Close(); _ = peer.Close(); server.Close() }()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()

	const pointerFrames = 1000
	const downlinkFrames = 120

	wantPointer := make([]byte, 0, pointerFrames*6)
	for i := 0; i < pointerFrames; i++ {
		pkt := []byte{5, byte(i & 0x07), byte(i >> 8), byte(i), byte((i * 3) >> 8), byte(i * 3)}
		wantPointer = append(wantPointer, pkt...)
	}

	// Concurrently stream guest framebuffer chunks to client while client blasts 1000 pointer events.
	downlinkDone := make(chan error, 1)
	go func() {
		for i := 0; i < downlinkFrames; i++ {
			chunk := bytes.Repeat([]byte{byte(i)}, 256)
			if _, wErr := peer.Write(chunk); wErr != nil {
				downlinkDone <- wErr
				return
			}
		}
		downlinkDone <- nil
	}()

	wsReadDone := make(chan error, 1)
	var wsRecvBytes atomic.Int64
	go func() {
		expected := int64(downlinkFrames * 256)
		for wsRecvBytes.Load() < expected {
			kind, msg, rErr := ws.ReadMessage()
			if rErr != nil {
				wsReadDone <- rErr
				return
			}
			if kind == websocket.BinaryMessage {
				wsRecvBytes.Add(int64(len(msg)))
			}
		}
		wsReadDone <- nil
	}()

	peerReadDone := make(chan error, 1)
	gotPointer := make([]byte, len(wantPointer))
	go func() {
		_ = peer.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, rErr := io.ReadFull(peer, gotPointer)
		peerReadDone <- rErr
	}()

	for i := 0; i < pointerFrames; i++ {
		if err := ws.WriteMessage(websocket.BinaryMessage, wantPointer[i*6:(i+1)*6]); err != nil {
			t.Fatalf("write pointer frame %d: %v", i, err)
		}
	}

	if err := <-peerReadDone; err != nil {
		t.Fatalf("peer read pointer stream: %v", err)
	}
	if !bytes.Equal(gotPointer, wantPointer) {
		t.Fatal("high-frequency pointer stream corrupted or reordered")
	}
	if err := <-downlinkDone; err != nil {
		t.Fatalf("peer downlink write: %v", err)
	}
	if err := <-wsReadDone; err != nil {
		t.Fatalf("ws downlink read: %v", err)
	}

	_ = ws.Close()
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("StreamVNC did not exit on client close")
	}
	if closeCount.Load() != 1 {
		t.Fatalf("expected closeTransport called once, got %d", closeCount.Load())
	}
}

type gatedVNCTransport struct {
	mu      sync.Mutex
	gateCh  chan struct{} // when non-nil and open, Write blocks until closed or transport closed
	closed  chan struct{}
	buf     bytes.Buffer
	closeFn sync.Once
}

func newGatedVNCTransport() *gatedVNCTransport {
	return &gatedVNCTransport{
		closed: make(chan struct{}),
	}
}

func (g *gatedVNCTransport) setPaused(paused bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if paused {
		if g.gateCh == nil {
			g.gateCh = make(chan struct{})
		}
	} else if g.gateCh != nil {
		close(g.gateCh)
		g.gateCh = nil
	}
}

func (g *gatedVNCTransport) Read(_ []byte) (int, error) {
	<-g.closed
	return 0, io.EOF
}

func (g *gatedVNCTransport) Write(p []byte) (int, error) {
	g.mu.Lock()
	gate := g.gateCh
	g.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-g.closed:
			return 0, net.ErrClosed
		}
	}
	select {
	case <-g.closed:
		return 0, net.ErrClosed
	default:
	}
	g.mu.Lock()
	g.buf.Write(p)
	g.mu.Unlock()
	return len(p), nil
}

func (g *gatedVNCTransport) Close() error {
	g.closeFn.Do(func() { close(g.closed) })
	return nil
}

func (g *gatedVNCTransport) receivedBytes() []byte {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]byte(nil), g.buf.Bytes()...)
}

func TestVNCBackpressureTimerReuseAndStallTimeout(t *testing.T) {
	rt := newFakeRuntime(t)
	svc := New(Deps{Runtime: rt})
	transport := newGatedVNCTransport()
	finished := make(chan struct{})
	engine := gin.New()
	engine.GET("/", func(c *gin.Context) {
		defer close(finished)
		svc.StreamVNC(c, transport, transport, func() { _ = transport.Close() })
	})
	server := httptest.NewServer(engine)
	rt.setOrigin(server.URL)
	defer func() { _ = transport.Close(); server.Close() }()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()

	// Exercise two full-queue burst-and-drain cycles (< 1s each) to verify the
	// reused timer resets and drains cleanly without stale channel ticks.
	var want bytes.Buffer
	for cycle := 0; cycle < 2; cycle++ {
		transport.setPaused(true)
		for i := 0; i < 72; i++ {
			pkt := []byte{5, byte(cycle), 0, byte(i), 0, byte(i)}
			want.Write(pkt)
			if err := ws.WriteMessage(websocket.BinaryMessage, pkt); err != nil {
				t.Fatalf("cycle %d write %d: %v", cycle, i, err)
			}
		}
		time.Sleep(150 * time.Millisecond)
		transport.setPaused(false)

		deadline := time.Now().Add(2 * time.Second)
		for len(transport.receivedBytes()) < want.Len() && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if !bytes.Equal(transport.receivedBytes(), want.Bytes()) {
			t.Fatalf("cycle %d: received %d bytes, want %d in exact order", cycle, len(transport.receivedBytes()), want.Len())
		}
	}

	// Now permanently stall the guest writer (> 1s) and overflow the 64-slot queue:
	// StreamVNC must disconnect via the 1s backpressure stall timer.
	transport.setPaused(true)
	for i := 0; i < 80; i++ {
		_ = ws.WriteMessage(websocket.BinaryMessage, []byte{5, 9, 0, byte(i), 0, byte(i)})
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("expected stalled bounded input queue to time out and close VNC session")
	}
}

type overlapGuestDialer struct {
	fakeGuestExecutor
	dialEntered chan struct{}
	allowDial   chan struct{}
}

func (d *overlapGuestDialer) DialGuestTCP(ctx context.Context, _ string) (net.Conn, error) {
	close(d.dialEntered)
	select {
	case <-d.allowDial:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	a, b := net.Pipe()
	go func() {
		_, _ = io.Copy(io.Discard, b)
	}()
	return a, nil
}

func TestVNCOverlapsColdVisibilityWakeupWithGuestDialAndTracksActiveViews(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)

	dialer := &overlapGuestDialer{
		dialEntered: make(chan struct{}),
		allowDial:   make(chan struct{}),
	}
	visibilityEntered := make(chan struct{})
	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
			if path == "/visibility" && strings.Contains(string(body), `"visible":true`) {
				close(visibilityEntered)
				// Prove DialGuestTCP started concurrently while /visibility is still in flight.
				awaitSignal(t, dialer.dialEntered)
				close(dialer.allowDial)
			}
			return []byte(`{"ok":true}`), nil
		},
	}

	svc := New(Deps{Runtime: rt, Guest: dialer, GuestAPI: guestAPI})
	const secret = "session-secret"
	server := httptest.NewServer(newTestRouter(rt, svc, secret))
	rt.setOrigin(server.URL)
	defer server.Close()

	headers := http.Header{
		"Origin": {server.URL},
		"Cookie": {(&http.Cookie{Name: core.SessionCookieName(server.URL), Value: secret}).String()},
	}
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/vnc"
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("ws dial /api/vnc failed: %v", err)
	}
	awaitSignal(t, visibilityEntered)
	if !svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 1 {
		t.Fatalf("expected active browser view during live VNC session, got (%v, %d)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}

	_ = ws.Close()
	deadline := time.Now().Add(2 * time.Second)
	for svc.HasActiveBrowserViews() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 0 {
		t.Fatalf("expected active browser views to drop to 0 on WS close, got (%v, %d)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}
}

func TestVNCCredentialsSecureLoginModeRefreshesEmptyPasswordAndDisablesPixelWheel(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	rt.mu.Lock()
	rt.creds = core.GuestCredentials{
		Token:        "guest-token",
		VNCPassword:  "", // Headless VM booted without reading VNC password yet.
		DisplayScale: 2,
		DynamicScale: true,
	}
	rt.mu.Unlock()

	var guestCalls atomic.Int32
	guest := &fakeGuestExecutor{
		guestQuickFn: func(ctx context.Context, cmd string) ([]byte, error) {
			guestCalls.Add(1)
			if strings.Contains(cmd, "browser-password") {
				return []byte("a1b2c3d4\n"), nil
			}
			return nil, nil
		},
	}
	svc := New(Deps{Runtime: rt, Guest: guest})
	const secret = "session-secret"
	handler := newTestRouter(rt, svc, secret)

	// 1. ?mode=secure-login returns pixel_wheel=false, dynamic_scale=false, and refreshed password.
	req := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/vnc-credentials?mode=secure-login", nil)
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: secret})
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("secure-login /api/vnc-credentials status = %d body=%s", w.Code, w.Body.String())
	}
	var got VNCCredentialsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if got.Password != "a1b2c3d4" || got.PixelWheel || got.DynamicScale {
		t.Fatalf("unexpected secure-login credentials: %+v", got)
	}
	if guestCalls.Load() != 1 {
		t.Fatalf("expected 1 guest password refresh call, got %d", guestCalls.Load())
	}

	// 2. Default mode still returns pixel_wheel=true and dynamic_scale=true.
	reqDefault := httptest.NewRequest(http.MethodGet, rt.Origin()+"/api/vnc-credentials", nil)
	reqDefault.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: secret})
	wDef := httptest.NewRecorder()
	handler.ServeHTTP(wDef, reqDefault)
	if wDef.Code != http.StatusOK {
		t.Fatalf("default /api/vnc-credentials status = %d", wDef.Code)
	}
	var gotDef VNCCredentialsResponse
	if err := json.Unmarshal(wDef.Body.Bytes(), &gotDef); err != nil {
		t.Fatalf("unmarshal default response: %v", err)
	}
	if !gotDef.PixelWheel || !gotDef.DynamicScale {
		t.Fatalf("expected default mode pixel_wheel=true dynamic_scale=true, got %+v", gotDef)
	}
}
