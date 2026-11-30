package clipboard

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) fileTargetReady(target, id string) bool {
	if s.deps.Files == nil {
		return false
	}
	return s.deps.Files.FileTargetReady(target, id)
}

func (s *Service) guestFiles(ctx context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error) {
	if s.deps.Files == nil {
		return nil, errors.New("文件传输服务不可用")
	}
	return s.deps.Files.GuestFiles(ctx, target, method, path, body, name)
}

func (s *Service) browserIMEStatus(ctx context.Context, id string) ([]byte, error) {
	if s.deps.Browser == nil {
		return nil, errors.New("浏览器控制不可用")
	}
	return s.deps.Browser.BrowserAction(ctx, "ime", map[string]any{
		"target": "browser",
		"id":     id,
		"mode":   "status",
	})
}

func (s *Service) pasteInputStart(c *gin.Context) {
	var input ImageInputRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if input.Target == "browser" && (input.ID == "" || len(input.ID) > 256) {
		core.AbortError(c, http.StatusBadRequest, "请选择粘贴的网页")
		return
	}
	if !s.fileTargetReady(input.Target, input.ID) {
		core.AbortError(c, http.StatusConflict, "粘贴接收位置已关闭，请重新点击输入框")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()

	if input.Target == "terminal" {
		c.JSON(http.StatusOK, PasteStartResponse{Available: true, Context: input.ID})
		return
	}
	if input.Target == "desktop" {
		body, _ := json.Marshal(map[string]any{"kind": "image", "window": input.Window, "pid": input.PID, "surface": input.Surface})
		result, err := s.guestFiles(ctx, "desktop", http.MethodPost, "/start", bytes.NewReader(body), "")
		id, _ := result["id"].(string)
		if err != nil || !core.IsValidBrowserFileID(id) {
			core.AbortError(c, http.StatusConflict, "粘贴目标未能绑定，请重新点击输入框。旧隔离环境需要先同步环境组件")
			return
		}
		c.JSON(http.StatusOK, PasteStartResponse{Available: true, Transfer: id})
		return
	}
	data, err := s.browserIMEStatus(ctx, input.ID)
	var state struct {
		Available bool   `json:"available"`
		Context   string `json:"context"`
	}
	if err != nil || json.Unmarshal(data, &state) != nil || !state.Available || !core.ValidInputToken(state.Context) {
		core.AbortError(c, http.StatusConflict, "图片接收位置尚未聚焦，请点击输入框后重试")
		return
	}
	c.JSON(http.StatusOK, PasteStartResponse{Available: true, Context: state.Context})
}

func (s *Service) pasteInputCancel(c *gin.Context) {
	var input ImageInputRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
	defer cancel()
	if input.Target == "desktop" && core.IsValidBrowserFileID(input.Transfer) {
		body, _ := json.Marshal(map[string]string{"id": input.Transfer})
		_, _ = s.guestFiles(ctx, "desktop", http.MethodPost, "/cancel", bytes.NewReader(body), "")
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) textInput(c *gin.Context) {
	var input ImageInputRequest
	if !core.ReadJSON(c, &input, 6*(2<<20)+4096) {
		return
	}
	if input.Target != "browser" || input.ID == "" || len(input.ID) > 256 || input.Text == nil || len(*input.Text) > 2<<20 {
		core.AbortError(c, http.StatusBadRequest, "粘贴文字或目标无效，文本最多 2 MiB")
		return
	}
	if !s.fileTargetReady("browser", input.ID) {
		core.AbortError(c, http.StatusConflict, "网页已关闭或环境尚未就绪")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
	defer cancel()
	if *input.Text == "" {
		c.JSON(http.StatusOK, OKResponse{OK: true})
		return
	}
	var err error
	if !core.ValidInputToken(input.Context) {
		core.AbortError(c, http.StatusConflict, "粘贴目标尚未绑定，请重新点击输入框")
		return
	}
	if s.deps.GuestAPI == nil || s.deps.Runtime == nil {
		core.AbortError(c, http.StatusConflict, "环境控制不可用")
		return
	}
	body, _ := json.Marshal(map[string]string{"id": input.ID, "text": *input.Text, "context": input.Context})
	token := s.deps.Runtime.GuestCredentials().Token
	_, err = s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/paste-text", body)
	if err != nil {
		core.AbortError(c, http.StatusConflict, "文字未能交给原输入位置，请核对页面与隔离环境组件后重试")
		return
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) imageInput(c *gin.Context) {
	sem := s.imageInputSem()
	waitTimer := time.NewTimer(250 * time.Millisecond)
	select {
	case sem <- struct{}{}:
		waitTimer.Stop()
		defer func() { <-sem }()
	case <-waitTimer.C:
		core.AbortErrorCode(c, http.StatusTooManyRequests, "image_input_busy", "已有图片正在处理，请稍后再粘贴")
		return
	case <-c.Request.Context().Done():
		waitTimer.Stop()
		return
	}
	var input ImageInputRequest
	if !core.ReadJSON(c, &input, int64(base64.StdEncoding.EncodedLen(core.MaxImageBytes)+4096)) {
		return
	}
	if (input.Target != "browser" && input.Target != "desktop" && input.Target != "terminal") || (input.Target != "desktop" && input.ID == "") || len(input.ID) > 256 {
		core.AbortError(c, http.StatusBadRequest, "图片目标无效")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	if input.Target == "terminal" {
		if s.deps.Terminals == nil || !s.deps.Terminals.IsTerminalReady(input.ID) {
			core.AbortError(c, http.StatusConflict, "终端已关闭")
			return
		}
	}
	data, err := core.DecodeInputImage(input.PNG)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 20*time.Second)
	defer cancel()

	if input.Target == "browser" {
		if input.Context != "" {
			state, checkErr := s.browserIMEStatus(ctx, input.ID)
			var current struct {
				Available bool   `json:"available"`
				Context   string `json:"context"`
			}
			if checkErr != nil || json.Unmarshal(state, &current) != nil || !current.Available || current.Context != input.Context {
				core.AbortError(c, http.StatusConflict, "图片接收位置已变化，请重新粘贴")
				return
			}
		}
		if s.deps.GuestAPI == nil {
			core.AbortError(c, http.StatusBadGateway, "图片未能粘贴，请点击支持图片的输入框后重试；环境组件过旧时请先更新环境")
			return
		}
		body, _ := json.Marshal(map[string]string{"id": input.ID, "png": base64.StdEncoding.EncodeToString(data), "transfer": input.Transfer})
		token := s.deps.Runtime.GuestCredentials().Token
		if _, err = s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/paste-image", body); err != nil {
			core.AbortError(c, http.StatusBadGateway, "图片未能粘贴，请点击支持图片的输入框后重试；环境组件过旧时请先更新环境")
			return
		}
		c.JSON(http.StatusOK, OKResponse{OK: true})
		return
	}
	if input.Target == "desktop" {
		if !core.IsValidBrowserFileID(input.Transfer) {
			core.AbortError(c, http.StatusConflict, "图片目标尚未绑定，请重新点击输入框后粘贴")
			return
		}
		if _, err = s.guestFiles(ctx, "desktop", http.MethodPost, "/upload?id="+input.Transfer+"&name=image.png", bytes.NewReader(data), "image.png"); err == nil {
			body, _ := json.Marshal(map[string]string{"id": input.Transfer})
			var result map[string]any
			result, err = s.guestFiles(ctx, "desktop", http.MethodPost, "/finish-image", bytes.NewReader(body), "")
			if err == nil {
				c.JSON(http.StatusOK, result)
				return
			}
		}
		core.AbortError(c, http.StatusConflict, "图片未能交给原输入位置，请核对窗口和隔离环境组件后重新粘贴")
		return
	}
	result, err := s.guestImage(ctx, input.Target, data)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, err.Error())
		return
	}
	c.JSON(http.StatusOK, result)
}

func (s *Service) guestImage(ctx context.Context, target string, data []byte) (map[string]any, error) {
	if s.deps.Guest == nil {
		return nil, errors.New("无法连接工作区环境")
	}
	if target == "desktop" {
		return nil, errors.New("Linux 虚拟机已移除独立桌面模式")
	}
	script := "sudo -H -u devuser /usr/local/bin/ws-image-input save"
	script, err := s.deps.Guest.LinuxTemplate(script)
	if err != nil {
		return nil, err
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", script)
	cmd.Stdin = bytes.NewReader(data)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, errors.New("无法连接工作区环境")
	}
	output, readErr := io.ReadAll(io.LimitReader(pipe, 4097))
	if readErr != nil || len(output) > 4096 {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
		return nil, errors.New("图片传递响应无效")
	}
	if err = cmd.Wait(); err != nil {
		return nil, errors.New("图片未能传入环境，请确认目标已打开并支持图片；环境组件过旧时请先更新环境")
	}
	var result map[string]any
	if json.Unmarshal(output, &result) != nil {
		return nil, errors.New("图片传递响应无效")
	}
	if target == "terminal" {
		path, ok := result["path"].(string)
		if !ok || !s.deps.Guest.LinuxPathHasPrefix(path, "/home/devuser/.local/share/workbench/attachments/image-") || strings.ContainsAny(path, "'\r\n\x00") {
			return nil, errors.New("图片保存路径无效")
		}
	}
	return result, nil
}
