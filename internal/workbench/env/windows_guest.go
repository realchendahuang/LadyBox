package env

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type windowsGuestState struct {
	Version              int                              `json:"version"`
	OS                   string                           `json:"os"`
	VMID                 string                           `json:"vm_id"`
	SID                  string                           `json:"gui_user_sid"`
	Session              string                           `json:"session"`
	Available            bool                             `json:"available"`
	Reason               string                           `json:"reason"`
	Capabilities         []string                         `json:"capabilities"`
	Execution            string                           `json:"execution,omitempty"`
	ProcessSession       int                              `json:"process_session,omitempty"`
	SandboxSID           string                           `json:"sandbox_sid,omitempty"`
	Home                 string                           `json:"home,omitempty"`
	Browser              windowsBrowserState              `json:"browser"`
	Components           map[string]WindowsComponentState `json:"components"`
	Running              bool                             `json:"-"`
	ComponentsChecked    time.Time                        `json:"-"`
	ComponentsRefreshing bool                             `json:"-"`
}

// WindowsComponentState captures the registration, install, and health state of one Windows guest component.
type WindowsComponentState struct {
	Supported                 bool            `json:"supported,omitempty"`
	Registered                bool            `json:"registered"`
	Installed                 bool            `json:"installed"`
	Ready                     bool            `json:"ready"`
	Reason                    string          `json:"reason"`
	Stage                     string          `json:"stage,omitempty"`
	NativeCode                string          `json:"native_code,omitempty"`
	AudioServiceNativeCode    string          `json:"audio_service_native_code,omitempty"`
	EndpointServiceNativeCode string          `json:"endpoint_service_native_code,omitempty"`
	Dependencies              map[string]bool `json:"dependencies,omitempty"`
	CheckedAt                 int64           `json:"checked_at_ms,omitempty"`
}

type windowsBrowserState struct {
	Installed              bool `json:"installed"`
	NetworkConfigured      bool `json:"network_configured"`
	Ready                  bool `json:"ready"`
	EditorInstalled        bool `json:"editor_installed"`
	PhoneInstalled         bool `json:"phone_installed"`
	PhoneNetworkConfigured bool `json:"phone_network_configured"`
}

// WindowsCapabilitiesView summarizes live Windows guest capability availability for /api/status.
type WindowsCapabilitiesView struct {
	Registered     map[string]bool                  `json:"registered"`
	Installed      map[string]bool                  `json:"installed"`
	Available      map[string]bool                  `json:"available"`
	Components     map[string]WindowsComponentState `json:"components,omitempty"`
	Unavailable    []string                         `json:"unavailable"`
	Network        string                           `json:"network"`
	BrowserRunning *bool                            `json:"browser_running,omitempty"`
	Execution      string                           `json:"execution,omitempty"`
}

var (
	errWindowsAgentPending  = errors.New("Windows 客机已启动，正在等待图形用户代理连接")
	errWindowsLoginRequired = errors.New("请在虚拟 Windows 的登录界面解锁已绑定的客机账户，再返回 Cage")
)

func (s *Service) windowsStatus(ctx context.Context) (windowsGuestState, error) {
	if runtime.GOOS != "windows" {
		return windowsGuestState{}, errors.New("Windows 客机需要 Windows Hyper-V 主机")
	}
	binding := s.windowsGuest
	state := windowsGuestState{}
	if !binding.Remote() {
		report, err := guestos.InspectHyperV(ctx, binding.VMID)
		state.Running = err == nil && report.VM != nil && report.VM.State == "Running"
		if err != nil || report.Lookup != "found" || report.VM == nil {
			return state, errors.New("无法核验已绑定的 Windows 客机")
		}
		vm := report.VM
		if vm.Generation != 2 || !vm.SecureBoot || vm.SecureBootTemplate != "MicrosoftWindows" || !vm.VirtualTPM {
			return state, errors.New("Windows 客机安全启动与虚拟 TPM 尚未就绪")
		}
		if vm.NetworkAdapterCount != 0 {
			return state, errors.New("Windows 客机受控网络出口尚未就绪，请使用已隔离的离线客机")
		}
		if !state.Running {
			return state, errors.New("Windows 客机尚未启动")
		}
	}
	operation := "status"
	if binding.Remote() {
		operation = "headless-status"
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile, operation)
	if err != nil {
		return state, err
	}
	var output bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &output, Remaining: 64 << 10}
	cmd.Stderr = io.Discard
	if err = cmd.Run(); err != nil {
		if binding.Remote() {
			return state, errors.New("Windows 云端后台终端未连接，请检查普通账户后台服务")
		}
		return state, errWindowsAgentPending
	}
	running := state.Running
	decoder := json.NewDecoder(&output)
	if decoder.Decode(&state) != nil || decoder.Decode(new(any)) != io.EOF {
		return windowsGuestState{Running: running}, errors.New("Windows 客机状态响应无效")
	}
	state.Running = running
	if state.Version != 1 || state.OS != "windows" || state.VMID != binding.VMID.String() || state.SID != binding.GUIUserSID || state.Session == "" || len(state.Session) > 256 {
		return state, errors.New("Windows 客机或图形用户身份不匹配")
	}
	state.ComponentsChecked = time.Now()
	if binding.Remote() {
		if state.Execution != "appcontainer-headless" || state.ProcessSession != 0 ||
			!strings.HasPrefix(state.SandboxSID, "S-1-15-2-") || !filepath.IsAbs(state.Home) ||
			!strings.HasPrefix(state.Session, "headless-") {
			return state, errors.New("Windows 云端沙箱身份不匹配")
		}
		state.Running = true
	}
	if !state.Available {
		return state, errWindowsLoginRequired
	}
	return state, nil
}

// WindowsStatusHome probes Windows guest status and returns the guest's home directory.
func (s *Service) WindowsStatusHome(ctx context.Context) (string, error) {
	if s.windowsGuest == nil {
		return "", errors.New("未配置 Windows 客机")
	}
	state, err := s.windowsStatus(ctx)
	if err != nil {
		return "", err
	}
	return state.Home, nil
}

// RemoteWindowsCLIWorkspace restricts remote Windows sessions to the package's sandbox home.
func (s *Service) RemoteWindowsCLIWorkspace(path string) (string, error) {
	s.mu.Lock()
	home := s.windowsState.Home
	s.mu.Unlock()
	if home == "" || path != "" && !strings.EqualFold(path, home) {
		return "", errors.New("Windows 云端目前仅开放沙箱工作目录，外部项目尚未授权")
	}
	return home, nil
}

// WindowsCapabilities returns the current available capabilities map, session release token, and whether Windows guest is configured.
func (s *Service) WindowsCapabilities() (map[string]bool, string, bool) {
	if s.windowsGuest == nil {
		return nil, "", false
	}
	snap := s.safetySnapshot()
	s.mu.Lock()
	defer s.mu.Unlock()
	view := s.windowsCapabilitiesLocked(snap)
	return view.Available, s.windowsState.Session, true
}

// ProbeWindowsStatus verifies Hyper-V VM state and windows relay status.
func (s *Service) ProbeWindowsStatus(ctx context.Context) error {
	_, err := s.windowsStatus(ctx)
	return err
}

// AttachWindowsGuest attaches controller state to the bound Windows guest.
func (s *Service) AttachWindowsGuest() error { return s.attachWindowsGuest() }

// AttachWindowsGuestContext attaches controller state to the bound Windows guest under parent.
func (s *Service) AttachWindowsGuestContext(parent context.Context) error {
	return s.attachWindowsGuestContext(parent)
}

// StartWindowsGuest boots, pairs, and checks the bound Windows guest.
func (s *Service) StartWindowsGuest() error { return s.startWindowsGuest() }

func (s *Service) attachWindowsGuest() error {
	return s.attachWindowsGuestContext(s.LifetimeContext())
}

func (s *Service) attachWindowsGuestContext(parent context.Context) error {
	if err := s.RequireStorageReady(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	state, err := s.windowsStatus(ctx)
	if s.windowsGuest.Remote() {
		// Only the authenticated AppContainer home terminal is attached here.
		// No GUI, host project, safety report or network authorization is implied.
		s.mu.Lock()
		if s.storageRecoveryError != "" {
			errMsg := s.storageRecoveryError
			s.mu.Unlock()
			return errors.New(errMsg)
		}
		s.windowsState, s.ready = state, err == nil
		s.guestUpdateError = ""
		if err != nil {
			s.guestUpdateError = err.Error()
		}
		s.mu.Unlock()
		s.publishStatus()
		return err
	}
	if err == nil {
		err = s.RequireStorageReady()
	}
	restartedNetwork := false
	if err == nil && s.windowsGuest.NetworkPairingFile != "" {
		if !state.Browser.NetworkConfigured {
			restartedNetwork = s.safetySnapshot().WindowsNetworkRunning
			if restartedNetwork && s.deps.Safety != nil {
				s.deps.Safety.CloseWindowsNetwork()
			}
		}
		if s.deps.Safety != nil {
			err = s.deps.Safety.StartWindowsNetwork()
		}
	}
	if err == nil && s.deps.Projects != nil {
		err = s.deps.Projects.EnsureProjectShare(s.EnvironmentDir())
	}
	if err == nil && s.deps.Browser != nil {
		err = s.deps.Browser.SyncNativeProfile(ctx)
	}
	paused := s.deps.Safety != nil && s.deps.Safety.NetworkPaused()
	s.mu.Lock()
	if s.storageRecoveryError != "" {
		err = errors.New(s.storageRecoveryError)
		s.mu.Unlock()
		return err
	}
	s.windowsState = state
	newlyReady := !s.ready && err == nil
	s.ready = err == nil
	s.guestUpdateError = ""
	if err != nil {
		s.guestUpdateError = err.Error()
	}
	s.mu.Unlock()
	s.publishStatus()
	if newlyReady && s.deps.Projects != nil {
		s.deps.Projects.RestoreProjectShares()
	}
	if err == nil && (newlyReady || restartedNetwork) {
		s.mu.Lock()
		checkWanted := !s.closing && !paused && !s.jobs.snapshot().Running
		s.mu.Unlock()
		if checkWanted {
			_, _ = s.SubmitJob("network-recovery", s.checkNetworkIfWanted)
		}
	}
	return err
}

func waitWindowsBoot(ctx context.Context, interval time.Duration, attach func(context.Context) error) error {
	for {
		err := attach(ctx)
		if !errors.Is(err, errWindowsAgentPending) {
			return err
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return errors.New("Windows 客机尚未连接。请确认已在虚拟 Windows 中登录绑定的账户，随后在 Cage 点击恢复连接")
			}
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (s *Service) startWindowsGuest() error {
	if s.windowsGuest.Remote() {
		return s.attachWindowsGuest()
	}
	if err := s.RequireStorageReady(); err != nil {
		return err
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	if err = cfg.RequireManagedProxy(s.profile); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(s.OperationContext(), 5*time.Minute)
	defer cancel()
	state, err := guestos.WindowsVMResources(ctx, s.profile, 0, 0)
	if err != nil {
		return err
	}
	if state.State == "Off" {
		memory, cpus, err := s.configuredWindowsResources()
		if err != nil {
			return err
		}
		if !state.MatchesAllocation(memory, cpus) {
			if _, err = guestos.WindowsVMResources(ctx, s.profile, memory, cpus); err != nil {
				return err
			}
		}
	}
	if err := guestos.WindowsVMAction(ctx, s.profile, "start"); err != nil {
		return err
	}
	s.SetMessage("正在等待 Windows 客机启动并连接账户…")
	bootCtx, finishBoot := context.WithTimeout(ctx, 90*time.Second)
	err = waitWindowsBoot(bootCtx, 2*time.Second, s.attachWindowsGuestContext)
	finishBoot()
	if err != nil {
		return err
	}
	if s.deps.Safety != nil {
		if err = s.deps.Safety.ApplyWindowsGuestSettings(s.OperationContext(), cfg); err != nil {
			return err
		}
	}
	if s.deps.Proxy != nil {
		proxy, err := managedproxy.Load(s.profile)
		if err != nil {
			return err
		}
		name, err := s.deps.Proxy.PhysicalProxyInterface(s.OperationContext())
		if err != nil {
			return err
		}
		bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(s.profile), "config.yaml"))
		if bound != name || !managedproxy.Running(s.OperationContext(), s.profile, proxy) {
			if err = s.deps.Proxy.ActivateProxy(proxy, cfg); err != nil {
				return err
			}
		}
	}
	return s.checkNetworkIfWanted()
}

func (s *Service) stopWindowsGuest() error {
	s.mu.Lock()
	s.ready = false
	s.mu.Unlock()
	if s.deps.Terminals != nil {
		s.deps.Terminals.CloseAll()
	}
	if s.deps.Browser != nil {
		s.deps.Browser.CloseWindowsBrowser()
	}
	if s.deps.Safety != nil {
		s.deps.Safety.CloseWindowsNetwork()
	}
	if s.deps.Projects != nil {
		s.deps.Projects.CloseProjectShares()
	}
	if s.windowsGuest.Remote() {
		var err error
		if s.deps.Safety != nil {
			// The remote broker outlives this controller. Revoke its grant on detach.
			err = s.deps.Safety.RevokeNetworkNow("正在停止 Windows 云端环境", false)
		}
		s.mu.Lock()
		s.windowsState = windowsGuestState{}
		s.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return nil // Offline installations have no broker.
		}
		return err
	}
	ctx, cancel := context.WithTimeout(s.OperationContext(), 5*time.Minute)
	defer cancel()
	err := guestos.WindowsVMAction(ctx, s.profile, "stop")
	if err == nil {
		s.mu.Lock()
		s.windowsState = windowsGuestState{}
		s.mu.Unlock()
	}
	return err
}

func (s *Service) windowsCapabilitiesLocked(snap core.SafetySnapshot) WindowsCapabilitiesView {
	paused := s.deps.Safety != nil && (s.deps.Safety.NetworkPaused() || s.deps.Safety.ProxyNetworkLost())
	if s.windowsGuest.Remote() {
		ready := s.ready && !s.closing && s.windowsState.Available && s.windowsState.Execution == "appcontainer-headless"
		browser := false
		for _, capability := range s.windowsState.Capabilities {
			browser = browser || capability == "headless-browser"
		}
		browser = browser && s.windowsState.Browser.Installed
		cli := false
		for _, capability := range s.windowsState.Capabilities {
			cli = cli || capability == "headless-cli"
		}
		cli = cli && s.windowsState.Components["cli"].Ready
		networkMode := "offline"
		network := false
		if gate := snap.Gate; gate != nil && gate.PolicyVerified {
			networkMode = gate.Mode
			cfg, err := core.LoadConfig(s.configPath)
			now := time.Now()
			network = ready && !paused && err == nil && gate.Configuration == cfg.Fingerprint() &&
				gate.Mode == cage.GateOpen && !gate.Fault && gate.Until.After(now) && gate.Report != nil && gate.Report.Authorizes(gate.RunID, gate.Configuration, now) == nil
		}
		unavailable := []string{"desktop", "editor", "projects", "audio"}
		if !cli {
			unavailable = append(unavailable, "claude-cli")
		}
		if !network {
			unavailable = append(unavailable, "network")
		}
		return WindowsCapabilitiesView{
			Registered:  map[string]bool{"terminal": true, "browser": browser, "claude-cli": cli},
			Installed:   map[string]bool{"terminal": true, "browser": browser, "claude-cli": cli},
			Available:   map[string]bool{"terminal": ready, "browser": ready && browser, "claude-cli": ready && cli, "network": network},
			Unavailable: unavailable,
			Network:     networkMode,
			Execution:   "appcontainer-headless",
		}
	}
	available := map[string]bool{}
	installed := map[string]bool{}
	registered := map[string]bool{}
	fresh := !s.windowsState.ComponentsChecked.IsZero() && time.Since(s.windowsState.ComponentsChecked) <= 30*time.Second
	for _, name := range s.windowsState.Capabilities {
		registered[name] = true
		available[name] = false
	}
	for name, component := range s.windowsState.Components {
		installed[name] = component.Installed
		available[name] = registered[name] && s.ready && s.windowsState.Available && fresh && component.Installed && component.Ready
	}
	for alias, name := range map[string]string{"claude-cli": "cli", "claude-desktop": "desktop", "projects": "project-mount"} {
		available[alias], installed[alias] = available[name], installed[name]
	}
	available["browser"] = available["browser"] && s.windowsState.Browser.Installed && s.windowsState.Browser.NetworkConfigured
	installed["editor"] = s.windowsState.Components["editor"].Installed
	available["editor"] = available["browser"] && installed["editor"] && s.windowsState.Components["editor"].Ready && available["projects"]
	for name, operation := range map[string]string{"desktop-file-chooser": "desktop", "desktop-downloads": "desktop", "phone-browser": "browser", "phone-desktop": "desktop", "legacy-mobile-migration": "cli"} {
		component := s.windowsState.Components[name]
		installed[name], available[name] = component.Installed, registered[operation] && s.ready && s.windowsState.Available && fresh && component.Registered && component.Installed && component.Ready
	}
	phone := s.windowsState.Components["phone-browser"]
	installed["phone-browser"] = phone.Installed && s.windowsState.Browser.PhoneInstalled
	registered["phone-browser"] = registered["browser"] && phone.Supported && phone.Registered
	available["phone-browser"] = available["phone-browser"] && registered["phone-browser"] && installed["phone-browser"] && s.windowsState.Browser.PhoneNetworkConfigured && !s.closing && !paused
	desktop := s.windowsState.Components["phone-desktop"]
	registered["phone-desktop"] = registered["desktop"] && desktop.Supported && desktop.Registered
	available["phone-desktop"] = available["phone-desktop"] && registered["phone-desktop"] && !s.closing && !paused
	gate := snap.Gate
	if available["phone-browser"] || available["phone-desktop"] {
		cfg, err := core.LoadConfig(s.configPath)
		now := time.Now()
		open := err == nil && gate != nil && gate.Configuration == cfg.Fingerprint() && gate.Mode == cage.GateOpen && gate.PolicyVerified && !gate.Fault && gate.Until.After(now) && gate.Report != nil && gate.Report.Authorizes(gate.RunID, gate.Configuration, now) == nil
		available["phone-browser"] = available["phone-browser"] && open
		available["phone-desktop"] = available["phone-desktop"] && open
	}
	unsupported := []string{}
	networkMode := "offline"
	if gate != nil && gate.PolicyVerified {
		available["network"] = s.ready && snap.WindowsNetworkRunning
		networkMode = gate.Mode
	}
	for _, name := range []string{"clipboard", "terminal", "claude-desktop", "browser", "editor", "projects", "network", "claude-cli", "audio", "desktop-file-chooser", "desktop-downloads", "phone-browser", "phone-desktop", "legacy-mobile-migration"} {
		if _, exists := available[name]; !exists {
			available[name] = false
		}
		if !available[name] {
			unsupported = append(unsupported, name)
		}
	}
	components := make(map[string]WindowsComponentState, len(s.windowsState.Components)+10)
	for name, component := range s.windowsState.Components {
		if !fresh {
			component.Ready, component.Reason = false, "component_status_stale"
		}
		components[name] = component
	}
	for _, name := range []string{"clipboard", "terminal", "cli", "desktop", "audio", "browser", "editor", "project-mount"} {
		if _, exists := components[name]; !exists {
			components[name] = WindowsComponentState{Registered: registered[name], Reason: "component_status_unavailable"}
		}
	}
	if _, exists := components["phone-browser"]; !exists {
		components["phone-browser"] = WindowsComponentState{Installed: s.windowsState.Browser.PhoneInstalled, Reason: "component_status_unavailable"}
	}
	for _, name := range []string{"desktop-file-chooser", "desktop-downloads", "phone-desktop", "legacy-mobile-migration"} {
		if _, exists := components[name]; !exists {
			components[name] = WindowsComponentState{Reason: "not_implemented"}
		}
	}
	browserRunning := s.ready && s.windowsState.Available && fresh && s.windowsState.Browser.Ready
	return WindowsCapabilitiesView{
		Registered:     registered,
		Installed:      installed,
		Available:      available,
		Components:     components,
		Unavailable:    unsupported,
		Network:        networkMode,
		BrowserRunning: &browserRunning,
	}
}
