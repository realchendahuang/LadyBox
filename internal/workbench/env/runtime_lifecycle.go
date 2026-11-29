package env

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// StartEnvironment starts the configured guest environment, optionally syncing timezone/locale.
func (s *Service) StartEnvironment(syncTimezone bool) error {
	if s.deps.Display != nil {
		s.deps.Display.ResetBrowserViews()
	}
	s.controlSession.close()
	if err := s.RequireStorageReady(); err != nil {
		return err
	}
	if s.deps.Projects != nil {
		if err := s.deps.Projects.RequireCurrentLinuxTransferMount(); err != nil {
			return err
		}
	}
	if _, err := core.ValidateWorkspace(s.EnvironmentDir(), s.profile); err != nil {
		return err
	}
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	if err = cfg.RequireManagedProxy(s.profile); err != nil {
		_ = s.closeProxyGate(err.Error())
		return err
	}
	if s.deps.Proxy != nil {
		p, e := managedproxy.Load(s.profile)
		if e != nil {
			return e
		}
		if p.Selected == "" || p.Endpoint() != cfg.ProxyURL || p.Revision != cfg.ProxyRevision {
			return errors.New("内置代理配置未应用，请重新选择节点")
		}
		name, e := s.deps.Proxy.PhysicalProxyInterface(s.OperationContext())
		if e != nil {
			_ = s.closeProxyGate(e.Error())
			return e
		}
		bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(s.profile), "config.yaml"))
		if bound != name || !managedproxy.Running(s.OperationContext(), s.profile, p) {
			if e = s.deps.Proxy.ActivateProxy(p, cfg); e != nil {
				return e
			}
			cfg, e = core.LoadConfig(s.configPath)
			if e != nil {
				return e
			}
		}
	}

	attachErr := s.Attach()
	if errors.Is(attachErr, core.ErrGuestUpdateRequired) {
		return s.synchronizeEnvironment()
	}
	if attachErr == nil && s.deps.Safety != nil {
		client, gateErr := s.deps.Safety.GateClient()
		if gateErr == nil {
			state, e := client.Status(context.Background())
			if e == nil {
				if state.Mode == cage.GateOpen && state.Report != nil && state.Report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()) == nil {
					s.deps.Safety.PublishGate(state)
					return nil
				}
				return s.deps.Safety.CheckNetworkIfWanted()
			}
		}
		s.SetMessage("正在重启环境以加载 VM 外网络门槛…")
		if err := s.StopEnvironment(); err != nil {
			return err
		}
	}
	s.mu.Lock()
	preferences := s.preferences
	auto := preferences.AutoTimezone
	s.mu.Unlock()
	s.SetMessage("正在验证代理出口…")
	var loc core.Location
	var probeErr error
	if s.deps.Proxy != nil {
		loc, probeErr = s.deps.Proxy.ProbeLocation(s.OperationContext(), cfg)
	}
	if s.OperationContext().Err() != nil {
		return s.OperationContext().Err()
	}
	if s.deps.Safety != nil {
		if err := s.deps.Safety.FinishLocationProbe(cfg, loc, probeErr); err != nil {
			return err
		}
	}
	if probeErr != nil && !s.environmentPrepared() {
		return probeErr
	}
	if cfg.ExitPolicy.NeedsBinding() && loc.IP != "" && !s.IsVMRunning() {
		bound := cfg.ExitPolicy.BindMissing(exitLocation(loc))
		if bound != cfg.ExitPolicy && s.deps.Proxy != nil {
			cfg.ExitPolicy = bound
			if err = s.deps.Proxy.SaveExitPolicyConfig(cfg); err != nil {
				return err
			}
		}
	}
	if auto && syncTimezone && !s.IsVMRunning() && probeErr == nil {
		observed := exitLocation(loc)
		within, _ := cfg.ExitPolicy.Evaluate(loc.IP, &observed)
		updated := cfg
		if within == cage.CheckPassed && s.deps.Proxy != nil {
			updated = s.deps.Proxy.AutoRegionSettings(cfg, preferences, loc)
		}
		if updated != cfg {
			s.SetMessage("正在应用出口所在地的时区建议…")
			if err = s.StopEnvironment(); err != nil {
				return err
			}
			cfg = updated
			if err = core.WritePrivate(s.configPath, cfg); err != nil {
				return err
			}
		}
	} else if probeErr != nil {
		s.SetMessage("代理出口无法通过检查，正在启动离线环境…")
	}
	if _, err = os.Stat(filepath.Join(s.profile, "state", ".agent-vm-base-version")); os.IsNotExist(err) {
		s.SetMessage("首次准备 Linux 环境与开发工具，可能需要数分钟…")
		job := s.jobs.execution()
		job.setSetupProgress(&SetupProgress{Phase: "image", System: "debian-13", Label: "正在准备 Debian 13 镜像"})
		if err = s.runCage("setup"); err != nil {
			return err
		}
		job.setSetupProgress(&SetupProgress{Phase: "services", Label: "正在启动浏览器"})
		defer job.setSetupProgress(nil)
	}
	s.SetMessage("正在启动浏览器与共享文件…")
	if err = s.runCage("up"); err != nil {
		return err
	}
	s.clearPendingRevokedProjects()
	for range 8 {
		if s.OperationContext().Err() != nil {
			return s.OperationContext().Err()
		}
		if err = s.Attach(); err == nil {
			if s.deps.Safety != nil {
				return s.deps.Safety.CheckNetworkIfWanted()
			}
			return nil
		}
		time.Sleep(time.Second)
	}
	return errors.New("环境已启动，但浏览器连接尚未就绪。请重试连接或查看操作详情。")
}

// StopEnvironment stops the running guest environment cleanly.
func (s *Service) StopEnvironment() (returned error) {
	explicitStop := s.jobs.snapshot().Kind == "stop"
	defer func() {
		if explicitStop && returned == nil {
			returned = managedproxy.Stop(s.profile)
		}
		s.publishStatus()
	}()
	s.SetMessage("正在停止 Cage 环境…")
	if (explicitStop || s.jobs.snapshot().Kind == "storage") && cage.InstanceJobID(filepath.Join(s.profile, "state"), "base-building") != "" {
		if err := s.runCage("stop", "--keep-proxy", "base-building"); err != nil {
			return err
		}
	}
	if s.deps.Safety != nil {
		if client, err := s.deps.Safety.GateClient(); err == nil {
			if state, e := client.Close(context.Background(), "环境正在停止"); e == nil {
				s.deps.Safety.PublishGate(state)
			}
		}
		s.deps.Safety.SetMonitorError("")
	}
	s.mu.Lock()
	s.ready = false
	s.credentials = core.GuestCredentials{}
	s.guestManifest = nil
	s.guestUpdateRequired = false
	s.guestUpdateError = ""
	s.mu.Unlock()
	s.controlSession.close()
	s.guestdRPC.close()
	if s.sshPool != nil {
		s.sshPool.Reset()
	}
	if s.deps.Terminals != nil {
		s.deps.Terminals.CloseAll()
	}
	if s.deps.Mobile != nil {
		s.deps.Mobile.StopAllTurns()
	}
	if s.deps.Projects != nil {
		s.deps.Projects.CloseProjectShares()
	}
	if _, err := os.Stat(filepath.Join(s.InstanceDir(), "lima.yaml")); os.IsNotExist(err) {
		return nil
	}
	// Internal restarts keep the already validated core alive. Explicit stop
	// releases it above only after the environment has stopped successfully.
	return s.runCage("stop", "--keep-proxy")
}

// Apply persists validated settings and optionally restarts/rechecks the environment.
func (s *Service) Apply(v core.SavedProfile, validate bool) error {
	old, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	// Network endpoints are generated by the node manager, including restore.
	v.Config.ProxyURL, v.Config.ProxyRevision = old.ProxyURL, old.ProxyRevision
	s.mu.Lock()
	oldPrefs := s.preferences
	wasReady := vmAlive(s.profile, s.EnvironmentDir())
	s.mu.Unlock()
	var resumeVersion uint64
	if s.deps.Safety != nil {
		resumeVersion = s.deps.Safety.PauseVersion()
	}
	if execution := s.jobs.execution(); execution.id != "" {
		resumeVersion = execution.pauseVersion
	}
	changed := old != v.Config || oldPrefs.AutoTimezone != v.Preferences.AutoTimezone
	if changed && validate && old.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
		s.SetMessage("正在验证新出口，现有环境保持运行…")
		loc, e := s.deps.Proxy.ProbeLocation(s.OperationContext(), v.Config)
		if s.deps.Safety != nil {
			if err := s.deps.Safety.FinishLocationProbe(v.Config, loc, e); err != nil {
				return err
			}
		}
		if e != nil {
			if v.Preferences.AutoTimezone || loc.IP == "" {
				return e
			}
		} else {
			v.Config = s.deps.Proxy.AutoRegionSettings(v.Config, v.Preferences, loc)
		}
		v.Config.ExitPolicy = v.Config.ExitPolicy.BindMissing(exitLocation(loc))
		observed := exitLocation(loc)
		if result, message := v.Config.ExitPolicy.Evaluate(loc.IP, &observed); result != cage.CheckPassed {
			if result == cage.CheckUnknown && e != nil && !v.Preferences.AutoTimezone {
				return errors.New("时区已选择手动设置，但所有出口仍须确认国家或地区。请重试位置检测或切换节点；静态 IP 和不限地区不能跳过大陆出口检查，原配置保持不变")
			}
			return errors.New(message)
		}
	}
	if changed {
		if s.deps.Safety != nil {
			if err := s.deps.Safety.ResumeNetworkIntentAt(resumeVersion); err != nil {
				return err
			}
		}
		if s.OperationContext().Err() != nil {
			return s.OperationContext().Err()
		}
		if err = core.WritePrivate(filepath.Join(s.profile, "previous-profile.json"), core.SavedProfile{Config: old, Preferences: oldPrefs}); err != nil {
			return err
		}
		if err = s.StopEnvironment(); err != nil {
			return err
		}
	}
	// A project is a live directory grant in the same VM, never a lifecycle change.
	if v.Preferences.Workspace != "" && s.IsVMRunning() && s.deps.Projects != nil {
		s.SetMessage("正在连接项目文件夹…")
		if _, err = s.deps.Projects.ConnectProject(v.Preferences.Workspace, true); err != nil {
			return err
		}
	}
	if v.Config.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
		err = s.deps.Proxy.SaveExitPolicyConfig(v.Config)
	} else {
		err = core.WritePrivate(s.configPath, v.Config)
	}
	if err != nil {
		return err
	}
	if err = core.WritePrivate(filepath.Join(s.profile, "workbench.json"), v.Preferences); err != nil {
		_ = core.WritePrivate(s.configPath, old)
		return err
	}
	s.mu.Lock()
	s.preferences = v.Preferences
	s.credentials.LockStandardResolution = v.Preferences.LockStandardResolution
	ready := s.ready
	s.mu.Unlock()
	s.jobs.execution().settingsSaved()
	if !changed && ready && oldPrefs.EffectiveBrowserHomeURL() != v.Preferences.EffectiveBrowserHomeURL() && s.deps.Browser != nil {
		ctx, cancel := s.ControlContext()
		defer cancel()
		if err = s.deps.Browser.SetBrowserHome(ctx, v.Preferences.EffectiveBrowserHomeURL()); err != nil {
			return fmt.Errorf("设置已保存，但浏览器暂时未能应用默认网站，请恢复连接后重试：%w", err)
		}
	}
	if !changed && ready && oldPrefs.LockStandardResolution != v.Preferences.LockStandardResolution {
		ctx, cancel := s.ControlContext()
		defer cancel()
		lockVal := "0"
		decor := "no"
		maximized := "yes"
		dropinCmd := "sudo rm -f /etc/systemd/system/ws-display.service.d/10-standard-res.conf"
		if v.Preferences.LockStandardResolution {
			lockVal = "1"
			decor = "yes"
			maximized = "no"
			dropinCmd = `sudo tee /etc/systemd/system/ws-display.service.d/10-standard-res.conf >/dev/null <<'DROPIN'
[Service]
ExecStart=
ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1920x1080 -depth 24 -rfbport 15900 -noWebsocket -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 60 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0
DROPIN`
		}
		script := fmt.Sprintf(`set -euo pipefail
sudo install -d -m 0755 /etc/workbench /etc/systemd/system/ws-display.service.d
printf 'CAGE_LOCK_STANDARD_RESOLUTION=%s\n' | sudo tee /etc/workbench/browser.env >/dev/null
sudo chmod 0644 /etc/workbench/browser.env
%s
sudo systemctl daemon-reload 2>/dev/null || true
sudo tee /etc/workbench/openbox.xml >/dev/null <<'OBXML'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>%s</decor><maximized>%s</maximized></application></applications>
</openbox_config>
OBXML
sudo systemctl restart ws-display ws-window-manager ws-browser 2>/dev/null || true
`, lockVal, dropinCmd, decor, maximized)
		if _, err := s.GuestControl(ctx, script, "display"); err != nil {
			s.log.Warn("apply lock standard resolution live failed", "err", err)
		}
	}
	if !changed && ready && oldPrefs.BlockHostingASN != v.Preferences.BlockHostingASN && s.deps.Safety != nil {
		if !s.deps.Safety.NetworkPaused() {
			return s.deps.Safety.RunSafetyCheck()
		}
	}
	if changed && wasReady {
		s.SetMessage("正在重新连接客机…")
		if err = s.StartEnvironment(false); err != nil {
			var network core.NetworkCheckError
			if errors.As(err, &network) {
				return fmt.Errorf("设置已保存，环境已启动。外网仍关闭，修复以下问题后可重新检测：%w", err)
			}
			return fmt.Errorf("设置已保存，环境尚未恢复就绪。请核对客机状态后重试启动：%w", err)
		}
	}
	return nil
}

func (s *Service) monitorNetworkTick() {
	timing := s.startMonitorTiming()
	defer s.recordMonitorTiming("network", timing)
	if s.StorageRecoveryStatus().Required {
		timing.result = "storage_recovery_pending"
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.MonitorProxyInterface()
		timing.stage("physical_interface")
		_ = s.deps.Proxy.CheckProxyHealth(s.LifetimeContext())
		timing.stage("proxy_health")
	}
	if s.deps.Safety != nil {
		s.deps.Safety.MonitorSafety()
		timing.stage("safety")
		s.deps.Safety.RecoverNetwork()
		timing.stage("recovery")
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.RefreshProxySubscriptions(s.LifetimeContext())
		timing.stage("subscriptions")
	}
}

func (s *Service) monitorNetwork(ctx context.Context) {
	s.runNetworkMonitor(ctx, s.monitorNetworkTick)
}

func (s *Service) runNetworkMonitor(ctx context.Context, tick func()) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	skipped := 0
	for ctx.Err() == nil {
		s.mu.Lock()
		yielded := s.projectOperationWaiters > 0
		acquired := !yielded && s.op.TryLock()
		if acquired {
			s.networkMonitorDone = make(chan struct{})
		}
		s.mu.Unlock()
		if acquired {
			skipped = 0
			tick()
			s.mu.Lock()
			s.op.Unlock()
			close(s.networkMonitorDone)
			s.networkMonitorDone = nil
			s.mu.Unlock()
		} else if yielded {
			skipped = 0
			timing := s.startMonitorTiming()
			timing.result = "project_operations_waiting"
			s.recordMonitorTiming("network", timing)
		} else {
			skipped++
			timing := s.startMonitorTiming()
			timing.result = "operation_lock_busy"
			timing.stages = append(timing.stages, fmt.Sprintf("consecutive_lock_skips=%d", skipped))
			s.recordMonitorTiming("network", timing)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func vmAlive(profile, workspace string) bool {
	if workspace == "" {
		return false
	}
	b, e := os.ReadFile(filepath.Join(profile, "state", "lima", cage.InstanceName(profile, workspace), "cage-running.json"))
	if e != nil {
		return false
	}
	var record struct {
		PID     int    `json:"pid"`
		Started string `json:"started"`
	}
	if json.Unmarshal(b, &record) != nil || record.PID < 1 {
		return false
	}
	return core.ProcessExists(record.PID) && cage.ProcessStartMatches(record.PID, record.Started)
}

// IsVMRunning reports whether the configured guest VM or container is currently running.
func (s *Service) IsVMRunning() bool {
	return vmAlive(s.profile, s.EnvironmentDir())
}

type monitorTiming struct {
	started, checkpoint time.Time
	until, verified     time.Time
	result              string
	stages              []string
}

func (s *Service) startMonitorTiming() *monitorTiming {
	now := time.Now()
	timing := &monitorTiming{started: now, checkpoint: now, result: "completed"}
	snap := s.safetySnapshot()
	timing.verified = snap.VerifiedAt
	if snap.Gate != nil {
		timing.until = snap.Gate.Until
	}
	return timing
}

func (t *monitorTiming) stage(name string) {
	now := time.Now()
	t.stages = append(t.stages, fmt.Sprintf("%s_ms=%d", name, now.Sub(t.checkpoint).Milliseconds()))
	t.checkpoint = now
}

func (s *Service) recordMonitorTiming(kind string, timing *monitorTiming) {
	if s.profile == "" {
		return
	}
	finished := time.Now()
	age, remainingStart, remainingEnd := int64(-1), int64(-1), int64(-1)
	if !timing.verified.IsZero() {
		age = timing.started.Sub(timing.verified).Milliseconds()
	}
	if !timing.until.IsZero() {
		remainingStart = timing.until.Sub(timing.started).Milliseconds()
		remainingEnd = timing.until.Sub(finished).Milliseconds()
	}
	_ = s.store().Record("info", "network-monitor", fmt.Sprintf(
		"monitor=%s started=%s duration_ms=%d result=%s verified_age_ms=%d lease_known=%t lease_remaining_start_ms=%d lease_remaining_end_ms=%d %s",
		kind, timing.started.UTC().Format(time.RFC3339Nano), finished.Sub(timing.started).Milliseconds(),
		timing.result, age, !timing.until.IsZero(), remainingStart, remainingEnd, strings.Join(timing.stages, " ")))
}
