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
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const offlineNoProxyReason = "未配置代理，隔离环境当前以离线模式运行；需要联网或登录账号时请先配置代理"

func (s *Service) hasAppliedManagedProxy(cfg cage.Config) (managedproxy.Store, bool) {
	if cfg.RequireManagedProxy(s.profile) != nil {
		return managedproxy.Store{}, false
	}
	if s.deps.Proxy == nil {
		return managedproxy.Store{}, true
	}
	p, err := managedproxy.Load(s.profile)
	if err != nil || p.Selected == "" || p.Endpoint() != cfg.ProxyURL || p.Revision != cfg.ProxyRevision {
		return managedproxy.Store{}, false
	}
	return p, true
}

func (s *Service) publishOfflineGate(reason string) {
	_ = s.closeProxyGate(reason)
	if s.deps.Safety == nil {
		return
	}
	s.deps.Safety.SetMonitorError("")
	if client, err := s.deps.Safety.GateClient(); err == nil {
		if state, err := client.Status(context.Background()); err == nil {
			if state.Mode != cage.GateClosed || state.Reason != reason {
				if closed, closeErr := client.Close(context.Background(), reason); closeErr == nil {
					state = closed
				}
			}
			s.deps.Safety.PublishGate(state)
			return
		}
	}
	if existing := s.deps.Safety.SafetySnapshot().Gate; existing == nil || existing.Mode != cage.GateClosed {
		s.deps.Safety.PublishGate(cage.GateStatus{
			Policy: cage.SafetyPolicyVersion,
			Mode:   cage.GateClosed,
			Reason: reason,
		})
	}
}

func (s *Service) attachGuest() error {
	if s.attachHook != nil {
		return s.attachHook()
	}
	return s.Attach()
}

func (s *Service) invokeCage(args ...string) error {
	return s.invokeCageWithEnv(nil, args...)
}

func (s *Service) invokeCageWithEnv(extraEnv []string, args ...string) error {
	if s.runCageEnvHook != nil {
		return s.runCageEnvHook(extraEnv, args...)
	}
	if s.runCageHook != nil {
		return s.runCageHook(args...)
	}
	return s.runCage(extraEnv, args...)
}

func (s *Service) invokeCageUpWithVerifiedProbe(token string) error {
	var extraEnv []string
	if token != "" {
		extraEnv = []string{verifiedExitProbeEnv + "=" + token}
	} else {
		// Strip any inherited value in child cmd.Env without mutating process os.Environ().
		extraEnv = []string{verifiedExitProbeEnv}
	}
	return s.invokeCageWithEnv(extraEnv, "up")
}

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
	proxyStore, hasManagedProxy := s.hasAppliedManagedProxy(cfg)
	if hasManagedProxy && s.deps.Proxy != nil {
		name, e := s.deps.Proxy.PhysicalProxyInterface(s.OperationContext())
		if e != nil {
			_ = s.closeProxyGate(e.Error())
			return e
		}
		bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(s.profile), "config.yaml"))
		if bound != name || !managedproxy.Running(s.OperationContext(), s.profile, proxyStore) {
			if e = s.deps.Proxy.ActivateProxy(proxyStore, cfg); e != nil {
				return e
			}
			cfg, e = core.LoadConfig(s.configPath)
			if e != nil {
				return e
			}
		}
	}

	attachErr := s.attachGuest()
	if errors.Is(attachErr, core.ErrGuestUpdateRequired) {
		return s.synchronizeEnvironment()
	}
	if attachErr == nil {
		if !hasManagedProxy {
			s.publishOfflineGate(offlineNoProxyReason)
			return nil
		}
		if s.deps.Safety != nil {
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
			s.SetMessage("正在重启环境以加载外网保护控制器…")
			if err := s.StopEnvironment(); err != nil {
				return err
			}
		}
	}
	var verifiedProbeToken string
	var cleanupProbeKey func()
	defer func() {
		if cleanupProbeKey != nil {
			cleanupProbeKey()
		}
	}()
	if hasManagedProxy {
		s.mu.Lock()
		preferences := s.preferences
		auto := preferences.AutoTimezone
		s.mu.Unlock()
		s.SetMessage("正在验证代理出口…")
		var loc core.Location
		var probeErr error
		var probeVerifiedAt time.Time
		if s.deps.Proxy != nil {
			loc, probeErr = s.deps.Proxy.ProbeLocation(s.OperationContext(), cfg)
			if probeErr == nil {
				probeVerifiedAt = maintenanceNowFn()
			}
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
			if !updated.Equal(cfg) {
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
		if s.deps.Proxy != nil && probeErr == nil && loc.IP != "" {
			observed := exitLocation(loc)
			if within, _ := cfg.ExitPolicy.Evaluate(loc.IP, &observed); within == cage.CheckPassed {
				if tok, cleanup, tokErr := encodeVerifiedExitProbeForProfile(s.Profile(), cfg, loc.IP, loc.CountryCode, probeVerifiedAt, s.jobs.execution().id); tokErr == nil {
					verifiedProbeToken = tok
					cleanupProbeKey = cleanup
				}
			}
		}
	}
	if _, err = os.Stat(filepath.Join(s.profile, "state", ".agent-vm-base-version")); os.IsNotExist(err) {
		s.SetMessage("首次准备 Linux 环境与开发工具，可能需要数分钟…")
		job := s.jobs.execution()
		job.setSetupProgress(&SetupProgress{Phase: "image", System: "debian-13", Label: "正在准备 Debian 13 镜像"})
		if err = s.invokeCage("setup"); err != nil {
			return err
		}
		job.setSetupProgress(&SetupProgress{Phase: "services", Label: "正在启动浏览器"})
		defer job.setSetupProgress(nil)
	}
	s.SetMessage("正在启动浏览器与共享文件…")
	if err = s.invokeCageUpWithVerifiedProbe(verifiedProbeToken); err != nil {
		return err
	}
	s.clearPendingRevokedProjects()
	for range 8 {
		if s.OperationContext().Err() != nil {
			return s.OperationContext().Err()
		}
		if err = s.attachGuest(); err == nil {
			if !hasManagedProxy {
				s.publishOfflineGate(offlineNoProxyReason)
				return nil
			}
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
	return s.stopEnvironmentWithEnv(nil)
}

func (s *Service) stopEnvironmentWithEnv(extraEnv []string) (returned error) {
	explicitStop := s.jobs.snapshot().Kind == "stop"
	defer func() {
		if explicitStop && returned == nil {
			returned = managedproxy.Stop(s.profile)
		}
		s.publishStatus()
	}()
	s.SetMessage("正在停止 LadyBox 环境…")
	if (explicitStop || s.jobs.snapshot().Kind == "storage") && cage.InstanceJobID(filepath.Join(s.profile, "state"), "base-building") != "" {
		if err := s.invokeCageWithEnv(extraEnv, "stop", "--keep-proxy", "base-building"); err != nil {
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
	if s.deps.OnBeforeStop != nil {
		s.deps.OnBeforeStop()
	}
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
	hasConfig := false
	for _, name := range []string{"vz.json", "lima.yaml"} {
		if _, err := os.Stat(filepath.Join(s.InstanceDir(), name)); err == nil {
			hasConfig = true
			break
		}
	}
	if !hasConfig {
		return nil
	}
	// Internal restarts keep the already validated core alive. Explicit stop
	// releases it above only after the environment has stopped successfully.
	return s.invokeCageWithEnv(extraEnv, "stop", "--keep-proxy")
}

// StopEnvironmentCold forces a clean ACPI cold shutdown and discards any saved
// VZ suspend image so subsequent starts boot cleanly with updated hardware,
// timezone/locale config, or restored userdata disks.
func (s *Service) StopEnvironmentCold() error {
	err := s.stopEnvironmentWithEnv([]string{"LADYBOX_COLD_STOP=1"})
	if instDir := s.InstanceDir(); instDir != "" {
		_ = os.Remove(filepath.Join(instDir, vzengine.SuspendStateFile))
		_ = os.Remove(filepath.Join(instDir, vzengine.SuspendMetaFile))
	}
	return err
}

// Apply persists validated settings and optionally restarts/rechecks the environment.
func (s *Service) Apply(v core.SavedProfile, validate bool) error {
	var err error
	v, err = s.validateSavedProfile(v)
	if err != nil {
		return err
	}
	old, err := core.LoadConfig(s.configPath)
	if err != nil {
		return err
	}
	// Network endpoints are generated by the node manager, including restore.
	v.Config.ProxyURL, v.Config.ProxyRevision = old.ProxyURL, old.ProxyRevision
	if err := v.Config.Validate(); err != nil {
		return err
	}
	s.mu.RLock()
	oldPrefs := s.preferences
	prof := s.profile
	s.mu.RUnlock()
	wasReady := vmAlive(prof, core.EnvironmentWorkspace(prof))
	var resumeVersion uint64
	if s.deps.Safety != nil {
		resumeVersion = s.deps.Safety.PauseVersion()
	}
	if execution := s.jobs.execution(); execution.id != "" {
		resumeVersion = execution.pauseVersion
	}
	exitPolicyChanged := old.ExitPolicy.Normalized() != v.Config.ExitPolicy.Normalized()
	regionPrefChanged := oldPrefs.AutoTimezone != v.Preferences.AutoTimezone || oldPrefs.AutoBrowserLanguage != v.Preferences.AutoBrowserLanguage
	vmConfigChanged := !old.EqualExceptExitPolicy(v.Config) || regionPrefChanged
	if (vmConfigChanged || exitPolicyChanged) && validate && old.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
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
		// AutoRegionSettings may adjust timezone/locale/language when AutoTimezone or AutoBrowserLanguage is enabled;
		// re-evaluate whether VM restart is required vs ExitPolicy-only hot reload.
		exitPolicyChanged = old.ExitPolicy.Normalized() != v.Config.ExitPolicy.Normalized()
		vmConfigChanged = !old.EqualExceptExitPolicy(v.Config) || regionPrefChanged
	}
	if vmConfigChanged {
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
		if err = s.StopEnvironmentCold(); err != nil {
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
	v.Config.ExitPolicy = v.Config.ExitPolicy.Normalized()
	if err = v.Config.Validate(); err != nil {
		return err
	}
	if v.Config.RequireManagedProxy(s.profile) == nil && s.deps.Proxy != nil {
		err = s.deps.Proxy.SaveExitPolicyConfig(v.Config)
	} else {
		err = core.WritePrivate(s.configPath, v.Config)
	}
	if err != nil {
		return err
	}
	s.prefsWriteMu.Lock()
	persistedPrefs := struct {
		core.Preferences
		IdleSuspendMinutes int `json:"idle_suspend_minutes"`
	}{
		Preferences:        v.Preferences,
		IdleSuspendMinutes: v.Preferences.IdleSuspendMinutes,
	}
	if err = core.WritePrivate(filepath.Join(s.profile, "workbench.json"), persistedPrefs); err != nil {
		s.prefsWriteMu.Unlock()
		_ = core.WritePrivate(s.configPath, old)
		return err
	}
	s.mu.Lock()
	s.preferences = v.Preferences
	s.idleSuspendConfigured = true
	s.credentials.LockStandardResolution = v.Preferences.LockStandardResolution
	ready := s.ready
	s.mu.Unlock()
	s.prefsWriteMu.Unlock()
	s.jobs.execution().settingsSaved()
	if !vmConfigChanged && ready && oldPrefs.EffectiveBrowserHomeURL() != v.Preferences.EffectiveBrowserHomeURL() && s.deps.Browser != nil {
		ctx, cancel := s.ControlContext()
		defer cancel()
		if err = s.deps.Browser.SetBrowserHome(ctx, v.Preferences.EffectiveBrowserHomeURL()); err != nil {
			return fmt.Errorf("设置已保存，但浏览器暂时未能应用默认网站，请恢复连接后重试：%w", err)
		}
	}
	if !vmConfigChanged && ready && oldPrefs.LockStandardResolution != v.Preferences.LockStandardResolution && !s.isHostBrowserMode() {
		ctx, cancel := s.ControlContext()
		defer cancel()
		script, tmplErr := s.buildLockStandardResolutionScript(v.Preferences.LockStandardResolution)
		if tmplErr != nil {
			s.log.Warn("render lock standard resolution script failed", "err", tmplErr)
		} else if _, err := s.GuestControl(ctx, script, "display"); err != nil {
			s.log.Warn("apply lock standard resolution live failed", "err", err)
		}
	}
	if !vmConfigChanged && ready && s.isHostBrowserMode() && s.deps.Browser != nil {
		if hb, ok := s.deps.Browser.(core.HostBrowserProvider); ok {
			pushCtx, pushCancel := s.ControlContext()
			_ = hb.PushRuntimePolicy(pushCtx)
			pushCancel()
		}
	}
	if !vmConfigChanged && ready && (oldPrefs.BlockHostingASN != v.Preferences.BlockHostingASN || exitPolicyChanged) && v.Config.RequireManagedProxy(s.profile) == nil && s.deps.Safety != nil {
		if !s.deps.Safety.NetworkPaused() {
			return s.deps.Safety.RunSafetyCheck()
		}
	}
	if vmConfigChanged && wasReady {
		s.SetMessage("正在重新连接隔离环境…")
		if err = s.StartEnvironment(false); err != nil {
			var network core.NetworkCheckError
			if errors.As(err, &network) {
				return fmt.Errorf("设置已保存，环境已启动。外网仍关闭，修复以下问题后可重新检测：%w", err)
			}
			return fmt.Errorf("设置已保存，环境尚未恢复就绪。请核对隔离环境状态后重试启动：%w", err)
		}
	}
	return nil
}

// buildLockStandardResolutionScript builds the guest shell script for toggling
// LockStandardResolution live. It renders through GuestProfile.Linux so random
// browser usernames are respected, preserves existing ws-display.service
// -PasswordFile flags in place, and idempotently ensures both
// -DisableBasicAuth and -SendCutText=0 are present in both directions.
func (s *Service) buildLockStandardResolutionScript(lock bool) (string, error) {
	lockVal := "0"
	decor := "no"
	maximized := "yes"
	removeDropinCmd := "sudo rm -f /etc/systemd/system/ws-display.service.d/10-standard-res.conf"
	if lock {
		lockVal = "1"
		decor = "yes"
		maximized = "no"
		removeDropinCmd = ":"
	}
	fallbackExec := `/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1920x1080 -depth 24 -rfbport 15900 -noWebsocket -DisableBasicAuth -SendCutText=0 -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 30 -CompareFB 1 -VideoOutTime 2 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0`
	rawScript := fmt.Sprintf(`set -euo pipefail
sudo install -d -m 0755 /etc/workbench /etc/systemd/system/ws-display.service.d
sudo env CAGE_LOCK_STANDARD_RESOLUTION=%s CAGE_FALLBACK_EXEC='%s' python3 - <<'PYDISPLAY'
import os, shlex, tempfile
from pathlib import Path

unit_path = Path(os.environ.get("CAGE_DISPLAY_UNIT", "/etc/systemd/system/ws-display.service"))
dropin_path = Path(os.environ.get("CAGE_DISPLAY_DROPIN", "/etc/systemd/system/ws-display.service.d/10-standard-res.conf"))
lock_std = os.environ.get("CAGE_LOCK_STANDARD_RESOLUTION") == "1"
fallback_exec = os.environ["CAGE_FALLBACK_EXEC"]

def atomic_write(path, content, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

def parse_service_execstart(text):
    lines = text.splitlines(keepends=True)
    in_service = False
    i = 0
    while i < len(lines):
        raw_line = lines[i].rstrip("\r\n")
        stripped = raw_line.lstrip()
        if stripped.startswith("[") and stripped.rstrip().endswith("]"):
            in_service = (stripped.rstrip() == "[Service]")
            i += 1
            continue
        if in_service and stripped.startswith("ExecStart="):
            start = i
            rhs = stripped[len("ExecStart="):]
            parts = []
            cur = rhs
            while True:
                if cur.endswith("\\"):
                    parts.append(cur[:-1])
                    i += 1
                    while i < len(lines):
                        nxt_raw = lines[i].rstrip("\r\n")
                        nxt_stripped = nxt_raw.lstrip()
                        if nxt_stripped.startswith("#") or nxt_stripped.startswith(";"):
                            i += 1
                            continue
                        cur = nxt_raw
                        break
                    else:
                        break
                else:
                    parts.append(cur)
                    i += 1
                    break
            end = i
            cmd = " ".join(p.strip() for p in parts if p.strip()).strip()
            if cmd:
                return lines, start, end, cmd
            continue
        i += 1
    return lines, -1, -1, ""

def safe_split(cmd):
    try:
        return shlex.split(cmd)
    except ValueError:
        return None

def ensure_flags(cmd):
    tokens = safe_split(cmd)
    if not tokens:
        return None
    if "-DisableBasicAuth" not in tokens:
        if "-noWebsocket" in tokens:
            tokens.insert(tokens.index("-noWebsocket") + 1, "-DisableBasicAuth")
        else:
            tokens.append("-DisableBasicAuth")
    cleaned = []
    has_sendcut = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "-SendCutText=0":
            if not has_sendcut:
                cleaned.append(tok)
                has_sendcut = True
        elif tok.startswith("-SendCutText="):
            if not has_sendcut:
                cleaned.append("-SendCutText=0")
                has_sendcut = True
        elif tok == "-FrameRate" and i + 1 < len(tokens) and tokens[i + 1] == "60":
            cleaned.extend(["-FrameRate", "30"])
            i += 2
            continue
        elif tok == "-FrameRate=60":
            cleaned.extend(["-FrameRate", "30"])
        else:
            cleaned.append(tok)
        i += 1
    if not has_sendcut:
        if "-DisableBasicAuth" in cleaned:
            cleaned.insert(cleaned.index("-DisableBasicAuth") + 1, "-SendCutText=0")
        elif "-noWebsocket" in cleaned:
            cleaned.insert(cleaned.index("-noWebsocket") + 1, "-SendCutText=0")
        else:
            cleaned.append("-SendCutText=0")
    has_tuning_profile = any(
        t in ("-FrameRate", "-DynamicQualityMin") or t.startswith("-FrameRate=") or t.startswith("-DynamicQualityMin=")
        for t in cleaned
    )
    if has_tuning_profile:
        if not any(t == "-CompareFB" or t.startswith("-CompareFB=") for t in cleaned):
            insert_at = cleaned.index("-FrameRate") + 2 if "-FrameRate" in cleaned and cleaned.index("-FrameRate") + 1 < len(cleaned) else len(cleaned)
            cleaned[insert_at:insert_at] = ["-CompareFB", "1"]
        if not any(t == "-VideoOutTime" or t.startswith("-VideoOutTime=") for t in cleaned):
            insert_at = cleaned.index("-CompareFB") + 2 if "-CompareFB" in cleaned and cleaned.index("-CompareFB") + 1 < len(cleaned) else len(cleaned)
            cleaned[insert_at:insert_at] = ["-VideoOutTime", "2"]
    return shlex.join(cleaned)

def lock_geometry(cmd, geom="1920x1080"):
    normalized = ensure_flags(cmd)
    tokens = safe_split(normalized) if normalized else None
    if not tokens:
        fallback_norm = ensure_flags(fallback_exec)
        tokens = safe_split(fallback_norm) if fallback_norm else fallback_exec.split()
    out = []
    replaced = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "-geometry":
            if i + 1 < len(tokens) and not tokens[i + 1].startswith("-"):
                i += 2
            else:
                i += 1
            if not replaced:
                out.extend(["-geometry", geom])
                replaced = True
            continue
        if tok.startswith("-geometry="):
            i += 1
            if not replaced:
                out.extend(["-geometry", geom])
                replaced = True
            continue
        out.append(tok)
        i += 1
    if not replaced:
        insert_at = len(out)
        for idx, tok in enumerate(out):
            if tok.endswith("Xkasmvnc") or tok == "Xkasmvnc":
                insert_at = idx + 1
                if insert_at < len(out) and out[insert_at].startswith(":"):
                    insert_at += 1
                break
        out[insert_at:insert_at] = ["-geometry", geom]
    return shlex.join(out)

base_exec = ""
if unit_path.is_file():
    raw = unit_path.read_text(encoding="utf-8")
    lines, start, end, parsed_cmd = parse_service_execstart(raw)
    if parsed_cmd:
        normalized = ensure_flags(parsed_cmd)
        if normalized:
            base_exec = normalized
            if normalized != parsed_cmd:
                new_raw = "".join(lines[:start] + [f"ExecStart={normalized}\n"] + lines[end:])
                if new_raw != raw:
                    atomic_write(unit_path, new_raw, 0o644)

if lock_std:
    target_exec = lock_geometry(base_exec or fallback_exec, "1920x1080")
    atomic_write(dropin_path, f"[Service]\nExecStart=\nExecStart={target_exec}\n", 0o644)
PYDISPLAY
%s
printf 'CAGE_LOCK_STANDARD_RESOLUTION=%s\n' | sudo tee /etc/workbench/browser.env >/dev/null
sudo chmod 0644 /etc/workbench/browser.env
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
`, lockVal, fallbackExec, removeDropinCmd, lockVal, decor, maximized)
	return s.LinuxTemplate(rawScript)
}

const slowMonitorTickThreshold = 2 * time.Second

func (s *Service) monitorNetworkTick(timing *monitorTiming) {
	if s.StorageRecoveryStatus().Required {
		timing.result = "storage_recovery_pending"
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.MonitorProxyInterface()
		timing.stage("physical_interface")
		if err := s.deps.Proxy.CheckProxyHealth(s.LifetimeContext()); err != nil && s.deps.Safety != nil {
			if hr, ok := s.deps.Safety.(core.HardRevokeController); ok {
				hr.ClearHardRevoke()
			}
			s.deps.Safety.SetMonitorError(err.Error())
		}
		timing.stage("proxy_health")
	}
	if s.deps.Safety != nil {
		s.deps.Safety.MonitorSafety()
		timing.stage("safety")
		s.runUnderMonitorOpLock(func() {
			s.deps.Safety.RecoverNetwork()
		})
		timing.stage("recovery")
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.RefreshProxySubscriptions(s.LifetimeContext())
		timing.stage("subscriptions")
	}
}

type monitorLogFilter struct {
	initialized bool
	lastResult  string
	lastReady   bool
}

func (f *monitorLogFilter) shouldRecord(timing *monitorTiming, ready bool, readyChanged bool, skipped int, duration time.Duration) bool {
	if timing == nil {
		return false
	}
	if skipped > 0 {
		f.initialized = true
		f.lastResult = timing.result
		f.lastReady = ready
		return skipped == 1 || skipped == 3 || skipped%12 == 0
	}
	stateChanged := !f.initialized || timing.result != f.lastResult || readyChanged || ready != f.lastReady
	slow := duration >= slowMonitorTickThreshold
	anomaly := timing.result != "completed" && timing.result != "job_running" && timing.result != "vm_stopped"
	f.initialized = true
	f.lastResult = timing.result
	f.lastReady = ready
	return stateChanged || slow || anomaly
}

// monitorLoop runs environment health polling and network/safety checks
// sequentially on a single 5s schedule without holding s.op across slow
// guest or public-network HTTP probes, and skips guest/attach work while
// the VM is stopped.
func (s *Service) monitorLoop(ctx context.Context) {
	s.runUnifiedMonitor(ctx, 5*time.Second, func(timing *monitorTiming) bool {
		readyChanged := s.monitorEnvironmentTick(timing)
		if ctx.Err() != nil {
			return readyChanged
		}
		switch timing.result {
		case "vm_stopped":
			if s.deps.Proxy != nil && !s.StorageRecoveryStatus().Required {
				s.deps.Proxy.RefreshProxySubscriptions(s.LifetimeContext())
			}
			return readyChanged
		case "job_running", "operation_lock_busy", "project_operations_waiting":
			return readyChanged
		}
		if s.deps.Safety != nil {
			s.monitorNetworkTick(timing)
		}
		return readyChanged
	})
}

func (s *Service) runUnifiedMonitor(ctx context.Context, interval time.Duration, tick func(timing *monitorTiming) bool) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	skipped := 0
	var filter monitorLogFilter
	for ctx.Err() == nil {
		timing := s.startMonitorTiming()
		s.mu.Lock()
		yielded := s.projectOperationWaiters > 0
		acquired := !yielded && s.op.TryLock()
		if acquired {
			// Release s.op immediately after confirming no exclusive foreground
			// operation holds it so slow network/guest probes never block s.op;
			// mutating steps (such as initial Attach) acquire s.op briefly as needed.
			s.op.Unlock()
		}
		s.mu.Unlock()

		readyChanged := false
		if acquired {
			skipped = 0
			readyChanged = tick(timing)
			s.mu.Lock()
			ready := s.ready
			s.mu.Unlock()
			duration := time.Since(timing.started)
			if filter.shouldRecord(timing, ready, readyChanged, 0, duration) {
				s.recordMonitorTiming("unified", timing)
			}
		} else if yielded {
			skipped = 0
			timing.result = "project_operations_waiting"
			s.mu.Lock()
			ready := s.ready
			s.mu.Unlock()
			duration := time.Since(timing.started)
			if filter.shouldRecord(timing, ready, false, 0, duration) {
				s.recordMonitorTiming("unified", timing)
			}
		} else {
			skipped++
			timing.result = "operation_lock_busy"
			timing.stages = append(timing.stages, fmt.Sprintf("consecutive_lock_skips=%d", skipped))
			s.mu.Lock()
			ready := s.ready
			s.mu.Unlock()
			duration := time.Since(timing.started)
			if filter.shouldRecord(timing, ready, false, skipped, duration) {
				s.recordMonitorTiming("unified", timing)
			}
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
	path := filepath.Join(profile, "state", "lima", cage.InstanceName(profile, workspace), "cage-running.json")
	b, e := os.ReadFile(path)
	if e != nil {
		return false
	}
	if cage.IsEmptyJSON(b) {
		_, _ = cage.QuarantineCorruptJSON(path)
		return false
	}
	var record struct {
		PID     int    `json:"pid"`
		Started string `json:"started"`
	}
	if err := json.Unmarshal(b, &record); err != nil {
		if cage.IsCorruptJSON(err) {
			_, _ = cage.QuarantineCorruptJSON(path)
		}
		return false
	}
	if record.PID < 1 {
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
