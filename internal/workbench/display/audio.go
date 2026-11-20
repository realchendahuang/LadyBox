package display

import (
	"bufio"
	"compress/flate"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

const audioCaptureCommand = "exec /usr/bin/parec --server=unix:/run/ws-audio/native --record --raw --format=s16le --rate=48000 --channels=2 --device=ws_audio_out.monitor --latency-msec=20"

var defaultAudioFormat = AudioFormatResponse{
	Format:     "s16le",
	SampleRate: 48000,
	Channels:   2,
}

type bufferedAudio struct {
	io.Reader
	io.Closer
}

func readAudioReady(reader *bufio.Reader) error {
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return err
	}
	var ready struct {
		Ready      bool   `json:"ready"`
		Format     string `json:"format"`
		SampleRate int    `json:"sample_rate"`
		Channels   int    `json:"channels"`
	}
	if json.Unmarshal(line, &ready) != nil || !ready.Ready || ready.Format != "s16le" || ready.SampleRate != 48000 || ready.Channels != 2 {
		return errors.New("客机声音格式无效")
	}
	return nil
}

// audio serves audio availability status on plain HTTP GET requests and
// upgrades WebSocket requests into an output-only guest PCM stream. It does not
// grant guest Internet access or allow selecting a microphone or host source.
func (s *Service) audio(c *gin.Context) {
	if s.deps.Runtime == nil || s.deps.Runtime.IsClosing() || s.deps.Runtime.IsGuestUpdateRequired() || !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "请先启动并更新 Cage 环境")
		return
	}
	if !websocket.IsWebSocketUpgrade(c.Request) {
		if s.deps.Runtime.MacOSProfile() != nil {
			s.macOSAudioStatus(c)
			return
		}
		if s.deps.Runtime.WindowsProfile() != nil {
			s.windowsAudioStatus(c)
			return
		}
		c.JSON(http.StatusOK, defaultAudioFormat)
		return
	}

	s.mu.Lock()
	if s.audioClients >= 4 {
		s.mu.Unlock()
		core.AbortError(c, http.StatusConflict, "声音连接过多，请关闭重复的工作台窗口")
		return
	}
	s.audioClients++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.audioClients--
		s.mu.Unlock()
	}()

	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()
	c.Request = c.Request.WithContext(ctx)

	if s.deps.Runtime.MacOSProfile() != nil {
		s.macOSAudioCapture(c, ctx, cancel)
		return
	}
	if s.deps.Runtime.WindowsProfile() != nil {
		s.windowsAudioCapture(c, ctx, cancel)
		return
	}
	if s.deps.Guest == nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	command, err := s.deps.Guest.LinuxTemplate(audioCaptureCommand)
	if err != nil {
		core.AbortError(c, http.StatusConflict, "音频创建配置无效")
		return
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	if err := cmd.Start(); err != nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	defer func() {
		cancel()
		_ = pipe.Close()
		_ = cmd.Wait()
	}()
	s.streamAudio(c, pipe)
}

func (s *Service) streamAudio(c *gin.Context, source io.ReadCloser) {
	defer source.Close()
	ws, err := core.UpgradeWebSocket(c, s.origin(), true)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(1024)
	if err := ws.SetCompressionLevel(flate.BestSpeed); err != nil {
		return
	}
	ws.EnableWriteCompression(false)
	_ = ws.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if ws.WriteJSON(defaultAudioFormat) != nil {
		return
	}

	g, _ := errgroup.WithContext(c.Request.Context())
	defer func() {
		_ = source.Close()
		_ = ws.Close()
		_ = g.Wait()
	}()

	// Reading is necessary to observe the client disconnect. The client sends
	// no audio or commands; any data message closes this output-only stream.
	g.Go(func() error {
		defer ws.Close()
		return sendAudioPCM(ws, source)
	})

	// The stream is output-only. Do not read/decompress incoming data: a wire
	// read limit alone does not bound the expanded size of a compressed message.
	_, _, _ = ws.NextReader()
}

func sendAudioPCM(ws *websocket.Conn, source io.Reader) error {
	packet := make([]byte, 48000*2*2/50) // 20 ms, complete stereo frames.
	for {
		n, err := io.ReadFull(source, packet)
		n -= n % 4
		if n > 0 {
			// Preserve every 20 ms packet, including quiet gaps and very soft
			// sounds. Dropping silent packets changes the player's timeline.
			// Only exact zeroes are compressed, avoiding codec cost for music or
			// noise; clients without the extension still receive identical PCM.
			ws.EnableWriteCompression(audioPCMSilent(packet[:n]))
			_ = ws.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if writeErr := ws.WriteMessage(websocket.BinaryMessage, packet[:n]); writeErr != nil {
				return writeErr
			}
		}
		if err != nil {
			return err
		}
	}
}

func audioPCMSilent(packet []byte) bool {
	for _, b := range packet {
		if b != 0 {
			return false
		}
	}
	return true
}
