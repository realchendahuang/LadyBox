package env

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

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
	s.prefsWriteMu.Lock()
	s.mu.Lock()
	next := s.preferences
	next.Workspace = workspace
	s.mu.Unlock()
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), next); err != nil {
		s.prefsWriteMu.Unlock()
		return err
	}
	s.mu.Lock()
	s.clientWorkspace = ""
	s.preferences.Workspace = workspace
	s.mu.Unlock()
	s.prefsWriteMu.Unlock()
	s.publishStatus()
	return nil
}

// BrowserHomeURL returns the configured default browser URL.
func (s *Service) BrowserHomeURL() string {
	return s.GetPreferences().EffectiveBrowserHomeURL()
}

// SaveBrowserHomeURL persists home as BrowserHomeURL in workbench.json.
func (s *Service) SaveBrowserHomeURL(home string) error {
	s.prefsWriteMu.Lock()
	defer s.prefsWriteMu.Unlock()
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
			prevDir := filepath.Join(s.profile, "state", "lima", cage.InstanceName(s.profile, previous))
			if _, err := os.Stat(filepath.Join(prevDir, "vz.json")); err == nil {
				path = previous
			} else if _, err := os.Stat(filepath.Join(prevDir, "lima.yaml")); err == nil {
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
	s.prefsWriteMu.Lock()
	s.mu.Lock()
	p = s.preferences
	s.mu.Unlock()
	if p.Workspace != "" && record.IdentityDirectory != "" && paths.Equal(paths.Host(p.Workspace), paths.Host(record.IdentityDirectory)) {
		// A private legacy directory cannot remain an authorized project.
		if _, err := core.ValidateWorkspace(p.Workspace, s.profile); err != nil {
			p.Workspace = ""
		}
	}
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), p); err != nil {
		s.prefsWriteMu.Unlock()
		return err
	}
	s.mu.Lock()
	s.preferences = p
	s.mu.Unlock()
	s.prefsWriteMu.Unlock()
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

func (s *Service) loadConfigOrRecover() (cage.Config, error) {
	cfg, err := core.LoadConfig(s.configPath)
	if err == nil {
		return cfg, nil
	}
	if !cage.IsCorruptJSON(err) {
		return cfg, err
	}
	if _, qErr := cage.QuarantineCorruptJSON(s.configPath); qErr != nil {
		return cfg, err
	}
	if wErr := core.WritePrivate(s.configPath, core.DefaultConfig()); wErr != nil {
		return cfg, wErr
	}
	if s.deps.Proxy != nil {
		_ = s.deps.Proxy.CloseProxyGate("未配置代理，隔离环境当前以离线模式运行；需要联网或登录账号时请先配置代理")
	}
	return core.LoadConfig(s.configPath)
}

func (s *Service) handleGetSettings(c *gin.Context) {
	cfg, err := s.loadConfigOrRecover()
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
	input.BalancedDisplay = s.preferences.BalancedDisplay
	input.LockStandardResolution = s.preferences.LockStandardResolution
	input.IdleSuspendMinutes = s.preferences.IdleSuspendMinutes
	input.BlockHostingASN = s.preferences.BlockHostingASN
	input.Clock12Hour = s.preferences.Clock12Hour
	input.AutoBrowserLanguage = s.preferences.AutoBrowserLanguage
	input.QuitBehavior = s.preferences.EffectiveQuitBehavior()
	notifyWaiting := s.preferences.EffectiveNotifyWaitingPermission()
	notifyCompleted := s.preferences.EffectiveNotifyCompleted()
	input.NotifyWaitingPermission = &notifyWaiting
	input.NotifyCompleted = &notifyCompleted
	input.AutoStartEnvironment = s.preferences.AutoStartEnvironment
	input.DefaultIdeMode = s.preferences.EffectiveDefaultIdeMode()
	input.BrowserHomeURL = s.preferences.EffectiveBrowserHomeURL()
	s.mu.Unlock()
	if !core.ReadJSON(c, &input) {
		return core.SavedProfile{}, false
	}
	if err := validateIdleSuspendMinutes(input.IdleSuspendMinutes); err != nil {
		core.RequestError(c, s.log, err)
		return core.SavedProfile{}, false
	}
	old, err := s.loadConfigOrRecover()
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
	old, err := s.loadConfigOrRecover()
	s.mu.Lock()
	previous := s.preferences
	s.mu.Unlock()
	if err == nil && old.Equal(v.Config) && previous.AutoTimezone == v.Preferences.AutoTimezone && previous.Workspace != v.Preferences.Workspace {
		kind = "project"
	}
	s.Launch(c, kind, func() error {
		s.mu.Lock()
		v.Preferences.BrowserHomeURL = s.preferences.BrowserHomeURL
		s.mu.Unlock()
		err := s.Apply(v, true)
		s.idle.signal()
		return err
	})
}

const maxSavedProfileBytes = 256 << 10

func (s *Service) validateSavedProfile(v core.SavedProfile) (core.SavedProfile, error) {
	v.Config.ExitPolicy = v.Config.ExitPolicy.Normalized()
	if err := v.Config.Validate(); err != nil {
		return v, err
	}
	if err := validateIdleSuspendMinutes(v.Preferences.IdleSuspendMinutes); err != nil {
		return v, err
	}
	if v.Preferences.Keyboard == "" {
		v.Preferences.Keyboard = core.DefaultKeyboard()
	} else if v.Preferences.Keyboard != "mac" && v.Preferences.Keyboard != "native" {
		return v, errors.New("请选择 Mac 或原生 Linux 按键习惯")
	}
	quitBehavior, err := core.ValidateQuitBehavior(v.Preferences.QuitBehavior)
	if err != nil {
		return v, err
	}
	v.Preferences.QuitBehavior = quitBehavior
	defaultIdeMode, err := core.ValidateDefaultIdeMode(v.Preferences.DefaultIdeMode)
	if err != nil {
		return v, err
	}
	v.Preferences.DefaultIdeMode = defaultIdeMode
	nw := v.Preferences.EffectiveNotifyWaitingPermission()
	nc := v.Preferences.EffectiveNotifyCompleted()
	v.Preferences.NotifyWaitingPermission = &nw
	v.Preferences.NotifyCompleted = &nc
	if len(v.Preferences.ClaudeTerminalCommand) > 4096 || strings.ContainsAny(v.Preferences.ClaudeTerminalCommand, "\x00\r\n") {
		return v, errors.New("Claude 终端命令必须为一行，且不超过 4096 字节")
	}
	if v.Preferences.BrowserHomeURL != "" {
		home, err := core.ValidateBrowserHome(v.Preferences.BrowserHomeURL)
		if err != nil {
			return v, err
		}
		v.Preferences.BrowserHomeURL = home
	}
	if v.Preferences.Workspace != "" {
		workspace, err := core.ValidateWorkspace(v.Preferences.Workspace, s.profile)
		if err != nil {
			return v, err
		}
		v.Preferences.Workspace = workspace
	}
	return v, nil
}

func (s *Service) handleRestore(c *gin.Context) {
	var v core.SavedProfile
	prevPath := filepath.Join(s.profile, "previous-profile.json")
	st, err := os.Lstat(prevPath)
	if err != nil || !st.Mode().IsRegular() {
		core.RequestError(c, s.log, errors.New("没有可恢复的配置"))
		return
	}
	f, err := os.Open(prevPath)
	if err != nil {
		core.RequestError(c, s.log, errors.New("没有可恢复的配置"))
		return
	}
	b, readErr := io.ReadAll(io.LimitReader(f, maxSavedProfileBytes+1))
	_ = f.Close()
	if readErr != nil || len(b) > maxSavedProfileBytes || json.Unmarshal(b, &v) != nil {
		core.RequestError(c, s.log, errors.New("没有可恢复的配置"))
		return
	}
	v, err = s.validateSavedProfile(v)
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	s.Launch(c, "restore", func() error {
		if err := s.Apply(v, false); err != nil {
			return err
		}
		s.idle.signal()
		return s.StartEnvironment(false)
	})
}
