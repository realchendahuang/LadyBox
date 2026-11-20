package env

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const macCLIInstall = "/usr/local/libexec/ws-cli"

func macOSInstanceRunning(instanceDir, backend string) bool {
	data, err := os.ReadFile(filepath.Join(instanceDir, "cage-running.json"))
	var record struct {
		PID     int    `json:"pid"`
		Started string `json:"started"`
	}
	if err != nil || json.Unmarshal(data, &record) != nil || record.PID < 1 {
		return false
	}
	if !core.ProcessExists(record.PID) || !cage.ProcessStartMatches(record.PID, record.Started) {
		return false
	}
	if backend == guestos.MacOSQEMU {
		path := filepath.Join(instanceDir, "qemu.pid")
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 32 {
			return false
		}
		data, err := os.ReadFile(path)
		pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))
		return err == nil && parseErr == nil && pid > 1 && core.ProcessExists(pid)
	}
	return true
}

// MacOSSSHCommand constructs an SSH command targeting the configured macOS guest user.
func (s *Service) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if s.macosGuest == nil {
		return &exec.Cmd{Err: errors.New("未配置 macOS 客机")}
	}
	base, err := guestos.MacOSSSHArgs(s.profile, s.macosGuest.User)
	if err != nil {
		return &exec.Cmd{Err: err}
	}
	cmd := exec.CommandContext(ctx, core.SSHExecutable(), append(base, args...)...)
	cmd.Env = core.SSHEnvironment()
	host.HideCommandWindow(cmd)
	return cmd
}

func (s *Service) checkMacOSGuest(ctx context.Context) error {
	if !s.IsVMRunning() {
		return errors.New("macOS 客机尚未启动")
	}
	if s.deps.Safety == nil {
		return errors.New("无法验证 macOS 客机的网络隔离状态")
	}
	client, err := s.deps.Safety.GateClient()
	if err != nil {
		return errors.New("无法验证 macOS 客机的网络隔离状态")
	}
	state, err := client.Status(ctx)
	if err != nil {
		return errors.New("无法验证 macOS 客机的网络门槛")
	}
	if state.Mode != cage.GateClosed {
		s.mu.Lock()
		ready := s.ready
		s.mu.Unlock()
		paused := s.deps.Safety.NetworkPaused()
		reason := ""
		switch {
		case s.MacSetupPending():
			reason = "首次系统设置期间外网关闭"
		case paused:
			reason = "网络保持暂停，请手动恢复后再联网"
		case !ready:
			reason = "客机重新连接，外网等待重新检查"
		default:
			cfg, cfgErr := core.LoadConfig(s.configPath)
			if state.Mode != cage.GateOpen || cfgErr != nil || state.Report == nil || !time.Now().Before(state.Until) || state.Report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()) != nil {
				reason = "网络授权未通过当前配置的完整检查"
			}
		}
		if reason != "" {
			state, err = client.Close(ctx, reason)
			if err != nil || state.Mode != cage.GateClosed {
				return errors.New("macOS 客机网络状态不能确认")
			}
		}
	}
	s.deps.Safety.PublishGate(state)
	probe := `test "$(uname -s)" = Darwin && [[ $(sysctl -n hw.model) == VirtualMac* ]] && test "$(id -un)" = ` +
		shellescape.Quote(s.macosGuest.User) + ` && [[ " $(id -Gn) " != *" admin "* ]]`
	if s.macosGuest.Backend == guestos.MacOSQEMU {
		probe = `/usr/local/libexec/ws-guest-check --expect ` + shellescape.Quote(s.macosGuest.UUID) + ` && test "$(id -un)" = ` + shellescape.Quote(s.macosGuest.User) + ` && [[ " $(id -Gn) " != *" admin "* ]]`
	}
	if _, err := s.Guest(ctx, probe); err != nil {
		return errors.New("无法以已绑定的普通用户连接到这台虚拟 Mac，请检查客机身份和 SSH 登录")
	}
	return nil
}

// macOSComponentReceiptProbe reads only the identity of the installed
// component receipt. Its file digests are checked by the explicit version view.
const macOSComponentReceiptProbe = `receipt=/var/db/ws-components.json
if ! test -e "$receipt"; then printf 'null'; exit 0; fi
exec /usr/local/libexec/ws-cli/bin/python3 -I -c '
import json, sys
try:
    with open(sys.argv[1]) as stream:
        value = json.load(stream)
    print(json.dumps({key: value.get(key) for key in ("protocol", "revision", "app_version", "system")}))
except (ValueError, AttributeError):
    print("null")
' "$receipt"`

var errMacOSComponentUpdate = errors.New("虚拟 Mac 的客机组件与当前 Cage 版本不一致，浏览器、剪贴板和声音可能无法连接。请保存工作后在环境设置中同步环境组件；系统磁盘、账户和项目数据会保留。")

func macOSComponentsDrifted(receipt []byte, required cage.GuestManifest) bool {
	var installed *struct {
		cage.GuestManifest
		System string `json:"system"`
	}
	if json.Unmarshal(receipt, &installed) != nil || installed == nil {
		return true
	}
	return installed.System != guestos.MacOS || installed.Protocol != required.Protocol || installed.Revision != required.Revision
}

func (s *Service) checkMacOSComponents() {
	kit, system := s.nativeComponentKit()
	required, err := guestos.RequiredNativeComponents(kit, system)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(s.LifetimeContext(), 10*time.Second)
	defer cancel()
	receipt, err := s.Guest(ctx, macOSComponentReceiptProbe)
	if err != nil {
		return
	}
	drifted := macOSComponentsDrifted(receipt, required.GuestManifest)
	s.mu.Lock()
	s.macComponentsChecked = true
	s.guestUpdateRequired = drifted
	s.mu.Unlock()
}

// CheckMacOSGuest probes macOS guest SSH readiness and tool versions.
func (s *Service) CheckMacOSGuest(ctx context.Context) error { return s.checkMacOSGuest(ctx) }

// AttachMacOSGuest attaches controller state to a running macOS guest.
func (s *Service) AttachMacOSGuest() error { return s.attachMacOSGuest() }

// StartMacOSGuest launches (when stopped) and attaches the macOS guest.
func (s *Service) StartMacOSGuest() error { return s.startMacOSGuest() }

func (s *Service) attachMacOSGuest() error {
	ctx, cancel := s.ControlContext()
	defer cancel()
	err := s.checkMacOSGuest(ctx)
	if err == nil && s.deps.Browser != nil {
		err = s.deps.Browser.SyncNativeProfile(ctx)
	}
	s.mu.Lock()
	if err != nil {
		s.macComponentsChecked = false
	}
	checkComponents := err == nil && !s.macComponentsChecked
	s.mu.Unlock()
	if checkComponents && !s.MacSetupPending() {
		s.checkMacOSComponents()
	}
	paused := s.deps.Safety != nil && s.deps.Safety.NetworkPaused()
	s.mu.Lock()
	newlyReady := !s.ready && err == nil
	checkAfterReconnect := newlyReady && !s.closing && !paused && !s.jobs.snapshot().Running
	s.ready = err == nil
	s.guestUpdateError = ""
	if err != nil {
		s.guestUpdateError = err.Error()
	} else if s.guestUpdateRequired {
		s.guestUpdateError = errMacOSComponentUpdate.Error()
	}
	s.mu.Unlock()
	s.publishStatus()
	if newlyReady && !s.MacSetupPending() {
		if s.deps.Projects != nil {
			s.deps.Projects.RestoreProjectShares()
		}
		if checkAfterReconnect {
			_, _ = s.SubmitJob("network-recovery", s.checkNetworkIfWanted)
		}
	} else if err == nil && !s.MacSetupPending() && s.deps.Projects != nil {
		s.deps.Projects.RetryMacOSProjectShares()
	}
	return err
}

func (s *Service) macOSLifecycleCommand(action string) error {
	ctx, cancel := context.WithTimeout(s.OperationContext(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, s.exe, "guest-os", "macos", action)
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath)
	job := s.jobs.execution()
	cmd.Stdout, cmd.Stderr = job, job
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("macOS 客机操作失败（%s）：%w", action, err)
	}
	return nil
}

func (s *Service) startMacOSGuest() error {
	if !s.IsVMRunning() {
		if err := s.macOSLifecycleCommand("start"); err != nil {
			return err
		}
	}
	if err := s.attachMacOSGuest(); err != nil {
		return err
	}
	if s.MacSetupPending() {
		return nil
	}
	return s.checkNetworkIfWanted()
}

// SyncMacOSRegion pushes timezone and locale configuration to the macOS guest
// account and waits until OS and process readbacks converge.
func (s *Service) SyncMacOSRegion(ctx context.Context, cfg cage.Config) error {
	script := s.deps.Assets.MacOSLocaleSH
	if script == "" {
		return errors.New("macOS locale sync script missing")
	}
	if s.deps.Safety == nil {
		return errors.New("安全控制器未初始化")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	s.SetMessage("正在应用 macOS 客机账户的地区与语言…")
	locale := strings.TrimSuffix(cfg.Locale, ".UTF-8")
	cmd := shellescape.QuoteCommand([]string{"/bin/bash", "-c", script, "ws-locale", "NSGlobalDomain", locale})
	if _, err := s.Guest(ctx, "exec "+cmd); err != nil {
		return fmt.Errorf("macOS 客机已启动，未能写入客机账户的地区与语言：%w", err)
	}
	s.SetMessage("正在等候 macOS 客机读回已保存的时区与语言…")
	var last core.MacOSGuestObservation
	for {
		got, err := s.deps.Safety.MacOSGuestObservation(ctx, map[string]any{"stage": "environment"})
		if err == nil {
			last = got
			if s.deps.Safety.GuestSettingsOK(got, cfg) {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.Canceled) {
				return ctx.Err()
			}
			return fmt.Errorf("macOS 客机的时区和语言尚未全部生效。期望 %s、%s，系统读回时区 %q、地区 %q、首选语言 %q，进程读回 %q、%q。外网保持关闭。可稍后重检，时区持续不符时请停止并重新启动客机。", cfg.Timezone, cfg.Locale, last.SystemTimezone, last.SystemLocale, last.SystemLanguage, last.TZ, last.ProcessLocale)
		case <-time.After(time.Second):
		}
	}
}

func (s *Service) stopMacOSGuest() error {
	s.mu.Lock()
	s.ready = false
	s.macSetupProjectsChecked = time.Time{}
	s.macSetupSharingConfirmed = false
	s.macSetupSharingAttempt = time.Time{}
	s.macSetupSharingStatus = MacOSScreenSharingStatus{}
	s.mu.Unlock()
	s.closeMacOSScreenSharing()
	if s.deps.Browser != nil {
		s.deps.Browser.CloseWindowsBrowser()
	}
	if s.deps.Terminals != nil {
		s.deps.Terminals.CloseAll()
	}
	if s.deps.Projects != nil {
		s.deps.Projects.CloseProjectShares()
	}
	return s.macOSLifecycleCommand("stop")
}
