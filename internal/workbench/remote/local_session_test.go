package remote

import (
	"context"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestLocalSessionMarksRefusedControllerLostButAllowsRequestCancellation(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	origin := "http://localhost:" + strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	u, _ := url.Parse(origin)
	jar, _ := cookiejar.New(nil)
	jar.SetCookies(u, []*http.Cookie{{Name: "private", Value: "test", Path: "/"}})
	s, err := LocalSession(context.Background(), origin, core.PublicManifest{}, jar)
	if err != nil {
		l.Close()
		t.Fatal(err)
	}
	defer s.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", origin+"/api/status", nil)
	if _, err = s.Client.Do(req); err == nil || s.Context.Err() != nil {
		l.Close()
		t.Fatal("cancelled request invalidated view", err)
	}
	if err = l.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Client.Get(origin + "/api/status"); err == nil {
		t.Fatal("closed controller accepted request")
	}
	select {
	case <-s.Context.Done():
	case <-time.After(time.Second):
		t.Fatal("closed controller retained a ready view")
	}
}

func TestLocalSessionCloseTerminatesUpgradedWebSocket(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstreamClosed := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			_ = conn.Close()
			select {
			case upstreamClosed <- struct{}{}:
			default:
			}
		}()
		for {
			mt, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if err := conn.WriteMessage(mt, msg); err != nil {
				return
			}
		}
	}))
	defer upstream.Close()

	upURL, _ := url.Parse(upstream.URL)
	origin := "http://localhost:" + upURL.Port()
	parsedOrigin, _ := url.Parse(origin)
	jar, _ := cookiejar.New(nil)
	jar.SetCookies(parsedOrigin, []*http.Cookie{{Name: "private", Value: "test", Path: "/"}})
	sess, err := LocalSession(context.Background(), origin, core.PublicManifest{}, jar)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	proxy := httptest.NewServer(&httputil.ReverseProxy{
		Transport:     sess.Transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(parsedOrigin)
			p.Out.Host = parsedOrigin.Host
		},
	})
	defer proxy.Close()

	wsURL := "ws://" + strings.TrimPrefix(proxy.URL, "http://") + "/api/control/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("failed to open proxied WebSocket: err=%v resp=%v", err, resp)
	}
	defer conn.Close()

	if err := conn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	if _, msg, err := conn.ReadMessage(); err != nil || string(msg) != "ping" {
		t.Fatalf("unexpected ws echo: msg=%q err=%v", string(msg), err)
	}

	// Closing the session must forcefully close the hijacked 101 ReadWriteCloser.
	if err := sess.Close(); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, readErr := conn.ReadMessage(); readErr == nil {
		t.Fatal("upgraded WebSocket stayed alive after LocalSession.Close()")
	}
	select {
	case <-upstreamClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream upgraded WebSocket did not observe close after LocalSession.Close()")
	}
}

func TestLocalSessionRequestCancelTerminatesUpgradedWebSocket(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstreamClosed := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			_ = conn.Close()
			select {
			case upstreamClosed <- struct{}{}:
			default:
			}
		}()
		for {
			mt, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if err := conn.WriteMessage(mt, msg); err != nil {
				return
			}
		}
	}))
	defer upstream.Close()

	upURL, _ := url.Parse(upstream.URL)
	origin := "http://localhost:" + upURL.Port()
	parsedOrigin, _ := url.Parse(origin)
	jar, _ := cookiejar.New(nil)
	jar.SetCookies(parsedOrigin, []*http.Cookie{{Name: "private", Value: "test", Path: "/"}})
	sess, err := LocalSession(context.Background(), origin, core.PublicManifest{}, jar)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	reqBaseCtx, reqBaseCancel := context.WithCancel(context.Background())
	defer reqBaseCancel()

	proxy := httptest.NewUnstartedServer(&httputil.ReverseProxy{
		Transport:     sess.Transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(parsedOrigin)
			p.Out.Host = parsedOrigin.Host
		},
	})
	proxy.Config.BaseContext = func(net.Listener) context.Context { return reqBaseCtx }
	proxy.Start()
	defer proxy.Close()

	wsURL := "ws://" + strings.TrimPrefix(proxy.URL, "http://") + "/api/control/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("failed to open proxied WebSocket: err=%v resp=%v", err, resp)
	}
	defer conn.Close()

	if err := conn.WriteMessage(websocket.TextMessage, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, msg, err := conn.ReadMessage(); err != nil || string(msg) != "hello" {
		t.Fatalf("unexpected ws echo: msg=%q err=%v", string(msg), err)
	}

	// Cancelling the inbound request context (as on serve-desktop shutdown) must immediately
	// close the upstream hijacked 101 ReadWriteCloser without closing LocalSession itself.
	reqBaseCancel()
	select {
	case <-upstreamClosed:
	case <-time.After(1 * time.Second):
		t.Fatal("upstream upgraded WebSocket did not close promptly after request context cancellation")
	}
	if sess.Context.Err() != nil {
		t.Fatalf("request cancellation should not poison LocalSession context: %v", sess.Context.Err())
	}
}
