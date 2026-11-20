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
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) macOSAudioStatus(c *gin.Context) {
	if s.deps.Guest == nil {
		core.AbortError(c, http.StatusBadGateway, "虚拟 Mac 声音组件尚未连接，请先完成客机组件更新")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", core.MacOSWindowSocketCommand)
	cmd.Stdin = strings.NewReader("{\"action\":\"audio-status\"}\n")
	cmd.Stderr = io.Discard
	var data bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &data, Remaining: 4096}
	var status struct {
		Supported bool   `json:"supported"`
		Available bool   `json:"available"`
		Reason    string `json:"reason"`
		Error     string `json:"error"`
	}
	if cmd.Run() != nil || json.Unmarshal(data.Bytes(), &status) != nil {
		core.AbortError(c, http.StatusBadGateway, "虚拟 Mac 声音组件尚未连接，请先完成客机组件更新")
		return
	}
	if status.Reason == "" {
		status.Reason = status.Error
	}
	if !status.Supported && status.Reason != "requires_gui_login" && status.Reason != "screen_recording_permission" {
		core.AbortError(c, http.StatusBadGateway, "虚拟 Mac 声音组件尚未连接，请先完成客机组件更新")
		return
	}
	if !status.Available {
		message := "请先登录并解锁虚拟 Mac 的普通账户"
		if status.Reason == "screen_recording_permission" {
			message = "请在虚拟 Mac 的系统设置中允许 Workspace Window 录制屏幕和系统声音"
		}
		core.AbortError(c, http.StatusConflict, message)
		return
	}
	c.JSON(http.StatusOK, defaultAudioFormat)
}

func (s *Service) macOSAudioCapture(c *gin.Context, ctx context.Context, cancel context.CancelFunc) {
	if s.deps.Guest == nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", core.MacOSWindowSocketCommand)
	cmd.Stderr = io.Discard
	input, err := cmd.StdinPipe()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	if err = cmd.Start(); err != nil {
		_ = input.Close()
		_ = pipe.Close()
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
	defer func() {
		cancel()
		_ = input.Close()
		_ = pipe.Close()
		_ = cmd.Wait()
	}()

	// Keep the request side open until cancellation so the guest can distinguish
	// a live, output-only subscriber from a disconnected SSH client.
	if _, err = io.WriteString(input, "{\"action\":\"audio-capture\"}\n"); err != nil {
		core.AbortError(c, http.StatusBadGateway, "声音连接未能建立")
		return
	}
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
		core.AbortError(c, http.StatusBadGateway, "虚拟 Mac 声音未能启动，请确认客机已解锁并允许 Workspace Window 录制屏幕和系统声音")
		return
	}
	c.Request = c.Request.WithContext(ctx)
	s.streamAudio(c, bufferedAudio{Reader: reader, Closer: pipe})
}
