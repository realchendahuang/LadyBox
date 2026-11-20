package safety

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) windowsGuestObservation(ctx context.Context, input map[string]any) (guestObservation, error) {
	wp := s.windowsProfile()
	if wp != nil && wp.Remote() {
		return s.remoteWindowsObservation(ctx, input)
	}
	var observation guestObservation
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return observation, err
	}
	input["timezone"] = cfg.Timezone
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile(), "safety")
	if err != nil {
		return observation, err
	}
	data, err := json.Marshal(input)
	if err != nil {
		return observation, err
	}
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	cmd.Stderr = io.Discard
	var output bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &output, Remaining: 64 << 10}
	if err = cmd.Run(); err != nil {
		return observation, errors.New("Windows 客机检测未返回完整结果")
	}
	var failure struct {
		Error      string `json:"error"`
		Stage      string `json:"stage"`
		Code       string `json:"error_code"`
		NativeCode int    `json:"native_code"`
	}
	if json.Unmarshal(output.Bytes(), &failure) == nil && failure.Error == "safety_probe_failed" {
		stages := map[string]bool{"request": true, "environment": true, "network": true, "public-tcp": true, "udp": true, "dns": true, "project-grant": true, "shared-read": true, "shared-write": true, "private-scope": true}
		codes := map[string]bool{"invalid_probe": true, "access_denied": true, "file_io": true, "socket": true, "probe_failed": true}
		if stages[failure.Stage] && codes[failure.Code] && failure.NativeCode >= 0 && failure.NativeCode <= 65535 {
			s.logger.Warn("windows safety probe stage failed",
				slog.String("source", "windows-safety"),
				slog.String("stage", failure.Stage),
				slog.String("code", failure.Code),
				slog.Int("native_code", failure.NativeCode),
			)
		}
	}
	return decodeWindowsObservation(output.Bytes())
}

func decodeWindowsObservation(data []byte) (guestObservation, error) {
	var observation guestObservation
	var status struct {
		Error string `json:"error"`
		Stage string `json:"stage"`
	}
	if json.Unmarshal(data, &status) != nil {
		return observation, errors.New("Windows 客机检查没有完成，外网保持关闭；请查看具体检查阶段后重试")
	}
	if status.Error != "" {
		stage := map[string]string{
			"request": "请求校验", "environment": "系统读回", "network": "代理与 DNS",
			"public-tcp": "公网连接约束", "udp": "UDP 约束", "dns": "公共 DNS 约束",
			"project-grant": "项目授权", "shared-read": "共享文件读取",
			"shared-write": "共享文件写回", "private-scope": "私有目录约束",
		}[status.Stage]
		if stage == "" {
			stage = "客机"
		}
		return observation, errors.New("Windows " + stage + "检查没有完成，外网保持关闭")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	if decoder.Decode(&observation) != nil || decoder.Decode(new(any)) != io.EOF {
		return observation, errors.New("Windows 客机检测返回无效结果")
	}
	if observation.TZ == "" || observation.SystemTimezone == "" || observation.ProcessLocale == "" || observation.SystemLocale == "" || !observation.LocaleValid {
		return observation, errors.New("Windows 客机检查缺少系统读回结果，外网保持关闭")
	}
	return observation, nil
}

func (s *Service) windowsVMLayout() (bool, bool) {
	wp := s.windowsProfile()
	if wp == nil || wp.Remote() {
		// A cloud NIC and system disk are not a zero-NIC Hyper-V guest.
		return false, false
	}
	ctx, cancel := s.controlContext()
	defer cancel()
	report, err := guestos.InspectHyperV(ctx, wp.VMID)
	if err != nil || report.VM == nil || report.Lookup != "found" {
		return false, false
	}
	vm := report.VM
	network := vm.NetworkAdapterCount == 0 && vm.Generation == 2 && vm.SecureBoot && vm.VirtualTPM
	if s.deps.Projects == nil {
		return false, network
	}
	projects, err := s.deps.Projects.ProjectPaths()
	if err != nil {
		return false, network
	}
	envDir := s.envDir()
	allowed := make([]string, 0, len(projects)+1)
	allowed = append(allowed, envDir)
	allowed = append(allowed, projects...)
	if !s.deps.Projects.WindowsVMLayoutProjectSharesValid(envDir, allowed) {
		return false, network
	}
	id, _, _, err := s.deps.Projects.WindowsProjectForHost(envDir)
	if err != nil || id == "" {
		return false, network
	}
	return vm.DiskCount == 1 && vm.SingleLocalVHDX != nil && *vm.SingleLocalVHDX, network
}

func windowsGuestSettingsMatch(observation guestObservation, cfg cage.Config) bool {
	locale := strings.ReplaceAll(strings.TrimSuffix(cfg.Locale, ".UTF-8"), "_", "-")
	return observation.LocaleValid &&
		effectiveWindowsZone(observation.SystemTimezone) == effectiveWindowsZone(cfg.Timezone) &&
		effectiveWindowsZone(observation.TZ) == effectiveWindowsZone(cfg.Timezone) &&
		strings.EqualFold(observation.ProcessLocale, locale) &&
		strings.EqualFold(observation.SystemLocale, locale)
}

func effectiveWindowsZone(zone string) string {
	switch zone {
	case "Etc/UTC", "Etc/GMT", "UTC", "GMT":
		return "UTC"
	default:
		return zone
	}
}

func (s *Service) windowsBoundaryInput(root, private, shared, challenge string, input map[string]any) error {
	if s.deps.Projects == nil {
		return errors.New("Windows 环境目录尚未连接")
	}
	id, _, grant, err := s.deps.Projects.WindowsProjectForHost(root)
	if err != nil || id == "" {
		return errors.New("Windows 环境目录尚未连接")
	}
	input["project_id"] = id
	input["grant"] = grant
	input["shared_name"] = filepath.Base(shared)
	input["private_name"] = filepath.Base(private)
	input["challenge"] = challenge
	delete(input, "private_file")
	delete(input, "shared_file")
	return nil
}

// ApplyWindowsGuestSettings pushes updated timezone and locale configuration to the Windows guest.
func (s *Service) ApplyWindowsGuestSettings(ctx context.Context, cfg cage.Config) error {
	if s.deps.Desktop == nil {
		return errors.New("Windows 客机配置服务尚未就绪")
	}
	payload := windowsSettingsInput(cfg)
	var response struct {
		OK     bool   `json:"ok"`
		Error  string `json:"error"`
		Detail string `json:"detail"`
	}
	if err := s.deps.Desktop.WindowsDesktopRequest(ctx, "settings", payload, &response); err != nil {
		return err
	}
	if !response.OK {
		if response.Error != "" {
			return errors.New(response.Error)
		}
		return errors.New("Windows 客机未能保存时区或语言设置")
	}
	return nil
}

func windowsSettingsInput(cfg cage.Config) map[string]string {
	return map[string]string{"action": "apply", "timezone": cfg.Timezone, "locale": cfg.Locale, "browser_language": cfg.BrowserLanguage}
}
