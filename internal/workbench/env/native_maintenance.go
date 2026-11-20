package env

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type nativeComponentSnapshot struct {
	Manifest  *cage.GuestManifest `json:"manifest"`
	Tools     map[string]string   `json:"tools"`
	Installed bool                `json:"installed"`
	Missing   []string            `json:"missing"`
	Error     string              `json:"error"`
}

func (s *Service) nativeComponentKit() (string, string) {
	system := guestos.Windows11
	if s.macosGuest != nil {
		system = guestos.MacOS
	}
	return filepath.Join(filepath.Dir(s.exe), "guest-os"), system
}

func (s *Service) readNativeComponents(ctx context.Context) (nativeComponentSnapshot, error) {
	var snapshot nativeComponentSnapshot
	if s.macosGuest != nil {
		probe := s.deps.Assets.NativeComponentProbePy
		if probe == "" {
			return snapshot, errors.New("native component probe script missing")
		}
		command := shellescape.QuoteCommand([]string{"/usr/local/libexec/ws-cli/bin/python3", "-I", "-c", probe})
		data, err := s.Guest(ctx, "exec "+command)
		if err != nil {
			return snapshot, err
		}
		return snapshot, json.Unmarshal(data, &snapshot)
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile, "versions")
	if err != nil {
		return snapshot, err
	}
	var data bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &data, Remaining: 64 << 10}
	cmd.Stderr = io.Discard
	if err = cmd.Run(); err != nil {
		return snapshot, err
	}
	return snapshot, json.Unmarshal(data.Bytes(), &snapshot)
}

func (s *Service) handleNativeEnvironmentVersions(c *gin.Context) {
	kit, system := s.nativeComponentKit()
	required, kitError := guestos.RequiredNativeComponents(kit, system)
	components := ComponentVersions{Status: "stopped", Required: required.GuestManifest}
	tools := map[string]ToolVersion{}
	for name, version := range required.Tools {
		tools[name] = ToolVersion{Required: version}
	}
	detail := ""
	running := s.IsVMRunning()
	installed := false
	if running {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 25*time.Second)
		snapshot, err := s.readNativeComponents(ctx)
		cancel()
		components.Current = snapshot.Manifest
		components.UpdateRequired = true
		components.Status = "update_required"
		installed = snapshot.Installed
		if err != nil {
			detail = "客机组件版本暂时无法核验。旧环境可以同步环境组件；请先登录客机，再重试。"
		} else {
			detail = snapshot.Error
			if snapshot.Manifest != nil && kitError == nil && snapshot.Installed && snapshot.Manifest.Protocol == required.Protocol && snapshot.Manifest.Revision == required.Revision {
				components.Status = "current"
				components.UpdateRequired = false
			}
			for name, current := range snapshot.Tools {
				item := tools[name]
				item.Current = current
				tools[name] = item
			}
			if len(snapshot.Missing) > 0 {
				detail = "部分客机组件缺失或内容已变化，请同步环境组件。"
			}
		}
	}
	if kitError != nil {
		components.Status = "unknown"
		components.UpdateRequired = false
		detail = "此应用的原生组件包无法核验，请重新安装完整的 Cage 应用。"
	}
	s.mu.Lock()
	busy := s.jobs.snapshot().Running
	identity := s.identity
	s.mu.Unlock()
	c.JSON(http.StatusOK, EnvironmentVersionsResponse{
		VMRunning:          running,
		Busy:               busy,
		Components:         components,
		Controller:         identity,
		Tools:              tools,
		Installed:          &installed,
		ToolsUpdateAllowed: running && kitError == nil && !busy,
		Error:              detail,
		Maintenance: &MaintenanceInfo{
			Native:                      true,
			GuestSystem:                 system,
			RequiresClosedTerminals:     true,
			RequiresSystemAuthorization: true,
		},
	})
}

func (s *Service) nativeMaintenancePreflight() error {
	if s.macosGuest == nil && s.windowsGuest == nil {
		return nil
	}
	hasTerminals := s.deps.Terminals != nil && s.deps.Terminals.HasLiveTerminals()
	hasMobile := s.deps.Mobile != nil && (s.deps.Mobile.HasActiveTurns() || len(s.deps.Mobile.AccountActiveCounts()) != 0)
	if hasTerminals || hasMobile {
		return errors.New("请先保存工作，结束正在运行的终端和 Claude Code 轮次，再重试更新。更新会重启客机连接组件；聊天历史、项目和登录资料会保留。")
	}
	if !s.IsVMRunning() {
		return errors.New("请先启动并登录客机，再更新环境组件。")
	}
	return nil
}

func (s *Service) maintainNativeComponents(tools bool) error {
	if err := s.nativeMaintenancePreflight(); err != nil {
		return err
	}
	kit, system := s.nativeComponentKit()
	manifest, err := guestos.RequiredNativeComponents(kit, system)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(s.profile, "native-components-*.json")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	data, err := json.Marshal(manifest)
	if err == nil {
		_, err = file.Write(data)
	}
	err = errors.Join(err, file.Close())
	if err != nil {
		return err
	}
	if err = s.closeProxyGate("正在更新原生客机组件，外网等待重新检查"); err != nil {
		return err
	}
	s.mu.Lock()
	s.ready = false
	s.guestUpdateRequired = true
	s.macComponentsChecked = false
	s.guestUpdateError = "原生组件更新尚未完成，可以保留当前环境重试。"
	s.mu.Unlock()
	s.publishStatus()
	if s.deps.Browser != nil {
		s.deps.Browser.CloseWindowsBrowser()
	}
	if s.deps.Safety != nil {
		s.deps.Safety.CloseWindowsNetwork()
	}
	if s.deps.Projects != nil {
		s.deps.Projects.CloseProjectShares()
	}
	s.SetMessage("正在更新原生客机组件，保留系统磁盘、账户和项目数据…")
	var command *exec.Cmd
	if system == guestos.MacOS {
		command = exec.CommandContext(s.OperationContext(), s.exe, "guest-os", "macos", "update-components", "--manifest", file.Name())
		if tools {
			command.Args = append(command.Args, "--tools")
		}
		command.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath)
	} else {
		command, err = guestos.WindowsMaintenanceCommand(s.OperationContext(), s.profile, kit, file.Name(), tools)
		if err != nil {
			return err
		}
	}
	command.Stdout, command.Stderr = s.jobs.execution(), s.jobs.execution()
	if err = command.Run(); err != nil {
		return core.ExecutionFailure("更新原生客机组件", err, s.jobs.snapshot().Log)
	}
	ctx, cancel := context.WithTimeout(s.OperationContext(), 25*time.Second)
	snapshot, err := s.readNativeComponents(ctx)
	cancel()
	if err != nil || snapshot.Manifest == nil || !snapshot.Installed || snapshot.Manifest.Revision != manifest.Revision || snapshot.Manifest.Protocol != manifest.Protocol {
		return errors.New("更新后的客机组件未通过实际文件核验，请保留环境并重试同步组件。")
	}
	if err = s.Attach(); err != nil {
		return err
	}
	s.mu.Lock()
	s.guestUpdateRequired = false
	s.guestUpdateError = ""
	s.mu.Unlock()
	s.publishStatus()
	if s.deps.Safety != nil {
		return s.deps.Safety.CheckNetworkIfWanted()
	}
	return nil
}
