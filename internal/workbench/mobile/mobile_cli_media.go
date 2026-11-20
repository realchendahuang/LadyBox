package mobile

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const mobileMediaLimit = 48 << 20
const mobileMediaChunk = 512 << 10

type mediaChunkRequest struct {
	Reference string `json:"reference"`
	Offset    int64  `json:"offset"`
	Version   string `json:"version"`
}

func mediaFileName(workspace, cwd, reference string) (string, error) {
	value, err := url.PathUnescape(reference)
	if err != nil || len(value) > 4096 || value == "" || strings.ContainsRune(value, 0) || strings.HasPrefix(value, "//") {
		return "", fs.ErrInvalid
	}
	root := core.GuestPath(workspace)
	if filepath.IsAbs(value) {
		value = core.GuestPath(value)
	}
	if cwd == "" {
		cwd = root
	}
	if !path.IsAbs(value) {
		value = path.Join(cwd, value)
	}
	name, ok := paths.CutPrefix(path.Clean(value), strings.TrimSuffix(root, "/")+"/")
	if !ok || !fs.ValidPath(name) || strings.ContainsAny(name, ":\\") {
		return "", fs.ErrPermission
	}
	return filepath.Localize(name)
}

// mediaFormat requires both the filename and magic header to match a passive media format.
func mediaFormat(name string, head []byte) string {
	kind := http.DetectContentType(head)
	ext := strings.ToLower(filepath.Ext(name))
	expected := map[string]string{
		".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
		".gif": "image/gif", ".webp": "image/webp", ".webm": "video/webm",
		".mp4": "video/mp4", ".m4v": "video/mp4",
	}
	if kind == expected[ext] {
		return kind
	}
	if ext == ".mov" && len(head) >= 12 && bytes.Equal(head[4:12], []byte("ftypqt  ")) {
		return "video/quicktime"
	}
	return ""
}

func (s *Service) mobileSessionMedia(c *gin.Context) {
	var in mediaChunkRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	view, _, ok := s.authorizedMobileSessionRecord(c)
	if !ok {
		return
	}
	clientMount := s.deps.Projects != nil && s.deps.Projects.IsClientMountPath(view.Workspace)
	if view.Archived || clientMount {
		core.AbortError(c, http.StatusConflict, "此项目当前无法预览文件。")
		return
	}
	if in.Reference == "" || len(in.Reference) > 8192 || in.Offset < 0 || in.Offset >= mobileMediaLimit || (in.Offset != 0 && in.Version == "") {
		core.AbortError(c, http.StatusBadRequest, "预览请求无效。")
		return
	}
	// Use the transcript snapshot already sent to this device. Asset chunks
	// must not trigger a new guest SSH scan of the entire conversation.
	found := false
	for _, turn := range view.Turns {
		if strings.Contains(turn.Text, in.Reference) || strings.Contains(turn.Prompt, in.Reference) {
			found = true
			break
		}
	}
	if !found {
		core.AbortError(c, http.StatusForbidden, "此文件没有出现在会话中。")
		return
	}
	var name string
	var err error
	if s.isWindowsGuest() {
		if s.deps.Projects == nil {
			core.AbortError(c, http.StatusConflict, "Windows 项目连接已撤销，请重新连接项目。")
			return
		}
		_, guestPath, _, lookup := s.deps.Projects.WindowsProjectForHost(view.Workspace)
		if lookup != nil {
			core.AbortError(c, http.StatusConflict, "Windows 项目连接已撤销，请重新连接项目。")
			return
		}
		name, err = windowsMediaFileName(guestPath, view.MediaWorkingDir, in.Reference)
	} else {
		name, err = mediaFileName(s.cliWorkspace(view.Workspace), view.MediaWorkingDir, in.Reference)
	}
	if err != nil {
		core.AbortError(c, http.StatusForbidden, "只能预览当前项目中的媒体文件。")
		return
	}
	canonical, err := paths.Real(view.Workspace)
	if err != nil || !paths.Equal(canonical, paths.Host(view.Workspace)) {
		core.AbortError(c, http.StatusConflict, "项目目录已变化，请重新打开项目。")
		return
	}
	root, err := os.OpenRoot(canonical)
	if err != nil {
		core.AbortError(c, http.StatusNotFound, "项目目录暂时不可用。")
		return
	}
	defer root.Close()
	info, err := root.Stat(name)
	if err != nil || !info.Mode().IsRegular() {
		core.AbortError(c, http.StatusNotFound, "文件已移动或不可读取。")
		return
	}
	file, err := root.Open(name)
	if err != nil {
		core.AbortError(c, http.StatusNotFound, "文件已移动或不可读取。")
		return
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > mobileMediaLimit {
		core.AbortError(c, http.StatusRequestEntityTooLarge, "手机支持预览 48 MiB 以内的非空媒体文件。")
		return
	}
	version := fmt.Sprintf("%x-%x", info.Size(), info.ModTime().UnixNano())
	if in.Offset >= info.Size() || (in.Version != "" && in.Version != version) {
		core.AbortError(c, http.StatusConflict, "文件已变化，请重新加载预览。")
		return
	}
	var head [512]byte
	n, err := file.ReadAt(head[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		core.AbortError(c, http.StatusConflict, "读取文件失败。")
		return
	}
	kind := mediaFormat(name, head[:n])
	if kind == "" {
		core.AbortError(c, http.StatusUnsupportedMediaType, "此文件的格式无法在手机预览。")
		return
	}
	chunk := make([]byte, min(int64(mobileMediaChunk), info.Size()-in.Offset))
	if _, err := file.ReadAt(chunk, in.Offset); err != nil {
		core.AbortError(c, http.StatusConflict, "文件已变化，请重新加载预览。")
		return
	}
	end, err := file.Stat()
	if err != nil || end.Size() != info.Size() || !end.ModTime().Equal(info.ModTime()) {
		core.AbortError(c, http.StatusConflict, "文件已变化，请重新加载预览。")
		return
	}
	c.JSON(http.StatusOK, MediaChunkResponse{MIME: kind, Size: info.Size(), Version: version, Data: chunk})
}
