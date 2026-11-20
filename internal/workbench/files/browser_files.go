package files

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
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
	if s.isNativeGuest() {
		if s.deps.NativeBrowserFile == nil {
			core.AbortError(c, http.StatusNotImplemented, "原生浏览器文件传输尚未接通")
			return
		}
		s.deps.NativeBrowserFile(c, method, path, body)
		return
	}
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
	if s.isNativeGuest() {
		if item.State != "saved" && !(item.State == "failed" && item.Retryable) {
			item.Path = ""
			return item, nil
		}
		transfer, err := s.StartNativeDownload(item)
		if err != nil {
			return core.BrowserDownloadInfo{}, err
		}
		select {
		case <-ctx.Done():
			return core.BrowserDownloadInfo{}, ctx.Err()
		case <-transfer.done:
		}
		if transfer.err != nil {
			return core.BrowserDownloadInfo{}, transfer.err
		}
		saved, err := core.ReadSavedDownload(profile, id)
		return core.BrowserDownloadInfo{ID: id, Target: item.Target, Name: saved.Name, Path: saved.Path, State: "saved"}, err
	}
	if item.State == "saved" {
		if s.deps.Guest == nil {
			return core.BrowserDownloadInfo{}, errors.New("工作区目录不可用")
		}
		root := s.deps.Guest.EnvironmentDir()
		expected := strings.TrimRight(core.GuestPath(root), "/") + "/Downloads/" + item.Name
		if item.Path != expected {
			return core.BrowserDownloadInfo{}, errors.New("下载保存位置无效")
		}
		item.Path = filepath.Join(root, "Downloads", item.Name)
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

// StartNativeDownload begins a bounded asynchronous host-copy download for item
// on macOS/Windows guests, returning any active or previous slot for item.ID.
// The native guest owns the source file. Only a completed, recorded host copy
// may appear as saved in the common workbench or be opened by a native shell.
func (s *Service) StartNativeDownload(item core.BrowserDownloadInfo) (*nativeDownload, error) {
	if !core.IsValidBrowserFileID(item.ID) || !core.BrowserDownloadName(item.Name) {
		return nil, errors.New("下载文件记录无效")
	}
	s.mu.Lock()
	current := s.nativeDownloads[item.ID]
	s.mu.Unlock()
	if current != nil {
		return current, nil
	}
	if s.deps.Runtime == nil {
		return nil, errors.New("环境尚未就绪")
	}
	if opLock := s.deps.Runtime.OpLocker(); opLock != nil {
		opLock.Lock()
		defer opLock.Unlock()
	}
	if !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
		return nil, core.ServiceHTTPFailure("准备下载", http.StatusConflict)
	}
	ctx, finish, err := s.deps.Runtime.BeginActivity(s.deps.Runtime.LifetimeContext())
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	stopBg := context.AfterFunc(s.bgCtx, cancel)

	s.mu.Lock()
	if current = s.nativeDownloads[item.ID]; current != nil {
		s.mu.Unlock()
		stopBg()
		cancel()
		finish()
		return current, nil
	}
	if s.nativeDownloads == nil {
		s.nativeDownloads = make(map[string]*nativeDownload)
		s.nativeDownloadSlots = make(chan struct{}, 2)
	}
	current = &nativeDownload{item: item, done: make(chan struct{})}
	s.nativeDownloads[item.ID] = current
	s.nativeDownloadRevision++
	slots := s.nativeDownloadSlots
	s.mu.Unlock()

	savingSnapshot := item
	savingSnapshot.State, savingSnapshot.Path, savingSnapshot.Retryable, savingSnapshot.Error = "saving", "", false, ""
	s.publishDownloadItem(savingSnapshot)

	s.transfers.Go(func() error {
		defer stopBg()
		defer cancel()
		defer finish()
		defer func() {
			close(current.done)
			s.mu.Lock()
			s.nativeDownloadRevision++
			if current.err == nil && s.nativeDownloads[item.ID] == current {
				delete(s.nativeDownloads, item.ID)
			}
			s.mu.Unlock()
			converted := s.NativeDownloadForHost(item)
			if current.err != nil {
				converted.State, converted.Retryable = "failed", true
				converted.Error = usererror.Display("保存下载到本机", current.err, "请恢复环境连接或检查下载目录空间，再点击重试。").Error()
			}
			s.publishDownloadItem(converted)
		}()
		dlCtx, dlCancel := context.WithTimeout(ctx, 30*time.Minute)
		defer dlCancel()
		select {
		case <-dlCtx.Done():
			current.err = dlCtx.Err()
			return nil
		case slots <- struct{}{}:
		}
		defer func() { <-slots }()
		current.err = s.saveNativeDownload(dlCtx, item)
		return nil
	})
	return current, nil
}

// RetryNativeDownload removes a failed download slot for id and restarts it.
func (s *Service) RetryNativeDownload(id string) (bool, error) {
	s.mu.Lock()
	transfer := s.nativeDownloads[id]
	if transfer == nil {
		s.mu.Unlock()
		return false, nil
	}
	select {
	case <-transfer.done:
		delete(s.nativeDownloads, id)
	default:
		s.mu.Unlock()
		return true, nil
	}
	s.mu.Unlock()
	_, err := s.StartNativeDownload(transfer.item)
	return true, err
}

// NativeDownloadRevision returns the monotonic counter bumped on download state changes.
func (s *Service) NativeDownloadRevision() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.nativeDownloadRevision
}

// DiscardMissingNativeDownloads prunes retired browser download entries absent from records.
func (s *Service) DiscardMissingNativeDownloads(records []core.BrowserDownloadInfo) {
	visible := make(map[string]bool, len(records))
	for _, record := range records {
		visible[record.ID] = true
	}
	s.discardMissingNativeDownloads("browser", visible)
}

func (s *Service) discardMissingNativeDownloads(target string, visible map[string]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, transfer := range s.nativeDownloads {
		if (transfer.item.Target == "desktop") != (target == "desktop") || visible[id] {
			continue
		}
		select {
		case <-transfer.done:
			delete(s.nativeDownloads, id)
		default:
		}
	}
}

// NativeDownloadForHost resolves a guest download entry into its host-verified status and path.
func (s *Service) NativeDownloadForHost(item core.BrowserDownloadInfo) core.BrowserDownloadInfo {
	item.Path = ""
	if s.deps.Runtime == nil {
		return item
	}
	profile := s.deps.Runtime.Profile()
	if saved, err := core.ReadSavedDownload(profile, item.ID); err == nil {
		item.Name, item.Path, item.State, item.Retryable = saved.Name, saved.Path, "saved", false
		item.Error = ""
		return item
	}
	if item.State != "saved" && !(item.State == "failed" && item.Retryable) {
		return item
	}
	transfer, err := s.StartNativeDownload(item)
	if err == nil {
		select {
		case <-transfer.done:
			err = transfer.err
			if err == nil {
				saved, readErr := core.ReadSavedDownload(profile, item.ID)
				if readErr == nil {
					item.Name, item.Path, item.State, item.Retryable = saved.Name, saved.Path, "saved", false
					item.Error = ""
					return item
				}
				err = readErr
			}
		default:
			item.State, item.Retryable = "saving", false
			item.Error = ""
			return item
		}
	}
	item.State, item.Retryable = "failed", true
	item.Error = usererror.Display("保存下载到本机", err, "请恢复环境连接或检查下载目录空间，再点击重试。").Error()
	return item
}

func (s *Service) saveNativeDownload(ctx context.Context, item core.BrowserDownloadInfo) error {
	profile := s.deps.Runtime.Profile()
	if _, err := core.ReadSavedDownload(profile, item.ID); err == nil {
		return nil
	}
	var source io.ReadCloser
	var size int64
	var name string
	var err error
	if item.Target == "desktop" {
		source, size, name, err = s.openNativeDesktopDownload(ctx, item.ID)
	} else {
		if s.deps.NativeBrowserDownload == nil {
			return errors.New("原生浏览器下载不可用")
		}
		source, size, name, err = s.deps.NativeBrowserDownload(ctx, item.ID)
	}
	if err != nil {
		return err
	}
	defer source.Close()
	if name != item.Name {
		return errors.New("下载文件记录已变化，请刷新下载列表")
	}
	envDir := ""
	if s.deps.Guest != nil {
		envDir = s.deps.Guest.EnvironmentDir()
	}
	if envDir == "" {
		envDir = core.EnvironmentWorkspace(profile)
	}
	workspace, err := core.ValidateWorkspace(envDir, profile)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.Mkdir("Downloads", 0700); err != nil && !os.IsExist(err) {
		return err
	}
	directory, err := root.Lstat("Downloads")
	if err != nil || !directory.IsDir() {
		return errors.New("默认下载目录无效，请选择有效的下载暂存文件夹")
	}
	downloads, err := root.OpenRoot("Downloads")
	if err != nil {
		return err
	}
	defer downloads.Close()
	temporary := ".cage-download-" + uuid.NewString() + ".part"
	file, err := downloads.OpenFile(temporary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() { _ = downloads.Remove(temporary) }()
	count, err := io.Copy(file, source)
	if err == nil && count != size {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		err = file.Sync()
	}
	written, statErr := file.Stat()
	err = errors.Join(err, statErr)
	err = errors.Join(err, file.Close())
	if err != nil {
		return err
	}
	for attempt := 0; attempt < 1000; attempt++ {
		candidate := name
		if attempt != 0 {
			extension := filepath.Ext(name)
			candidate = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, extension), attempt, extension)
		}
		// Match the Linux save-download helper's exclusive publication. A
		// simultaneous download or an existing filename wins without replacement.
		if err = downloads.Link(temporary, candidate); os.IsExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		saved := core.SavedDownload{ID: item.ID, Name: candidate, Path: filepath.Join(workspace, "Downloads", candidate)}
		removePublished := func() {
			if current, err := downloads.Lstat(candidate); err == nil && os.SameFile(written, current) {
				_ = downloads.Remove(candidate)
			}
		}
		published, openErr := openDownloadedFile(saved.Path)
		if openErr != nil {
			removePublished()
			return openErr
		}
		current, statErr := published.Stat()
		_ = published.Close()
		if statErr != nil || !os.SameFile(written, current) {
			removePublished()
			return errors.New("下载保存位置已变化，请重新保存")
		}
		if err = core.RememberDownload(profile, saved, true); err != nil {
			removePublished()
			return err
		}
		return nil
	}
	return errors.New("默认下载目录中的同名文件过多，请整理后重试")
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
		file, err := openDownloadedFile(item.Path)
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
// host read. The selected file is checked again after opening it.
func openDownloadedFile(path string) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() {
		return nil, errors.New("下载文件不可用")
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	if filepath.Clean(parent) != filepath.Clean(filepath.Dir(path)) {
		return nil, errors.New("下载目录已被替换")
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
