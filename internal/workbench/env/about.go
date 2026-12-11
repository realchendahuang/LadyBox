package env

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/appupdate"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// AboutPreferencesRequest updates local desktop update preferences.
type AboutPreferencesRequest struct {
	UpdateChannel string `json:"updateChannel"`
}

func (s *Service) registerAboutRoutes(api *openapi.Group) {
	api.GET("/client/about", openapi.Operation{
		OperationID: "getClientAbout",
		Summary:     "Get current workbench build metadata and update channel",
		Tags:        []string{"about"},
		Response:    appupdate.AboutBuild{},
	}, s.handleGetAbout)
	api.POST("/client/about", openapi.Operation{
		OperationID: "checkClientAbout",
		Summary:     "Check for workbench application updates",
		Tags:        []string{"about"},
		Response:    appupdate.AboutCheck{},
	}, s.handleCheckAbout)
	api.PUT("/client/about", openapi.Operation{
		OperationID: "updateClientAbout",
		Summary:     "Update local desktop application update channel",
		Tags:        []string{"about"},
		Request:     AboutPreferencesRequest{},
		Response:    appupdate.AboutBuild{},
	}, s.handleUpdateAbout)
}

func (s *Service) effectiveAppUpdateConfigPath() string {
	if s.appUpdateConfigPath != "" {
		return s.appUpdateConfigPath
	}
	return s.configPath
}

func (s *Service) handleGetAbout(c *gin.Context) {
	c.JSON(http.StatusOK, appupdate.CurrentAboutBuild(s.effectiveAppUpdateConfigPath()))
}

func (s *Service) handleCheckAbout(c *gin.Context) {
	c.JSON(http.StatusOK, appupdate.CheckAbout(c.Request.Context(), s.effectiveAppUpdateConfigPath()))
}

func (s *Service) handleUpdateAbout(c *gin.Context) {
	var req AboutPreferencesRequest
	if !core.ReadJSON(c, &req, 4<<10) {
		return
	}
	ch, ok := appupdate.ParseChannel(req.UpdateChannel)
	if !ok {
		core.RequestError(c, s.log, errors.New("更新通道无效，仅支持正式版（stable）或测试版（prerelease）"))
		return
	}
	path := s.effectiveAppUpdateConfigPath()
	if err := appupdate.WriteChannel(path, ch); err != nil {
		if s.log != nil {
			s.log.Error("save update channel failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "更新通道设置未能保存，请重试")
		return
	}
	c.JSON(http.StatusOK, appupdate.CurrentAboutBuild(path))
}
