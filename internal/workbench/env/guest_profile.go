package env

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"runtime"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// GuestProfileResponse represents GET /api/environment/guest-profile.
type GuestProfileResponse struct {
	Profile     *guestprofile.Profile     `json:"profile"`
	Editable    bool                      `json:"editable"`
	HostOS      string                    `json:"host_os"`
	Container   bool                      `json:"container"`
	AudioModels []guestprofile.AudioModel `json:"audio_models"`
}

func (s *Service) registerGuestProfileRoutes(api *openapi.Group) {
	api.GET("/environment/guest-profile", openapi.Operation{
		OperationID: "getGuestProfile",
		Summary:     "Get guest hardware/user profile and editability",
		Tags:        []string{"guest-profile"},
		Response:    GuestProfileResponse{},
	}, s.handleGetGuestProfile)
	api.POST("/environment/guest-profile/preview", openapi.Operation{
		OperationID: "previewGuestProfile",
		Summary:     "Validate and preview a candidate guest profile configuration",
		Tags:        []string{"guest-profile"},
		Request:     guestprofile.Options{},
		Response:    guestprofile.Options{},
	}, s.handlePreviewGuestProfile)
}

// LinuxTemplate substitutes Linux guest profile variables into script when running a Linux VM.
func (s *Service) LinuxTemplate(script string) (string, error) {
	if s.macosGuest != nil || s.windowsGuest != nil {
		return script, nil
	}
	p, err := guestprofile.Load(s.profile)
	if err != nil {
		return "", err
	}
	return p.Linux(script), nil
}

// LinuxPathHasPrefix checks whether path starts with the rendered Linux profile prefix.
func (s *Service) LinuxPathHasPrefix(path, prefix string) bool {
	rendered, err := s.LinuxTemplate(prefix)
	return err == nil && strings.HasPrefix(path, rendered)
}

func (s *Service) handleGetGuestProfile(c *gin.Context) {
	if !s.hasTrustedView(c) {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在已信任的 Cage 窗口配置客机")
		return
	}
	p, err := guestprofile.Load(s.profile)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	exists, err := s.hasGuestEnvironment(c.Request.Context())
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, GuestProfileResponse{
		Profile:     p,
		Editable:    p == nil && !exists && !s.Busy(),
		HostOS:      runtime.GOOS,
		Container:   containerenv.Configured(s.profile),
		AudioModels: guestprofile.AudioModels(),
	})
}

func (s *Service) handlePreviewGuestProfile(c *gin.Context) {
	if !s.hasTrustedView(c) {
		core.AbortErrorCode(c, http.StatusForbidden, "trusted_view_required", "请在已信任的 Cage 窗口配置客机")
		return
	}
	var options guestprofile.Options
	if !core.ReadJSON(c, &options) {
		return
	}
	p, err := guestprofile.New(options)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, p.Options)
}

func (s *Service) hasGuestEnvironment(ctx context.Context) (bool, error) {
	if s.macosGuest != nil || s.windowsGuest != nil {
		return true, nil
	}
	if containerenv.Configured(s.profile) {
		environment, err := containerenv.Load(s.profile)
		if err != nil {
			return false, err
		}
		state, err := environment.State(ctx)
		return state.Exists, err
	}
	location, err := cage.GetStorageLocation(s.profile)
	return location.HasEnvironment, err
}

// Called inside the installation operation lock, before any disk is created.
// Legacy environments retain their accounts and settings on ordinary upgrades.
func (s *Service) prepareGuestProfile(options *guestprofile.Options, system string) error {
	platform := "linux"
	switch system {
	case guestos.MacOS:
		platform = "darwin"
	case guestos.Windows11:
		platform = "windows"
	}
	if options != nil {
		if err := options.Validate(); err != nil {
			return err
		}
		if err := options.ValidatePlatform(platform); err != nil {
			return err
		}
		if options.GPUBackend == "virgl" && (runtime.GOOS != "linux" || containerenv.Configured(s.profile)) {
			return errors.New("VirGL 目前仅支持 Linux 主机上的 QEMU 客机")
		}
	}
	p, err := guestprofile.Load(s.profile)
	if err != nil {
		return err
	}
	if p != nil {
		if err := p.Options.ValidatePlatform(platform); err != nil {
			return fmt.Errorf("已保存的配置与所选系统不兼容，请继续安装原系统或创建独立环境：%w", err)
		}
		if options != nil && !options.Matches(p.Options) {
			return errors.New("创建配置已保存，请继续原安装；已有账户和磁盘不会被改名")
		}
		return nil
	}
	exists, err := s.hasGuestEnvironment(s.OperationContext())
	if err != nil {
		return err
	}
	if exists {
		if options != nil {
			return errors.New("已有环境不能直接更换创建配置，请创建独立环境")
		}
		return nil
	}
	o := guestprofile.Options{}
	if options != nil {
		o = *options
		if o.GPUBackend == "virgl" {
			if err := vm.CheckVirGLHost(); err != nil {
				return err
			}
		}
	}
	_, err = guestprofile.CreateForPlatform(s.profile, o, platform)
	return err
}
