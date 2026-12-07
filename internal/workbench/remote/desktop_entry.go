package remote

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var desktopOwnerPollInterval = 250 * time.Millisecond

// DesktopOwnerRequest registers a desktop shell window PID using the controller launcher token,
// and optionally passes the host Electron embedded browser control endpoint for hot-reconnect.
type DesktopOwnerRequest struct {
	Token            string `json:"token"`
	PID              int    `json:"pid"`
	HostBrowserURL   string `json:"host_browser_url,omitempty"`
	HostBrowserToken string `json:"host_browser_token,omitempty"`
	HostBrowserMode  string `json:"host_browser_mode,omitempty"`
}

func envHostBrowserTuple() (rawURL, token, mode string) {
	rawURL = strings.TrimSpace(os.Getenv("CAGE_HOST_BROWSER_URL"))
	if rawURL == "" {
		rawURL = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_URL"))
	}
	token = strings.TrimSpace(os.Getenv("CAGE_HOST_BROWSER_TOKEN"))
	if token == "" {
		token = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_TOKEN"))
	}
	mode = strings.TrimSpace(os.Getenv("CAGE_HOST_BROWSER_MODE"))
	if mode == "" {
		mode = strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_MODE"))
	}
	if mode == "" && rawURL != "" && token != "" {
		mode = "electron"
	}
	return rawURL, token, mode
}

// DesktopOwnerResponse acknowledges desktop window ownership registration.
type DesktopOwnerResponse struct {
	OK bool `json:"ok"`
}

// HandoffStoppingResponse confirms that the gateway or client-only process is shutting down.
type HandoffStoppingResponse struct {
	Stopping bool `json:"stopping"`
}

// DesktopHelperConfig routes native calls that captured a selected connection.
// Plain CLI operations and older clients using the legacy "local" identity
// continue to address the original workload profile.
func DesktopHelperConfig(fullConfig, connection string) string {
	if connection != "" && connection != "local" {
		entry := core.DesktopConfigPath(fullConfig)
		if _, err := os.Lstat(filepath.Join(filepath.Dir(entry), "control.json")); !os.IsNotExist(err) {
			return entry
		}
	}
	return fullConfig
}

// DesktopEntry attaches to or launches the desktop-entry gateway process for fullConfig.
func DesktopEntry(fullConfig string, opts DesktopOptions) (DesktopResult, error) {
	// Explicit legacy recovery opens its own already-authenticated UI so the
	// user can save active work before switching backend versions.
	if opts.UseExisting {
		c, err := core.ConnectController(filepath.Dir(fullConfig))
		if err == nil {
			defer c.Close()
			want, err := core.CurrentController()
			if err != nil {
				return DesktopResult{}, err
			}
			if !want.Matches(c.Launch.Controller) {
				return DesktopResult{
					Status:     "existing",
					URL:        c.Launch.URL,
					IDEPort:    c.Launch.IDEPort,
					IDEOrigin:  c.Launch.IDEOrigin,
					Controller: c.Launch.Controller,
					Legacy:     c.Launch.Controller.Protocol == 0,
				}, nil
			}
		} else if !errors.Is(err, core.ErrControllerUnavailable) {
			return DesktopResult{}, err
		}
	}
	if opts.CompleteUpdate {
		if _, err := PrepareDesktopUpdate(fullConfig, true); err != nil {
			return DesktopResult{}, err
		}
		opts.CompleteUpdate = false
	}
	profile := filepath.Dir(core.DesktopConfigPath(fullConfig))
	owner := 0
	if value := os.Getenv("CAGE_DESKTOP_OWNER_PID"); value != "" {
		var err error
		if owner, err = strconv.Atoi(value); err != nil || owner < 2 {
			return DesktopResult{}, errors.New("桌面窗口进程标识无效")
		}
	}
	result, err := desktopLaunch(profile, true, opts, func() error {
		if err := host.EnsurePrivateDir(profile); err != nil {
			return err
		}
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		cmd := exec.Command(exe, "serve-desktop")
		cmd.Dir = profile
		cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+fullConfig)
		if _, explicit := os.LookupEnv("AGENT_VM_NOTIFY"); !explicit {
			cmd.Env = append(cmd.Env, "AGENT_VM_NOTIFY=0")
		}
		core.DetachController(cmd)
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	})
	if err != nil || owner == 0 || result.URL == "" {
		return result, err
	}
	c, err := core.ConnectController(profile)
	if err != nil {
		return DesktopResult{}, err
	}
	defer c.Close()
	if !c.Launch.DesktopGateway || c.Launch.Controller.PID != result.Controller.PID {
		return DesktopResult{}, errors.New("桌面连接服务身份不匹配")
	}
	ownerPayload := map[string]any{"token": c.Record.Token, "pid": owner}
	if hbURL, hbToken, hbMode := envHostBrowserTuple(); hbURL != "" && hbToken != "" {
		ownerPayload["host_browser_url"] = hbURL
		ownerPayload["host_browser_token"] = hbToken
		if hbMode != "" {
			ownerPayload["host_browser_mode"] = hbMode
		}
	}
	code, err := c.Call("POST", "/api/desktop-owner", ownerPayload, nil)
	if err != nil || code != http.StatusOK {
		return DesktopResult{}, errors.New("无法关联桌面窗口和连接服务")
	}
	return result, nil
}

// RegisterDesktopOwner records a live desktop shell PID that keeps the desktop-entry gateway alive.
func (s *Service) RegisterDesktopOwner(c *gin.Context) {
	if s.deps.Runtime != nil && !s.deps.Runtime.IsDesktopEntry() {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	var input DesktopOwnerRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.VerifyLauncherToken(c, input.Token, s.launcherToken()) {
		return
	}
	if input.PID < 2 || !core.ProcessExists(input.PID) {
		core.AbortError(c, http.StatusForbidden, "桌面窗口身份无效")
		return
	}
	s.ownerMu.Lock()
	if s.isClosing() {
		s.ownerMu.Unlock()
		core.AbortError(c, http.StatusConflict, "桌面入口正在退出")
		return
	}
	if s.windowOwners == nil {
		s.windowOwners = make(map[int]bool)
	}
	s.windowOwners[input.PID] = true
	s.ownerMu.Unlock()

	if hbURL := strings.TrimSpace(input.HostBrowserURL); hbURL != "" && strings.TrimSpace(input.HostBrowserToken) != "" {
		if s.desktop != nil && s.desktop.local != nil {
			if syncer, ok := s.desktop.local.(desktopLocalHostBrowserSyncer); ok {
				if err := syncer.SyncHostBrowser(c.Request.Context(), hbURL, strings.TrimSpace(input.HostBrowserToken), strings.TrimSpace(input.HostBrowserMode)); err != nil {
					s.logger.Warn("sync host browser config to local controller failed", slog.Any("error", err))
				}
			}
		}
	}
	c.JSON(http.StatusOK, DesktopOwnerResponse{OK: true})
}

func (s *Service) watchDesktopOwners(ctx context.Context) error {
	// The native process also supplies its PID to a newly launched gateway.
	// This covers a window killed before it can finish registering via HTTP.
	initial, _ := strconv.Atoi(os.Getenv("CAGE_DESKTOP_OWNER_PID"))
	if initial > 1 {
		s.ownerMu.Lock()
		if s.windowOwners == nil {
			s.windowOwners = make(map[int]bool)
		}
		s.windowOwners[initial] = true
		s.ownerMu.Unlock()
	}
	ticker := time.NewTicker(desktopOwnerPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			s.ownerMu.Lock()
			hadOwners := len(s.windowOwners) > 0
			for pid := range s.windowOwners {
				if !core.ProcessExists(pid) {
					delete(s.windowOwners, pid)
				}
			}
			exit := hadOwners && len(s.windowOwners) == 0
			s.ownerMu.Unlock()
			if exit {
				if s.deps.Runtime != nil {
					s.deps.Runtime.SetClosing(true)
				}
				s.releaseOwnedIdleLocal()
				if s.deps.Runtime != nil {
					s.deps.Runtime.Shutdown()
				}
				return nil
			}
		}
	}
}

func (s *Service) releaseOwnedIdleLocal() {
	if s.desktop == nil {
		return
	}
	// Close active gateway sessions first so upstream keep-alive connections to the
	// local controller drop before requesting graceful idle handoff.
	s.desktop.close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	released, err := s.desktop.ReleaseOwnedIdle(ctx)
	if err != nil {
		s.logger.Debug("skipping idle local controller release on desktop exit", slog.Any("error", err))
		return
	}
	if released {
		s.logger.Info("released idle local controller after desktop windows exited")
	}
}

// HandoffEntry handles launcher-authenticated handoff for desktop-entry and client-only listeners.
func (s *Service) HandoffEntry(c *gin.Context) {
	var input struct {
		Token string `json:"token"`
	}
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.VerifyLauncherToken(c, input.Token, s.launcherToken()) {
		return
	}
	c.JSON(http.StatusOK, HandoffStoppingResponse{Stopping: true})
	_ = http.NewResponseController(c.Writer).Flush()
	go func() {
		if s.deps.Runtime != nil {
			s.deps.Runtime.Shutdown()
		}
	}()
}

func releaseDesktopEntry(c *core.ControllerClient) error {
	if !c.Launch.DesktopGateway {
		return errors.New("无法核对桌面连接服务身份")
	}
	status, err := c.Call("POST", "/api/handoff", map[string]string{"token": c.Record.Token}, nil)
	if err != nil || status != http.StatusOK {
		return errors.New("桌面连接服务未能退出")
	}
	return c.WaitForExit()
}

// PrepareDesktopUpdate inspects or stops the actual local workload before replacing the installed
// executable. The gateway release is always scoped to client connections.
func PrepareDesktopUpdate(fullConfig string, stop bool) (DesktopResult, error) {
	result, err := PrepareUpdate(fullConfig, stop)
	if err != nil || result.Status != "prepared" {
		return result, err
	}
	profile := filepath.Dir(core.DesktopConfigPath(fullConfig))
	c, err := core.ConnectController(profile)
	if errors.Is(err, core.ErrControllerUnavailable) {
		// Absence and an unresponsive but locked gateway are different.
		return PrepareUpdate(core.DesktopConfigPath(fullConfig), false)
	}
	if err != nil {
		return DesktopResult{}, err
	}
	defer c.Close()
	if err = releaseDesktopEntry(c); err != nil {
		return DesktopResult{}, err
	}
	return result, nil
}
