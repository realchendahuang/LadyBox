package display

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

func (s *Service) vncCredentials(c *gin.Context) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	creds := s.deps.Runtime.GuestCredentials()
	// A Windows guest's browser takes the viewer's density with each size;
	// one that predates it answers without a density and keeps its own.
	// A Linux guest scrolls its page by the viewer's distance, outside the
	// display stream. The native guests negotiate it inside theirs.
	c.JSON(http.StatusOK, VNCCredentialsResponse{
		Password:     creds.VNCPassword,
		DisplayScale: creds.DisplayScale,
		DynamicScale: creds.DynamicScale || s.deps.Runtime.WindowsProfile() != nil,
		PixelWheel:   s.deps.Runtime.MacOSProfile() == nil && s.deps.Runtime.WindowsProfile() == nil,
	})
}

func (s *Service) vnc(c *gin.Context) {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	if s.deps.Runtime.MacOSProfile() != nil || s.deps.Runtime.WindowsProfile() != nil {
		if s.deps.NativeBrowserVNC == nil {
			core.AbortError(c, http.StatusConflict, "原生浏览器显示尚未连接")
			return
		}
		s.deps.NativeBrowserVNC(c)
		return
	}
	release, err := s.AcquireBrowserView()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	defer release()

	address := "127.0.0.1:15900"
	profile := s.deps.Runtime.Profile()
	if containerenv.Configured(profile) {
		environment, err := containerenv.Load(profile)
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		state, err := environment.State(c.Request.Context())
		if err != nil || !state.Ready {
			core.AbortError(c, http.StatusConflict, "容器画面连接尚未就绪")
			return
		}
		address = state.VNCAddress
	}
	remote, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(c.Request.Context(), "tcp", address)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "画面连接暂时不可用")
		return
	}
	defer remote.Close()
	s.StreamVNC(c, remote, remote, func() { _ = remote.Close() })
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
		buf := make([]byte, 64<<10)
		for {
			n, readErr := reader.Read(buf)
			if n > 0 {
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if writeErr := ws.WriteMessage(websocket.BinaryMessage, buf[:n]); writeErr != nil {
					return writeErr
				}
			}
			if readErr != nil {
				return readErr
			}
		}
	})

	for {
		kind, data, readErr := ws.ReadMessage()
		if readErr != nil {
			return
		}
		if kind == websocket.BinaryMessage {
			if queuedBytes.Add(int64(len(data))) > 8<<20 {
				s.logger.Warn("input byte limit reached", slog.String("source", "display-transport"))
				return
			}
			// Allow short input bursts to drain. A stalled guest still has a
			// bounded queue and cannot hide a client disconnect indefinitely.
			timer := time.NewTimer(time.Second)
			select {
			case input <- data:
				timer.Stop()
			case <-gctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				s.logger.Warn("input stalled: bounded queue did not drain", slog.String("source", "display-transport"))
				return
			}
		}
	}
}
