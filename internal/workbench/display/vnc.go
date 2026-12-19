package display

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

type guestCredentialsSetter interface {
	SetCredentials(core.GuestCredentials)
}

func (s *Service) resolveVNCPassword(ctx context.Context, creds core.GuestCredentials) string {
	pw := strings.TrimSpace(creds.VNCPassword)
	if pw != "" || s.deps.Guest == nil {
		return pw
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(probeCtx, `cat "$HOME/.config/workbench/browser-password" 2>/dev/null || true`)
	if err != nil {
		return ""
	}
	pw = strings.TrimSpace(string(out))
	if pw == "" {
		return ""
	}
	if setter, ok := s.deps.Runtime.(guestCredentialsSetter); ok {
		updated := creds
		updated.VNCPassword = pw
		setter.SetCredentials(updated)
	}
	return pw
}

func (s *Service) vncCredentials(c *gin.Context) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	secureLoginMode := strings.EqualFold(strings.TrimSpace(c.Query("mode")), "secure-login")
	creds := s.deps.Runtime.GuestCredentials()
	password := s.resolveVNCPassword(c.Request.Context(), creds)
	if secureLoginMode {
		if password == "" {
			core.AbortError(c, http.StatusServiceUnavailable, "安全登录舱画面凭据尚未就绪")
			return
		}
		c.JSON(http.StatusOK, VNCCredentialsResponse{
			Password:               password,
			DisplayScale:           creds.DisplayScale,
			DynamicScale:           false,
			PixelWheel:             false,
			LockStandardResolution: creds.LockStandardResolution,
		})
		return
	}
	c.JSON(http.StatusOK, VNCCredentialsResponse{
		Password:               password,
		DisplayScale:           creds.DisplayScale,
		DynamicScale:           creds.DynamicScale,
		PixelWheel:             true,
		LockStandardResolution: creds.LockStandardResolution,
	})
}

func (s *Service) vnc(c *gin.Context) {
	if s.deps.Runtime == nil {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	if !websocket.IsWebSocketUpgrade(c.Request) {
		core.AbortError(c, http.StatusBadRequest, "需要 WebSocket 连接")
		return
	}
	expectedOrigin := s.origin()
	if expectedOrigin == "" || c.GetHeader("Origin") != expectedOrigin {
		core.AbortErrorCode(c, http.StatusForbidden, "origin_refused", "Origin refused")
		return
	}
	if !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}

	const address = "127.0.0.1:15900"
	dialer, ok := s.deps.Guest.(core.GuestTCPDialer)
	if !ok || s.browserViews.isKnownShown() {
		release, err := s.AcquireBrowserView()
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		defer release()
		if !ok {
			core.AbortError(c, http.StatusBadGateway, "隔离环境画面通道未就绪")
			return
		}
		remote, err := dialer.DialGuestTCP(c.Request.Context(), address)
		if err != nil || remote == nil {
			core.AbortError(c, http.StatusBadGateway, "画面连接暂时不可用")
			return
		}
		defer remote.Close()
		s.StreamVNC(c, remote, remote, func() { _ = remote.Close() })
		return
	}

	// Cold / deep-background wakeup: overlap guest browser visibility restoration
	// (:18500 /visibility) with Vsock TCP dial (:15900) to avoid serializing their RTTs.
	dialCtx, cancelDial := context.WithCancel(c.Request.Context())
	defer cancelDial()
	type dialResult struct {
		conn net.Conn
		err  error
	}
	dialCh := make(chan dialResult, 1)
	go func() {
		conn, err := dialer.DialGuestTCP(dialCtx, address)
		dialCh <- dialResult{conn: conn, err: err}
	}()

	release, err := s.AcquireBrowserView()
	if err != nil {
		cancelDial()
		if res := <-dialCh; res.conn != nil {
			_ = res.conn.Close()
		}
		core.RequestError(c, s.logger, err)
		return
	}
	defer release()

	res := <-dialCh
	if res.err != nil || res.conn == nil {
		if res.conn != nil {
			_ = res.conn.Close()
		}
		core.AbortError(c, http.StatusBadGateway, "画面连接暂时不可用")
		return
	}
	remote := res.conn
	defer remote.Close()
	s.StreamVNC(c, remote, remote, func() { _ = remote.Close() })
}

const (
	vncStreamBufferSize          = 128 << 10 // 128 KiB pooled VNC frame buffer
	vncMaxQueuedInputBytes       = 8 << 20
	vncInputStallTimeout         = time.Second
	vncWriteDeadlineWindow       = 10 * time.Second
	vncWriteDeadlineRefreshFloor = 5 * time.Second
)

var vncStreamBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, vncStreamBufferSize)
		return &b
	},
}

func newStoppedVNCTimer() *time.Timer {
	t := time.NewTimer(time.Hour)
	stopVNCTimer(t)
	return t
}

func stopVNCTimer(t *time.Timer) {
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
}

func resetVNCTimer(t *time.Timer, d time.Duration) {
	stopVNCTimer(t)
	t.Reset(d)
}

// StreamVNC bridges a WebSocket client connection to a bidirectional RFB transport,
// bounding queued client input and tearing down both sides cleanly on disconnect or error.
func (s *Service) StreamVNC(c *gin.Context, reader io.Reader, writer io.Writer, closeTransport func()) {
	var once sync.Once
	closeRemote := func() {
		if closeTransport != nil {
			once.Do(closeTransport)
		}
	}
	defer closeRemote()

	ws, err := core.UpgradeWebSocket(c, s.origin(), false)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(4 << 20)

	closeStreams := func() {
		_ = ws.Close()
		closeRemote()
	}

	g, gctx := errgroup.WithContext(c.Request.Context())
	stop := context.AfterFunc(gctx, closeStreams)

	// A menu capture can briefly pause the guest while pointer events continue.
	// Bound both count and bytes; four tiny mouse packets must not tear down a
	// healthy display. No protocol bytes are discarded or reordered.
	input := make(chan []byte, 64)
	var queuedBytes atomic.Int64

	defer func() {
		stop()
		closeStreams()
		close(input)
		_ = g.Wait()
	}()

	// Keep reading WebSocket close/control frames even while the guest stops
	// accepting input. Overflow closes this display connection without dropping
	// bytes into an otherwise live RFB stream.
	g.Go(func() error {
		defer closeStreams()
		for data := range input {
			if _, err := writer.Write(data); err != nil {
				return err
			}
			queuedBytes.Add(-int64(len(data)))
		}
		return nil
	})

	g.Go(func() error {
		defer closeStreams()
		bufPtr := vncStreamBufPool.Get().(*[]byte)
		defer vncStreamBufPool.Put(bufPtr)
		buf := *bufPtr
		var writeDeadline time.Time
		for {
			n, readErr := reader.Read(buf)
			if n > 0 {
				now := time.Now()
				if writeDeadline.IsZero() || writeDeadline.Sub(now) < vncWriteDeadlineRefreshFloor {
					writeDeadline = now.Add(vncWriteDeadlineWindow)
					_ = ws.SetWriteDeadline(writeDeadline)
				}
				if writeErr := ws.WriteMessage(websocket.BinaryMessage, buf[:n]); writeErr != nil {
					return writeErr
				}
			}
			if readErr != nil {
				return readErr
			}
		}
	})

	inputTimer := newStoppedVNCTimer()
	defer stopVNCTimer(inputTimer)

	for {
		kind, data, readErr := ws.ReadMessage()
		if readErr != nil {
			return
		}
		if kind == websocket.BinaryMessage {
			if queuedBytes.Add(int64(len(data))) > vncMaxQueuedInputBytes {
				s.logger.Warn("input byte limit reached", slog.String("source", "display-transport"))
				return
			}
			// Fast path: enqueue immediately with zero allocations and zero timer
			// resets whenever the bounded input channel has room.
			select {
			case input <- data:
				continue
			default:
			}
			// Allow short input bursts to drain. A stalled guest still has a
			// bounded queue and cannot hide a client disconnect indefinitely.
			resetVNCTimer(inputTimer, vncInputStallTimeout)
			select {
			case input <- data:
				stopVNCTimer(inputTimer)
			case <-gctx.Done():
				stopVNCTimer(inputTimer)
				return
			case <-inputTimer.C:
				s.logger.Warn("input stalled: bounded queue did not drain", slog.String("source", "display-transport"))
				return
			}
		}
	}
}
