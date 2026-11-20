package env

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// GetPreferences returns a copy of the current workbench preferences.
func (s *Service) GetPreferences() core.Preferences {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.preferences
}

// Workspace returns the active client-mounted or configured local workspace path.
func (s *Service) Workspace() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.workspaceLocked()
}

func (s *Service) workspaceLocked() string {
	if s.clientWorkspace != "" {
		return s.clientWorkspace
	}
	return s.preferences.Workspace
}

// SetClientWorkspace sets the active remote-client mounted workspace path.
func (s *Service) SetClientWorkspace(workspace string) {
	s.mu.Lock()
	s.clientWorkspace = workspace
	s.mu.Unlock()
	s.publishStatus()
}

// SaveWorkspace persists workspace as the active local workspace in workbench.json.
func (s *Service) SaveWorkspace(workspace string) error {
	s.mu.Lock()
	next := s.preferences
	next.Workspace = workspace
	s.mu.Unlock()
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), next); err != nil {
		return err
	}
	s.mu.Lock()
	s.clientWorkspace = ""
	s.preferences.Workspace = workspace
	s.mu.Unlock()
	s.publishStatus()
	return nil
}

// BrowserHomeURL returns the configured default browser URL.
func (s *Service) BrowserHomeURL() string {
	return s.GetPreferences().EffectiveBrowserHomeURL()
}

// SaveBrowserHomeURL persists home as BrowserHomeURL in workbench.json.
func (s *Service) SaveBrowserHomeURL(home string) error {
	s.mu.Lock()
	next := s.preferences
	next.BrowserHomeURL = home
	s.mu.Unlock()
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), next); err != nil {
		return err
	}
	s.mu.Lock()
	s.preferences.BrowserHomeURL = home
	s.mu.Unlock()
	return nil
}

// ClaudeTerminalCommand returns the configured CLI launcher command for terminals.
func (s *Service) ClaudeTerminalCommand() string {
	return s.GetPreferences().EffectiveClaudeTerminalCommand()
}

// PrepareEnvironment ensures the isolated environment workspace directory and
// environment.json metadata are initialized before launching the VM/container.
func (s *Service) PrepareEnvironment() error {
	record, err := cage.LoadEnvironmentRecord(s.profile)
	if err != nil {
		return err
	}
	s.mu.Lock()
	p := s.preferences
	s.mu.Unlock()
	path := core.EnvironmentWorkspace(s.profile)
	// Promote an existing installation's VM once, preserving its disk and login state.
	if _, err := os.Stat(filepath.Join(s.profile, "environment.json")); os.IsNotExist(err) {
		previous := s.Workspace()
		if previous != "" {
			if _, err := os.Stat(filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, previous), "lima.yaml")); err == nil {
				path = previous
			}
		}
	}
	// Keep the original naming input so an existing virtual disk is reused.
	// Project files remain at their original path; only transfers use this root.
	if path != cage.DefaultEnvironmentDir(s.profile) {
		if info, e := os.Stat(path); e == nil && !info.IsDir() {
			return errors.New("环境目录被文件占用，请保留原数据并恢复目录后重试")
		} else if e != nil && !os.IsNotExist(e) {
			return e
		}
		if record.IdentityDirectory == "" {
			record.IdentityDirectory = path
		}
		path = cage.DefaultEnvironmentDir(s.profile)
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	path, err = core.ValidateWorkspace(path, s.profile)
	if err != nil {
		return err
	}
	record.Directory = path
	if err = core.WritePrivate(filepath.Join(s.profile, "environment.json"), record); err != nil {
		return err
	}
	if p.Workspace != "" && record.IdentityDirectory != "" && paths.Equal(paths.Host(p.Workspace), paths.Host(record.IdentityDirectory)) {
		// A private legacy directory cannot remain an authorized project.
		if _, err := core.ValidateWorkspace(p.Workspace, s.profile); err != nil {
			p.Workspace = ""
		}
	}
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), p); err != nil {
		return err
	}
	s.mu.Lock()
	s.preferences = p
	s.mu.Unlock()
	return nil
}

func (s *Service) registerSettingsRoutes(api *openapi.Group) {
	api.GET("/settings", openapi.Operation{
		OperationID: "getSettings",
		Summary:     "Get environment and workbench settings",
		Tags:        []string{"settings"},
		Response:    core.Settings{},
	}, s.handleGetSettings)
	api.POST("/settings/probe", openapi.Operation{
		OperationID: "probeSettings",
		Summary:     "Probe proxy exit location for proposed settings",
		Tags:        []string{"settings"},
		Request:     core.Settings{},
		Response:    core.Location{},
	}, s.handleProbeSettings)
	api.POST("/settings", openapi.Operation{
		OperationID: "saveSettings",
		Summary:     "Validate and apply settings",
		Tags:        []string{"settings"},
		Request:     core.Settings{},
		Response:    core.Job{},
	}, s.handleSaveSettings)
	api.POST("/restore", openapi.Operation{
		OperationID: "restoreSettings",
		Summary:     "Restore previous settings profile and start environment",
		Tags:        []string{"settings"},
		Response:    core.Job{},
	}, s.handleRestore)
}

func (s *Service) handleGetSettings(c *gin.Context) {
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	s.mu.Lock()
	prefs := s.preferences
	s.mu.Unlock()
	c.JSON(http.StatusOK, core.SettingsView(cfg, prefs))
}

// ProposedSettings parses and validates settings submission against the active profile.
func (s *Service) ProposedSettings(c *gin.Context) (core.SavedProfile, bool) {
	return s.proposedSettings(c)
}

func (s *Service) proposedSettings(c *gin.Context) (core.SavedProfile, bool) {
	var input core.Settings
	// Older clients omit preferences introduced after their release.
	s.mu.Lock()
	input.MobileRelay = s.preferences.MobileRelay
	input.BalancedDisplay = s.preferences.BalancedDisplay
	input.ProjectFileCache = s.preferences.ProjectFileCache
	input.Clock12Hour = s.preferences.Clock12Hour
	input.BrowserHomeURL = s.preferences.EffectiveBrowserHomeURL()
	s.mu.Unlock()
	if !core.ReadJSON(c, &input) {
		return core.SavedProfile{}, false
	}
	old, err := core.LoadConfig(s.configPath)
	if err != nil {
		core.RequestError(c, s.log, err)
		return core.SavedProfile{}, false
	}
	cfg, prefs, err := core.ProposedSettings(input, old, s.profile)
	if err != nil {
		core.RequestError(c, s.log, err)
		return core.SavedProfile{}, false
	}
	return core.SavedProfile{Config: cfg, Preferences: prefs}, true
}

func (s *Service) handleProbeSettings(c *gin.Context) {
	v, ok := s.proposedSettings(c)
	if !ok {
		return
	}
	if err := v.Config.RequireManagedProxy(s.profile); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	if s.deps.Proxy == nil || s.deps.Safety == nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "proxy_unavailable", "代理检查服务未初始化")
		return
	}
	loc, err := s.deps.Proxy.ProbeLocation(c.Request.Context(), v.Config)
	if finishErr := s.deps.Safety.FinishLocationProbe(v.Config, loc, err); finishErr != nil {
		core.RequestError(c, s.log, finishErr)
		return
	}
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, loc)
}

func (s *Service) handleSaveSettings(c *gin.Context) {
	v, ok := s.proposedSettings(c)
	if !ok {
		return
	}
	kind := "settings"
	old, err := core.LoadConfig(s.configPath)
	s.mu.Lock()
	previous := s.preferences
	s.mu.Unlock()
	if err == nil && old == v.Config && previous.AutoTimezone == v.Preferences.AutoTimezone && previous.AutoLanguage == v.Preferences.AutoLanguage && previous.Workspace != v.Preferences.Workspace {
		kind = "project"
	}
	s.Launch(c, kind, func() error {
		s.mu.Lock()
		v.Preferences.BrowserHomeURL = s.preferences.BrowserHomeURL
		s.mu.Unlock()
		return s.Apply(v, true)
	})
}

func (s *Service) handleRestore(c *gin.Context) {
	var v core.SavedProfile
	b, err := os.ReadFile(filepath.Join(s.profile, "previous-profile.json"))
	if err != nil || json.Unmarshal(b, &v) != nil {
		core.RequestError(c, s.log, errors.New("没有可恢复的配置"))
		return
	}
	s.Launch(c, "restore", func() error {
		if err := s.Apply(v, false); err != nil {
			return err
		}
		return s.StartEnvironment(false)
	})
}
