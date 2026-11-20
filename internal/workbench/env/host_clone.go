package env

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/hostimage"
	"github.com/sylvinus/agent-vm/internal/hostproxy"
	"github.com/sylvinus/agent-vm/internal/limaembed"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// HostCloneResponse represents GET /api/environment/guest-systems/clone.
type HostCloneResponse struct {
	Plan                hostimage.Plan `json:"plan"`
	Key                 string         `json:"key"`
	DownloadBytes       int64          `json:"download_bytes"`
	MinimumFreeGiB      int            `json:"minimum_free_gib"`
	FreeGiB             int            `json:"free_gib"`
	InstallationStarted bool           `json:"installation_started"`
	EnoughSpace         bool           `json:"enough_space"`
}

func (s *Service) registerHostCloneRoutes(api *openapi.Group) {
	api.GET("/environment/guest-systems/clone", openapi.Operation{
		OperationID: "getHostClonePlan",
		Summary:     "Resolve host OS image clone plan and required disk space",
		Tags:        []string{"guest-install"},
		Response:    HostCloneResponse{},
	}, s.handleHostClone)
}

func (s *Service) hostClonePlan(ctx context.Context) (hostimage.Plan, error) {
	identity, err := hostimage.Host(ctx)
	if err != nil {
		return hostimage.Plan{}, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return hostimage.Plan{}, err
	}
	var template []byte
	if hostimage.IsLinux(identity.System) {
		template, err = limaembed.ReadImageTemplate(identity.System)
		if err != nil {
			return hostimage.Plan{}, err
		}
	}
	cache := filepath.Join(s.profile, "state", "guest-media", identity.System)
	transport := hostproxy.NewTransport()
	defer transport.CloseIdleConnections()
	return hostimage.Resolve(ctx, identity, cache, filepath.Join(home, "Downloads"), template, transport)
}

func hostCloneSystemReserve(plan hostimage.Plan) int {
	if hostimage.IsLinux(plan.Host.System) {
		return 16
	}
	// Intel stages the full installer inside the new disk in addition to the
	// installed system and development tools.
	if plan.Host.System == "macos" && plan.Host.Arch == "amd64" {
		return 64
	}
	return 32
}

func (s *Service) handleHostClone(c *gin.Context) {
	if !s.hasTrustedView(c) || !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在本机 Cage 窗口选择系统创建方式")
		return
	}
	view, err := s.guestInstallView()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	if !view.Available || (!view.Fresh && view.Pending == nil) {
		core.RequestError(c, s.log, errors.New("当前环境无法创建新的本机系统"))
		return
	}
	if view.Pending != nil && view.Pending.SourceKind == "linux-image" {
		core.RequestError(c, s.log, errors.New("请继续已选择的 Ubuntu 安装，不能改为自动匹配本机系统版本"))
		return
	}
	var plan hostimage.Plan
	if view.Pending != nil && view.Pending.Source.Host.System != "" {
		plan = view.Pending.Source
	} else {
		plan, err = s.hostClonePlan(c.Request.Context())
		if err != nil {
			core.RequestError(c, s.log, err)
			return
		}
	}
	minimumGiB := hostCloneSystemReserve(plan)
	started := view.Pending != nil && !view.Reselect
	if started {
		minimumGiB = 0
	}
	downloadBytes := plan.RemainingBytes(filepath.Join(s.profile, "state", "guest-media", plan.Host.System))
	minimumGiB += int((downloadBytes + (1 << 30) - 1) / (1 << 30))
	freeGiB, measured := host.FreeGiB(filepath.Join(s.profile, "state"))
	c.JSON(http.StatusOK, HostCloneResponse{
		Plan:                plan,
		Key:                 plan.Key(),
		DownloadBytes:       downloadBytes,
		MinimumFreeGiB:      minimumGiB,
		FreeGiB:             freeGiB,
		InstallationStarted: started,
		EnoughSpace:         !measured || freeGiB >= minimumGiB,
	})
}
