package files

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/clipboardfiles"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) sanitizeUpload(name string, body io.Reader, contentLength int64) (io.Reader, int64, error) {
	if s.deps.SanitizeUpload != nil {
		return s.deps.SanitizeUpload(name, body, contentLength)
	}
	return core.MaybeSanitizeUpload(name, body, contentLength)
}

func (s *Service) browserUpload(c *gin.Context) {
	id, name := c.Param("id"), c.Query("name")
	if !core.IsValidBrowserFileID(id) || !core.BrowserFileName(name) {
		core.AbortError(c, http.StatusBadRequest, "文件名或上传窗口无效")
		return
	}
	if c.Request.ContentLength > core.BrowserFileLimit {
		core.AbortError(c, http.StatusRequestEntityTooLarge, "每个文件不能超过 2 GB")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.GuestAPI == nil {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	token := s.deps.Runtime.GuestCredentials().Token
	// Never accept a file without a live chooser owned by the remote browser.
	snapshot, err := s.deps.GuestAPI.GuestAPIWithToken(c.Request.Context(), token, http.MethodGet, "/tabs", nil)
	var state struct {
		Uploads []struct {
			ID string `json:"id"`
		} `json:"uploads"`
	}
	if err != nil || json.Unmarshal(snapshot, &state) != nil {
		core.AbortError(c, http.StatusBadGateway, "无法连接上传窗口")
		return
	}
	found := false
	for _, upload := range state.Uploads {
		if upload.ID == id {
			found = true
		}
	}
	if !found {
		core.AbortError(c, http.StatusConflict, "上传窗口已关闭，请重新点击网页上传按钮")
		return
	}
	query := url.Values{"id": {id}, "name": {name}}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, core.BrowserFileLimit)
	uploadBody, uploadLen, err := s.sanitizeUpload(name, c.Request.Body, c.Request.ContentLength)
	if err != nil {
		core.AbortError(c, http.StatusBadRequest, "读取上传文件失败")
		return
	}
	s.proxyBrowserFile(c, token, http.MethodPost, "/upload-file?"+query.Encode(), uploadBody, uploadLen)
}

func (s *Service) proxyBrowserFile(c *gin.Context, token, method, path string, body io.Reader, length int64) {
	if s.deps.LinuxBrowserFile == nil {
		core.AbortError(c, http.StatusBadGateway, "传递浏览器文件失败：文件传输服务未连接")
		return
	}
	response, err := s.deps.LinuxBrowserFile(c.Request.Context(), token, method, path, body, length)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, usererror.Wrap("传递浏览器文件", err, "请恢复环境连接后核对文件是否已收到，再重新选择文件。").Error())
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		core.AbortError(c, http.StatusBadGateway, core.ServiceHTTPFailure("传递浏览器文件", response.StatusCode).Error())
		return
	}
	if method == http.MethodPost {
		c.Header("Content-Type", "application/json")
		c.Status(http.StatusOK)
		_, _ = io.Copy(c.Writer, io.LimitReader(response.Body, 4096))
		return
	}
	c.Header("Content-Type", "application/octet-stream")
	if contentLen := response.Header.Get("Content-Length"); contentLen != "" {
		c.Header("Content-Length", contentLen)
	}
	c.Status(http.StatusOK)
	_, _ = io.Copy(c.Writer, response.Body)
}

// DownloadInfo resolves browser or desktop download metadata and triggers or
// awaits host-side download persistence for native guests.
func (s *Service) DownloadInfo(ctx context.Context, id string) (core.BrowserDownloadInfo, error) {
	if !core.IsValidBrowserFileID(id) {
		return core.BrowserDownloadInfo{}, errors.New("下载标识无效")
	}
	if s.deps.Runtime == nil {
		return core.BrowserDownloadInfo{}, errors.New("环境尚未就绪")
	}
	profile := s.deps.Runtime.Profile()
	if saved, err := core.ReadSavedDownload(profile, id); err == nil {
		return core.BrowserDownloadInfo{ID: id, Name: saved.Name, Path: saved.Path, State: "saved"}, nil
	}
	if !s.deps.Runtime.IsReady() {
		return core.BrowserDownloadInfo{}, errors.New("请先启动环境或从已保存的位置打开文件")
	}
	token := s.deps.Runtime.GuestCredentials().Token
	item, err := s.guestDownloadInfo(ctx, token, id)
	if err != nil {
		return core.BrowserDownloadInfo{}, err
	}
	if item.State == "saved" {
		if s.deps.Guest == nil {
			return core.BrowserDownloadInfo{}, errors.New("工作区目录不可用")
		}
		root := s.deps.Guest.EnvironmentDir()
		validDownloadPath := core.ValidGuestDownloadPath(item.Path, root, item.Name)
		if !validDownloadPath && root != "" && core.BrowserDownloadName(item.Name) {
			expectedHost := filepath.Clean(filepath.Join(root, "Downloads", item.Name))
			if filepath.Clean(item.Path) == expectedHost {
				validDownloadPath = true
			}
		}
		if root == "" || !validDownloadPath {
			return core.BrowserDownloadInfo{}, errors.New("下载保存位置无效")
		}
		item.Path = filepath.Join(root, "Downloads", item.Name)
		_ = clipboardfiles.ApplyQuarantine(item.Path)
		if err = core.RememberDownload(profile, core.SavedDownload{ID: id, Name: item.Name, Path: item.Path}, true); err != nil {
			return core.BrowserDownloadInfo{}, err
		}
	} else {
		item.Path = ""
	}
	return item, nil
}

// The native bridge carries only a download ID. Resolve it from the producing
// service even after a controller restart or before the first UI poll.
func (s *Service) guestDownloadInfo(ctx context.Context, token, id string) (core.BrowserDownloadInfo, error) {
	var failures []error
	for _, target := range []string{"browser", "desktop"} {
		var data []byte
		var err error
		if target == "browser" {
			if s.deps.GuestAPI == nil {
				failures = append(failures, errors.New("浏览器控制不可用"))
				continue
			}
			data, err = s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodGet, "/tabs", nil)
		} else {
			var result map[string]any
			result, err = s.GuestFiles(ctx, "desktop", http.MethodGet, "/requests", nil, "")
			if err == nil {
				data, err = json.Marshal(result)
			}
		}
		if err != nil {
			failures = append(failures, err)
			continue
		}
		var state struct {
			Downloads []core.BrowserDownloadInfo `json:"downloads"`
		}
		if json.Unmarshal(data, &state) != nil {
			failures = append(failures, errors.New("下载列表无效"))
			continue
		}
		for _, item := range state.Downloads {
			if item.ID == id {
				if !core.BrowserDownloadName(item.Name) {
					return core.BrowserDownloadInfo{}, errors.New("下载文件记录无效")
				}
				item.Target = target
				return item, nil
			}
		}
	}
	if len(failures) != 0 {
		return core.BrowserDownloadInfo{}, errors.Join(failures...)
	}
	return core.BrowserDownloadInfo{}, errors.New("下载记录已不存在，请从原应用重新下载")
}

func (s *Service) browserDownload(c *gin.Context) {
	action := c.Param("action")
	if action != "" && action != "content" {
		core.AbortError(c, http.StatusNotFound, "Not found")
		return
	}
	item, err := s.DownloadInfo(c.Request.Context(), c.Param("id"))
	if err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	if action != "content" {
		c.JSON(http.StatusOK, item)
		return
	}
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": item.Name}))
	if item.Path != "" {
		allowedRoot := ""
		if s.deps.Guest != nil {
			allowedRoot = s.deps.Guest.EnvironmentDir()
		}
		file, err := openDownloadedFileInRoot(item.Path, allowedRoot)
		if err != nil {
			core.AbortError(c, http.StatusNotFound, "文件已移动、删除或暂时无法读取")
			return
		}
		defer file.Close()
		info, _ := file.Stat()
		http.ServeContent(c.Writer, c.Request, item.Name, info.ModTime(), cancelableDownload{ReadSeeker: file, ctx: c.Request.Context()})
		return
	}
	if item.State != "failed" || !item.Retryable {
		core.AbortError(c, http.StatusConflict, "文件尚未下载完成或已不可用")
		return
	}
	if item.Target != "browser" {
		core.AbortError(c, http.StatusConflict, "请先在下载列表中重试保存后再导出此文件")
		return
	}
	if s.deps.Runtime == nil {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	token := s.deps.Runtime.GuestCredentials().Token
	s.proxyBrowserFile(c, token, http.MethodGet, "/download-file?id="+url.QueryEscape(item.ID), nil, c.Request.ContentLength)
}

type cancelableDownload struct {
	io.ReadSeeker
	ctx context.Context
}

func (reader cancelableDownload) Read(buffer []byte) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	return reader.ReadSeeker.Read(buffer)
}

// A file replaced by a symlink must not turn a download action into an arbitrary
// host read. The selected file and its immediate directory are checked against
// the resolved download root so symlinked parent storage volumes remain supported
// while refusing any symlink swap inside Downloads.
func openDownloadedFile(path string) (*os.File, error) {
	return openDownloadedFileInRoot(path, "")
}

func openDownloadedFileInRoot(path, allowedRoot string) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() {
		return nil, errors.New("下载文件不可用")
	}
	dir := filepath.Dir(path)
	dirInfo, err := os.Lstat(dir)
	if err != nil || !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("下载目录已被替换")
	}
	resolvedParent, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	if allowedRoot != "" {
		resolvedRoot, err := filepath.EvalSymlinks(allowedRoot)
		if err != nil {
			return nil, errors.New("下载目录不可用")
		}
		rel, err := filepath.Rel(filepath.Clean(resolvedRoot), filepath.Clean(resolvedParent))
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return nil, errors.New("下载目录已被替换")
		}
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil || !os.SameFile(before, after) {
		_ = file.Close()
		return nil, errors.New("下载文件已变化")
	}
	return file, nil
}
