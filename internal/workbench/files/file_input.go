package files

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var (
	terminalFileID                   = regexp.MustCompile(`^[a-f0-9]{16}$`)
	errDesktopFilesSocketUnavailable = errors.New("桌面文件代理未运行")
)

func validFileTargetID(target, id string) bool {
	if target == "terminal" {
		return terminalFileID.MatchString(id)
	}
	return core.IsValidBrowserFileID(id)
}

// FileTargetReady reports whether target (browser, desktop, or terminal id) is open and ready for transfers.
func (s *Service) FileTargetReady(target, id string) bool {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		return false
	}
	if target == "terminal" {
		return s.deps.Terminals != nil && s.deps.Terminals.IsTerminalReady(id)
	}
	return target == "browser" || target == "desktop"
}

// GuestFiles relays a file-broker control or upload call into the Linux guest.
// Desktop requests use the private session socket, carried over the existing
// SSH connection. Directory selections use an authorized project's guest path.
func (s *Service) GuestFiles(ctx context.Context, target, method, path string, body io.Reader, name string) (map[string]any, error) {
	if s.deps.Guest == nil {
		return nil, errors.New("工作区命令执行器不可用")
	}
	asWorkUser, err := s.deps.Guest.LinuxTemplate("sudo -H -u devuser ")
	if err != nil {
		return nil, err
	}
	script := "if ! " + asWorkUser + "test -S /run/ws-desktop/files.sock; then printf 'CAGE_FILE_NO_SOCKET\\n'; exit 7; fi; " + asWorkUser + "curl --silent --show-error --max-time 1800 --write-out '\\nCAGE_FILE_HTTP:%{http_code}' --unix-socket /run/ws-desktop/files.sock -X " + method
	if target == "terminal" {
		script = asWorkUser + "/usr/local/bin/ws-desktop-files --save-file " + shellescape.Quote(name)
	} else {
		if body != nil {
			script += " --upload-file -"
		}
		script += " " + shellescape.Quote("http://localhost"+path)
	}
	var stderr core.FileControlStderr
	var data []byte
	var readErr error
	shared := false
	if target != "terminal" && method == http.MethodGet && path == "/requests" {
		// The workbench asks for pending requests every second or two.
		var reply core.GuestSessionReply
		if reply, shared, err = s.deps.Guest.GuestShared(ctx, script); shared {
			data = reply.Stdout
			_, _ = stderr.Write(reply.Stderr)
			if err == nil && reply.Code != 0 {
				err = fmt.Errorf("exit status %d", reply.Code)
			}
		}
	}
	if !shared {
		command := "exec /bin/bash --noprofile --norc -c " + shellescape.Quote(script)
		cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
		cmd.Stderr = &stderr
		cmd.Stdin = body
		pipe, pipeErr := cmd.StdoutPipe()
		if pipeErr != nil {
			return nil, pipeErr
		}
		if err = cmd.Start(); err != nil {
			return nil, usererror.Wrap("连接文件传递服务", err, "请确认 LadyBox 安装完整，环境已经启动；持续失败时在设置中导出诊断包。")
		}
		data, readErr = io.ReadAll(io.LimitReader(pipe, 65537+64))
		if (readErr != nil || len(data) > 65536+64) && cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		err = cmd.Wait()
	}
	httpStatus := 0
	if at := bytes.LastIndex(data, []byte("\nCAGE_FILE_HTTP:")); at >= 0 && target != "terminal" {
		httpStatus, _ = strconv.Atoi(strings.TrimSpace(string(data[at+len("\nCAGE_FILE_HTTP:"):])))
		data = data[:at]
	}
	if target != "terminal" && bytes.Contains(data, []byte("CAGE_FILE_NO_SOCKET")) {
		s.logger.Debug("desktop files socket absent; skipping desktop file poll",
			slog.String("source", "desktop-files"),
			slog.String("target", target),
		)
		return nil, errDesktopFilesSocketUnavailable
	}
	var result map[string]any
	decodeErr := json.Unmarshal(data, &result)
	if err != nil || readErr != nil || len(data) > 65536 || decodeErr != nil || result == nil || httpStatus >= 400 {
		// No response body, filename, request ID or query string enters the log.
		route := strings.SplitN(path, "?", 2)[0]
		s.logger.Error("desktop file request failed",
			slog.String("source", "desktop-files"),
			slog.String("target", target),
			slog.String("method", method),
			slog.String("route", route),
			slog.Any("exit", err),
			slog.Any("read", readErr),
			slog.Bool("invalid_json", decodeErr != nil || result == nil),
			slog.Bool("oversized", len(data) > 65536),
			slog.Any("context", ctx.Err()),
			slog.String("stderr", stderr.String()),
		)
		switch {
		case ctx.Err() != nil:
			return nil, usererror.Wrap("传递文件", ctx.Err(), "请确认环境仍在运行；恢复连接后重新选择文件，并核对目标是否已收到文件。")
		case httpStatus >= 400:
			return nil, core.FileServiceFailure(httpStatus, data)
		case err != nil:
			return nil, core.ExecutionFailure("连接文件传递服务", err, stderr.String())
		case readErr != nil:
			return nil, usererror.Wrap("读取文件传递结果", readErr, "结果没有完整返回，请恢复连接后核对文件是否已收到。")
		case len(data) > 65536:
			return nil, errors.New("读取文件传递结果失败：服务返回的数据超过 64 KiB。请分批处理文件；持续出现时导出诊断包。")
		default:
			return nil, errors.New("读取文件传递结果失败：服务没有返回有效的文件记录。请重新打开接收文件的应用；旧环境请先更新环境组件。")
		}
	}
	return result, nil
}

func (s *Service) fileInputAction(c *gin.Context) {
	var input FileInputActionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	action := c.Param("action")
	if action == "" {
		action = c.Param("target")
	}
	if action != "start" && action != "finish" && action != "cancel" && action != "directory" && action != "download-retry" {
		core.AbortError(c, http.StatusNotFound, "Not found")
		return
	}
	if !(action == "start" && (input.Target == "browser" && input.ID != "" && len(input.ID) <= 256 || input.Target == "desktop")) && !validFileTargetID(input.Target, input.ID) {
		core.AbortError(c, http.StatusBadRequest, "文件目标无效")
		return
	}
	if !s.FileTargetReady(input.Target, input.ID) {
		core.AbortError(c, http.StatusConflict, "文件目标已关闭或环境尚未就绪")
		return
	}
	if action == "start" && input.Kind != "drop" && input.Kind != "paste" {
		core.AbortError(c, http.StatusBadRequest, "文件传递方式无效")
		return
	}
	if (action == "directory" || action == "download-retry") && input.Target != "desktop" {
		core.AbortError(c, http.StatusBadRequest, "文件夹目标无效")
		return
	}
	if action == "directory" {
		if s.deps.Runtime == nil || !s.deps.Runtime.LockProjectOperation(c.Request.Context()) {
			core.AbortError(c, http.StatusConflict, "另一个操作仍在进行，请稍候")
			return
		}
		defer s.deps.Runtime.OpUnlock()
		if !s.FileTargetReady("desktop", input.ID) || (s.deps.Jobs != nil && s.deps.Jobs.Busy()) {
			core.AbortError(c, http.StatusConflict, "环境尚未就绪或正在处理其他操作，请稍后重试")
			return
		}
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 20*time.Second)
	defer cancel()
	body, _ := json.Marshal(input)
	if action == "directory" {
		if input.Workspace == "" {
			core.AbortError(c, http.StatusBadRequest, "请选择已打开的项目")
			return
		}
		if s.deps.Projects == nil {
			core.AbortError(c, http.StatusConflict, "项目管理服务不可用")
			return
		}
		workspace, err := s.deps.Projects.ConnectProject(input.Workspace, false)
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		body, _ = json.Marshal(map[string]string{"id": input.ID, "path": s.deps.Projects.CLIWorkspace(workspace)})
	}
	if input.Target == "terminal" {
		c.JSON(http.StatusOK, OKResponse{OK: true, ID: input.ID})
		return
	}
	if input.Target == "browser" {
		if s.deps.GuestAPI == nil || s.deps.Runtime == nil {
			core.AbortError(c, http.StatusConflict, "环境控制不可用")
			return
		}
		token := s.deps.Runtime.GuestCredentials().Token
		data, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/upload-"+action, body)
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		c.Data(http.StatusOK, "application/json", data)
		return
	}
	result, err := s.GuestFiles(ctx, "desktop", http.MethodPost, "/"+action, bytes.NewReader(body), "")
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (s *Service) desktopFileRequests(c *gin.Context) {
	if !s.FileTargetReady("desktop", "") {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
	defer cancel()
	result, err := s.GuestFiles(ctx, "desktop", http.MethodGet, "/requests", nil, "")
	if err != nil {
		// Service/transport failures are not invalid user input. GuestFiles has
		// already logged the bounded diagnostic, including the real exit code.
		core.AbortError(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	s.RememberDesktopDownloads(result)
	s.publishDownloadsResult("desktop", result)
	c.JSON(http.StatusOK, result)
}

// RememberDesktopDownloads registers completed guest exports and strips
// untrusted guest paths from raw desktop poll responses.
// Guest paths are never accepted as arbitrary host paths.
func (s *Service) RememberDesktopDownloads(result map[string]any) {
	items, _ := result["downloads"].([]any)
	downloads := make([]any, 0, len(items))
	for _, value := range items {
		item, _ := value.(map[string]any)
		id, _ := item["id"].(string)
		name, _ := item["name"].(string)
		if !core.IsValidBrowserFileID(id) || !core.BrowserFileName(name) {
			continue
		}
		item["target"] = "desktop"
		s.resolveSharedDesktopDownload(item, id, name)
		downloads = append(downloads, item)
	}
	result["downloads"] = downloads
}

func (s *Service) resolveSharedDesktopDownload(item map[string]any, id, name string) {
	path, _ := item["path"].(string)
	delete(item, "path")
	if item["state"] != "saved" || s.deps.Runtime == nil {
		return
	}
	profile := s.deps.Runtime.Profile()
	// A host receipt survives a change of download directory or a Save As.
	if saved, err := core.ReadSavedDownload(profile, id); err == nil {
		item["name"], item["path"] = saved.Name, saved.Path
		return
	}
	if s.deps.Guest == nil {
		item["state"], item["retryable"], item["error"] = "failed", false, "无法确认这条下载记录的本机保存位置。"
		return
	}
	root := s.deps.Guest.EnvironmentDir()
	if root == "" || !core.ValidGuestDownloadPath(path, root, name) {
		item["state"], item["retryable"], item["error"] = "failed", false, "无法确认这条下载记录的本机保存位置。"
		return
	}
	hostPath := filepath.Join(root, "Downloads", name)
	if err := core.RememberDownload(profile, core.SavedDownload{ID: id, Name: name, Path: hostPath}, true); err != nil {
		item["state"], item["retryable"], item["error"] = "failed", false, "无法记录这次下载的本机保存位置。"
		return
	}
	item["path"] = hostPath
}

func (s *Service) fileInputUpload(c *gin.Context) {
	target, id, name := c.Param("target"), c.Param("id"), c.Query("name")
	if target == "" {
		target = c.Param("action")
	}
	if !validFileTargetID(target, id) || !core.BrowserFileName(name) {
		core.AbortError(c, http.StatusBadRequest, "文件名或上传目标无效")
		return
	}
	if !s.FileTargetReady(target, id) {
		core.AbortError(c, http.StatusConflict, "文件目标已关闭或环境尚未就绪")
		return
	}
	if target == "browser" {
		s.browserUpload(c)
		return
	}
	if c.Request.ContentLength > core.BrowserFileLimit {
		core.AbortError(c, http.StatusRequestEntityTooLarge, "每个文件不能超过 2 GB")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Minute)
	defer cancel()
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, core.BrowserFileLimit)
	uploadBody, _, err := s.sanitizeUpload(name, c.Request.Body, c.Request.ContentLength)
	if err != nil {
		core.AbortError(c, http.StatusBadRequest, "读取上传文件失败")
		return
	}
	result, err := s.GuestFiles(ctx, target, http.MethodPost, "/upload?"+url.Values{"id": {id}, "name": {name}}.Encode(), uploadBody, name)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if target == "terminal" {
		path, _ := result["path"].(string)
		valid := s.deps.Guest != nil && s.deps.Guest.LinuxPathHasPrefix(path, "/home/devuser/.local/share/workbench/attachments/files/") && !strings.ContainsAny(path, "\x00\r\n")
		if !valid {
			core.AbortError(c, http.StatusBadGateway, "文件保存路径无效")
			return
		}
	}
	c.JSON(http.StatusOK, result)
}
