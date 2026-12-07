package providers

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// RegisterRoutes mounts all /api/providers* endpoints onto the OpenAPI 3.1 registry and Gin router.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	g := r.Group("/api/providers")

	g.GET("", openapi.Operation{
		OperationID: "listProviders",
		Summary:     "List configured custom Claude Code providers, built-in presets, active mode, and bridge status",
		Tags:        []string{"providers"},
		Response:    ProvidersListResponse{},
	}, s.handleList)

	g.POST("", openapi.Operation{
		OperationID: "createProvider",
		Summary:     "Create a new custom Claude Code provider profile stored privately on host",
		Tags:        []string{"providers"},
		Request:     ProviderUpsertRequest{},
		Response:    ProviderMutationResponse{},
		StatusCode:  http.StatusCreated,
		Errors:      []int{http.StatusBadRequest, http.StatusInternalServerError},
	}, s.handleCreate)

	g.POST("/deactivate", openapi.Operation{
		OperationID: "deactivateProvider",
		Summary:     "Stop the host provider bridge and switch Claude Code back to official subscription mode",
		Tags:        []string{"providers"},
		Response:    ProviderDeactivateResponse{},
		Errors:      []int{http.StatusInternalServerError},
	}, s.handleDeactivate)

	g.POST("/test", openapi.Operation{
		OperationID: "testProviderDraft",
		Summary:     "Probe an unsaved custom provider draft from host for reachability, latency, and /v1/models discovery",
		Tags:        []string{"providers"},
		Request:     ProviderTestRequest{},
		Response:    ProviderTestResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.handleTestDraft)

	g.PUT("/:id", openapi.Operation{
		OperationID: "updateProvider",
		Summary:     "Update an existing custom provider profile (preserving API key when omitted unless clear_api_key is set)",
		Tags:        []string{"providers"},
		Request:     ProviderUpsertRequest{},
		Response:    ProviderMutationResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusBadGateway, http.StatusInternalServerError},
	}, s.handleUpdate)

	g.DELETE("/:id", openapi.Operation{
		OperationID: "deleteProvider",
		Summary:     "Delete a custom provider profile, safely falling back to subscription mode if currently active",
		Tags:        []string{"providers"},
		Response:    ProviderDeleteResponse{},
		Errors:      []int{http.StatusNotFound, http.StatusInternalServerError},
	}, s.handleDelete)

	g.POST("/:id/activate", openapi.Operation{
		OperationID: "activateProvider",
		Summary:     "Activate a custom provider, start single-origin host bridge + SSH reverse tunnel, write isolated guest config, and restart ws-ide",
		Tags:        []string{"providers"},
		Response:    ProviderActivateResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusBadGateway, http.StatusInternalServerError},
	}, s.handleActivate)

	g.POST("/:id/model", openapi.Operation{
		OperationID: "switchProviderModel",
		Summary:     "Switch the active default model for a custom provider with zero-restart HostBridge hot-swap when currently active",
		Tags:        []string{"providers"},
		Request:     SwitchProviderModelRequest{},
		Response:    SwitchProviderModelResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusBadGateway, http.StatusInternalServerError},
	}, s.handleSwitchModel)

	g.POST("/:id/test", openapi.Operation{
		OperationID: "testProvider",
		Summary:     "Probe a saved custom provider from host for reachability, latency, and /v1/models discovery",
		Tags:        []string{"providers"},
		Request:     ProviderTestRequest{},
		Response:    ProviderTestResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound},
	}, s.handleTestSaved)
}

func writeDomainError(c *gin.Context, err error) {
	var httpErr core.HTTPStatusError
	if errors.As(err, &httpErr) {
		core.AbortError(c, httpErr.HTTPStatus(), err.Error())
		return
	}
	core.AbortError(c, http.StatusInternalServerError, err.Error())
}

func (s *Service) handleList(c *gin.Context) {
	c.JSON(http.StatusOK, s.List())
}

func (s *Service) handleCreate(c *gin.Context) {
	var req ProviderUpsertRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.Create(req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusCreated, resp)
}

func (s *Service) handleUpdate(c *gin.Context) {
	var req ProviderUpsertRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.Update(c.Request.Context(), c.Param("id"), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleDelete(c *gin.Context) {
	resp, err := s.Delete(c.Request.Context(), c.Param("id"))
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleActivate(c *gin.Context) {
	resp, err := s.Activate(c.Request.Context(), c.Param("id"))
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleSwitchModel(c *gin.Context) {
	var req SwitchProviderModelRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.SwitchModel(c.Request.Context(), c.Param("id"), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleDeactivate(c *gin.Context) {
	resp, err := s.Deactivate(c.Request.Context())
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleTestDraft(c *gin.Context) {
	var req ProviderTestRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.TestDraft(c.Request.Context(), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (s *Service) handleTestSaved(c *gin.Context) {
	var req *ProviderTestRequest
	if c.Request.ContentLength != 0 {
		var body ProviderTestRequest
		if !core.ReadJSON(c, &body) {
			return
		}
		req = &body
	}
	resp, err := s.TestSaved(c.Request.Context(), c.Param("id"), req)
	if err != nil {
		writeDomainError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}
