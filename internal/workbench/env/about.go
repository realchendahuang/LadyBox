package env

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/appupdate"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func (s *Service) registerAboutRoutes(api *openapi.Group) {
	api.GET("/client/about", openapi.Operation{
		OperationID: "getClientAbout",
		Summary:     "Get current workbench build metadata",
		Tags:        []string{"about"},
		Response:    version.Build{},
	}, s.handleGetAbout)
	api.POST("/client/about", openapi.Operation{
		OperationID: "checkClientAbout",
		Summary:     "Check for workbench application updates",
		Tags:        []string{"about"},
		Response:    appupdate.AboutCheck{},
	}, s.handleCheckAbout)
}

func (s *Service) handleGetAbout(c *gin.Context) {
	c.JSON(http.StatusOK, version.CurrentBuild())
}

func (s *Service) handleCheckAbout(c *gin.Context) {
	path := s.appUpdateConfigPath
	if path == "" {
		path = s.configPath
	}
	c.JSON(http.StatusOK, appupdate.CheckAbout(c.Request.Context(), path))
}
