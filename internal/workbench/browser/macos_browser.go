package browser

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// macBrowserExchange keeps older installed clients compatible with the same
// guest Chrome session and project grants.
func (s *Service) macBrowserExchange(ctx context.Context, request MacBrowserActionRequest) ([]byte, error) {
	client := s.nativeBrowserClient()
	if request.Action == "frame" {
		data, err := client.Request(ctx, http.MethodGet, "/frame", nil)
		if err != nil {
			return nil, err
		}
		var frame struct {
			JPEG          string
			URL           string
			Title         string
			Width, Height int
		}
		if err = json.Unmarshal(data, &frame); err != nil || frame.JPEG == "" {
			return nil, errors.New("请在单个客机浏览器标签中查看画面")
		}
		return json.Marshal(map[string]any{"image": frame.JPEG, "url": frame.URL, "title": frame.Title, "width": frame.Width, "height": frame.Height})
	}
	action := request.Action
	if action == "text" {
		action = "insert-text"
	}
	if action == "editor" {
		_, err := client.Request(ctx, http.MethodPost, "/editor", map[string]string{"workspace": filepath.Base(request.Folder)})
		if err != nil {
			return nil, err
		}
		return []byte(`{"ok":true}`), nil
	}
	return client.Request(ctx, http.MethodPost, "/"+action, request)
}

func (s *Service) macOSBrowserAction(c *gin.Context) {
	if s.deps.Runtime == nil || s.deps.Runtime.MacOSProfile() == nil {
		core.AbortError(c, http.StatusNotFound, "Not found")
		return
	}
	if !s.deps.Runtime.IsReady() || s.deps.Runtime.IsClosing() {
		core.AbortError(c, http.StatusConflict, "请先启动 macOS 客机")
		return
	}
	var request MacBrowserActionRequest
	if !core.ReadJSON(c, &request) {
		return
	}
	// A guest filesystem path is derived only from an already granted host project.
	request.Folder = ""
	switch request.Action {
	case "editor":
		if request.Workspace == "" {
			core.AbortError(c, http.StatusBadRequest, "请先打开项目")
			return
		}
		if !s.deps.Runtime.OpTryLock() {
			core.AbortError(c, http.StatusConflict, "正在处理其他项目操作")
			return
		}
		var project string
		var err error
		if s.deps.Projects != nil {
			project, err = s.deps.Projects.ConnectProject(request.Workspace, false)
		} else {
			err = errors.New("项目管理服务不可用")
		}
		s.deps.Runtime.OpUnlock()
		if err != nil || (s.deps.Projects != nil && s.deps.Projects.IsClientMountPath(project)) {
			core.AbortError(c, http.StatusConflict, "请先打开并授权本机项目")
			return
		}
		user := s.deps.Runtime.MacOSProfile().User
		if s.deps.Projects != nil {
			request.Folder = s.deps.Projects.MacOSProjectPath(user, project)
		}
	case "navigate":
		u, err := url.Parse(request.URL)
		if err != nil || u == nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || len(request.URL) > 4096 {
			core.AbortError(c, http.StatusBadRequest, "请输入 HTTP 或 HTTPS 地址")
			return
		}
	case "text", "key", "click", "wheel", "back", "forward", "frame", "reload":
	default:
		core.AbortError(c, http.StatusBadRequest, "未知的客机浏览器操作")
		return
	}
	request.Workspace = "" // never expose a host pathname to the guest browser
	if len(request.Text) > 8192 || len(request.Key) > 32 || request.X < 0 || request.Y < 0 || request.X > 1140 || request.Y > 700 || request.DX > 2000 || request.DX < -2000 || request.DY > 2000 || request.DY < -2000 {
		core.AbortError(c, http.StatusBadRequest, "输入超出范围")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 28*time.Second)
	defer cancel()
	data, err := s.macBrowserExchange(ctx, request)
	if err != nil {
		core.AbortError(c, http.StatusServiceUnavailable, "无法连接客机里的浏览器，请检查客机运行状态")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Data(http.StatusOK, "application/json", data)
}
