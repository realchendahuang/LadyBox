package browser

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) browserPreferences(c *gin.Context) {
	if c.Request.Method == http.MethodGet {
		home := ""
		if s.deps.Preferences != nil {
			home = s.deps.Preferences.BrowserHomeURL()
		}
		c.JSON(http.StatusOK, BrowserPreferencesDTO{BrowserHomeURL: home})
		return
	}
	var input BrowserPreferencesDTO
	if !core.ReadJSON(c, &input) {
		return
	}
	s.saveBrowserHome(c, input.BrowserHomeURL)
}

func (s *Service) saveBrowserHome(c *gin.Context, value string) {
	home, err := core.ValidateBrowserHome(value)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		core.AbortError(c, http.StatusConflict, "环境正在执行其他操作，请稍后保存")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if s.deps.Runtime.IsClosing() {
		core.AbortError(c, http.StatusServiceUnavailable, "服务正在关闭")
		return
	}
	previousHome := ""
	if s.deps.Preferences != nil {
		previousHome = s.deps.Preferences.BrowserHomeURL()
	}
	ready := s.deps.Runtime.IsReady()
	if ready {
		if err = s.SetBrowserHome(c.Request.Context(), home); err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
	}
	if s.deps.Preferences == nil || s.deps.Preferences.SaveBrowserHomeURL(home) != nil {
		if ready {
			_ = s.SetBrowserHome(c.Request.Context(), previousHome)
		}
		core.RequestError(c, s.logger, errors.New("保存浏览器设置失败，请重试"))
		return
	}
	c.JSON(http.StatusOK, BrowserPreferencesDTO{BrowserHomeURL: home})
}

func (s *Service) browserExtensionUpload(c *gin.Context) {
	const limit = 32 << 20
	if c.Request.ContentLength > limit {
		core.AbortError(c, http.StatusRequestEntityTooLarge, "扩展 ZIP 不能超过 32 MB")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
	if s.isNativeGuest() {
		data, err := s.nativeBrowserClient().UploadExtension(c.Request.Context(), c.Request.Body, c.Request.ContentLength)
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		c.Data(http.StatusOK, "application/json", data)
		return
	}
	token := s.deps.Runtime.GuestCredentials().Token
	response, err := s.browserClient().file(c.Request.Context(), token, http.MethodPost, "/extensions-upload", c.Request.Body, c.Request.ContentLength)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "扩展上传中断，请重试")
		return
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, browserResponseLimit+1))
	if err != nil || len(data) > browserResponseLimit {
		core.AbortError(c, http.StatusBadGateway, "扩展包响应无效，请重试")
		return
	}
	if response.StatusCode != http.StatusOK {
		var failure struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &failure)
		if failure.Error == "" {
			failure.Error = "扩展包读取失败，请选择有效的扩展 ZIP"
		}
		core.AbortError(c, http.StatusBadRequest, failure.Error)
		return
	}
	c.Data(http.StatusOK, "application/json", data)
}
