package display

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) windowsAudioStatus(c *gin.Context) {
	if s.deps.Runtime == nil {
		core.AbortError(c, http.StatusBadGateway, "Windows 客机声音组件尚未连接")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	cmd, err := guestos.WindowsRelayCommand(ctx, s.deps.Runtime.Profile(), "audio")
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "Windows 客机声音组件尚未连接")
		return
	}
	cmd.Stdin = strings.NewReader("{\"action\":\"status\"}\n")
	cmd.Stderr = io.Discard
	var data bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &data, Remaining: 4096}
	var status map[string]any
	if cmd.Run() != nil || json.Unmarshal(data.Bytes(), &status) != nil || status["supported"] != true {
		core.AbortError(c, http.StatusBadGateway, "Windows 客机声音组件尚未就绪")
		return
	}
	c.JSON(http.StatusOK, status)
}

func (s *Service) windowsAudioCapture(c *gin.Context, ctx context.Context, cancel context.CancelFunc) {
	if s.deps.Runtime == nil {
		core.AbortError(c, http.StatusBadGateway, "Windows 客机声音组件尚未连接")
		return
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, s.deps.Runtime.Profile(), "audio")
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "Windows 客机声音组件尚未连接")
		return
	}
	cmd.Stdin = strings.NewReader("{\"action\":\"capture\"}\n")
	cmd.Stderr = io.Discard
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	if err = cmd.Start(); err != nil {
		_ = pipe.Close()
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	defer func() {
		cancel()
		_ = pipe.Close()
		_ = cmd.Wait()
	}()

	deadlineDone := make(chan struct{})
	deadline := time.AfterFunc(15*time.Second, func() {
		defer close(deadlineDone)
		cancel()
		_ = pipe.Close()
	})
	reader := bufio.NewReaderSize(pipe, 4096)
	err = readAudioReady(reader)
	stopped := core.CancelWindowsAdmissionDeadline(deadline, deadlineDone)
	if err != nil || !stopped {
		core.AbortError(c, http.StatusBadGateway, "Windows 声音输出未能启动，请确认客机已解锁并有可用的声音输出")
		return
	}
	c.Request = c.Request.WithContext(ctx)
	s.streamAudio(c, bufferedAudio{Reader: reader, Closer: pipe})
}
