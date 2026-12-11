package env

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os/exec"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

const guestConnectionSnapshot = `sudo cat /etc/workbench/browser-control.json; printf '\n'; cat "$HOME/.config/workbench/browser-password" 2>/dev/null || true; printf '\n'; if sudo test -f /etc/workbench/components.json; then sudo cat /etc/workbench/components.json; else printf 'null'; fi`

func parseGuestConnection(data []byte) (core.GuestCredentials, *cage.GuestManifest, error) {
	return parseGuestConnectionForMode(data, false)
}

func parseGuestConnectionForMode(data []byte, allowEmptyVNC bool) (core.GuestCredentials, *cage.GuestManifest, error) {
	lines := strings.SplitN(strings.TrimSpace(string(data)), "\n", 3)
	var credentials core.GuestCredentials
	if len(lines) != 3 || json.Unmarshal([]byte(lines[0]), &credentials) != nil || credentials.Token == "" || (!allowEmptyVNC && strings.TrimSpace(lines[1]) == "") {
		return credentials, nil, errors.New("浏览器控制服务尚未安装")
	}
	credentials.VNCPassword = strings.TrimSpace(lines[1])
	var manifest *cage.GuestManifest
	if json.Unmarshal([]byte(lines[2]), &manifest) != nil || manifest == nil || !manifest.Current() {
		return credentials, manifest, core.ErrGuestUpdateRequired
	}
	return credentials, manifest, nil
}

// ComponentVersions describes required vs currently installed guest components.
type ComponentVersions struct {
	Status         string              `json:"status"`
	UpdateRequired bool                `json:"update_required"`
	Required       cage.GuestManifest  `json:"required"`
	Current        *cage.GuestManifest `json:"current"`
}

// ToolVersion describes an installed vs required toolchain binary version.
type ToolVersion struct {
	Current  string `json:"current"`
	Required string `json:"required"`
}

// EnvironmentVersionsResponse represents GET /api/environment/versions.
type EnvironmentVersionsResponse struct {
	VMRunning          bool                    `json:"vm_running"`
	Busy               bool                    `json:"busy"`
	Components         ComponentVersions       `json:"components"`
	Controller         core.ControllerIdentity `json:"controller"`
	Tools              map[string]ToolVersion  `json:"tools"`
	ToolsUpdateAllowed bool                    `json:"tools_update_allowed"`
	ToolsUpdateReason  string                  `json:"tools_update_reason,omitempty"`
	Error              string                  `json:"error"`
}

const offlineToolsUpdateReason = "当前为离线或未配置托管代理模式，暂不支持在线更新工具；可直接使用内置工具，或先在「设置 → 网络与代理」中配置托管代理。"

func (s *Service) toolsUpdateEligibility(running, busy, open bool, componentStatus string) (bool, string) {
	if !open {
		return false, "工作台正在退出，请稍后重试工具更新。"
	}
	if !running || componentStatus == "stopped" {
		return false, "启动隔离环境后可检查并更新环境工具。"
	}
	if componentStatus == "update_required" {
		return false, "请先更新隔离环境组件，再更新环境工具。"
	}
	if componentStatus != "current" {
		return false, "环境版本暂时无法确认，请恢复连接后重试。"
	}
	if busy {
		return false, "当前有环境操作正在进行，请等待完成后更新工具。"
	}
	if cfg, err := core.LoadConfig(s.configPath); err != nil || cfg.RequireManagedProxy(s.profile) != nil {
		return false, offlineToolsUpdateReason
	}
	return true, ""
}

func (s *Service) registerVersionsRoutes(api *openapi.Group) {
	api.GET("/environment/versions", openapi.Operation{
		OperationID: "getEnvironmentVersions",
		Summary:     "Get installed and required component and tool versions",
		Tags:        []string{"environment"},
		Response:    EnvironmentVersionsResponse{},
	}, s.handleEnvironmentVersions)
	api.POST("/environment/update", openapi.Operation{
		OperationID: "updateEnvironment",
		Summary:     "Synchronize guest workbench components",
		Tags:        []string{"environment"},
		Response:    core.Job{},
	}, s.handleUpdateEnvironment)
	api.POST("/environment/tools", openapi.Operation{
		OperationID: "updateEnvironmentTools",
		Summary:     "Upgrade guest development tools and synchronize components",
		Tags:        []string{"environment"},
		Response:    core.Job{},
	}, s.handleUpdateEnvironmentTools)
}

// Version commands run only for this explicit request, never in status polling.
func (s *Service) handleEnvironmentVersions(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 25*time.Second)
	defer cancel()
	running := s.IsVMRunning()
	components := ComponentVersions{Status: "stopped", Required: cage.RequiredGuestManifest()}
	tools := map[string]ToolVersion{}
	for name, required := range cage.RequiredToolVersions() {
		tools[name] = ToolVersion{Required: required}
	}
	var detail string
	if running {
		var snapshot struct {
			Manifest *cage.GuestManifest `json:"manifest"`
			Tools    map[string]string   `json:"tools"`
		}
		rpcErr := s.CallGuestRPC(ctx, "env.versions", nil, &snapshot)
		var err error
		if rpcErr != nil {
			var data []byte
			data, err = s.Guest(ctx, `python3 - <<'CAGE_VERSIONS'
import json,subprocess,os
from pathlib import Path
p=Path('/etc/workbench/components.json')
try: manifest=json.loads(p.read_text())
except (OSError,ValueError): manifest=None
versions={}
env={**os.environ,'DISABLE_AUTOUPDATER':'1','PATH':str(Path.home()/'.local/bin')+':'+os.environ.get('PATH','')}
browser='/usr/local/lib/workbench-browser/chromium'
if not os.path.isfile(browser):
 browser='/usr/bin/google-chrome-stable' if os.path.isfile('/opt/google/chrome/google-chrome') else '/usr/bin/chromium'
for name,args in {'chromium':[browser,'--version'],'claude':['claude','--version'],'gh':['gh','--version'],'git':['git','--version'],'mise':[str(Path.home()/'.local/bin/mise'),'--version'],'code-server':['code-server','--version']}.items():
 try:
  result=subprocess.run(args,env=env,capture_output=True,text=True,timeout=4)
  versions[name]=result.stdout.strip().splitlines()[0][:200] if result.returncode==0 and result.stdout.strip() else ''
 except (OSError,subprocess.TimeoutExpired): versions[name]=''
try:
 exts=subprocess.run(['code-server','--list-extensions','--show-versions'],env=env,capture_output=True,text=True,timeout=4)
 ext_ver=''
 if exts.returncode==0:
  for line in exts.stdout.splitlines():
   if line.lower().startswith('anthropic.claude-code@'):
    ext_ver=line.split('@',1)[1].strip()[:200]
    break
 versions['claude-ext']=ext_ver
except (OSError,subprocess.TimeoutExpired): versions['claude-ext']=''
print(json.dumps({'manifest':manifest,'tools':versions}))
CAGE_VERSIONS`)
			if err == nil {
				err = json.Unmarshal(data, &snapshot)
			}
		}
		if err != nil {
			components.Status = "unknown"
			detail = "环境版本暂时无法读取，请恢复连接后重试。"
		} else {
			components.Current = snapshot.Manifest
			components.UpdateRequired = snapshot.Manifest == nil || !snapshot.Manifest.Current()
			components.Status = "current"
			if components.UpdateRequired {
				components.Status = "update_required"
			}
			for name, current := range snapshot.Tools {
				entry := tools[name]
				entry.Current = current
				tools[name] = entry
			}
		}
	}
	var proxy struct {
		Version string `json:"version"`
	}
	_ = managedproxy.API(ctx, s.profile, http.MethodGet, "/version", nil, &proxy)
	requiredProxy := ""
	if coreBin, err := managedproxy.CorePath(); err == nil {
		probeCtx, done := context.WithTimeout(ctx, 2*time.Second)
		cmd := exec.CommandContext(probeCtx, coreBin, "-v")
		b, e := cmd.Output()
		done()
		if e == nil {
			fields := strings.Fields(strings.SplitN(string(b), "\n", 2)[0])
			if len(fields) >= 3 && fields[0] == "Mihomo" {
				requiredProxy = fields[2]
			}
		}
	}
	tools["proxy"] = ToolVersion{Current: proxy.Version, Required: requiredProxy}
	s.mu.Lock()
	busy := s.jobs.snapshot().Running
	allowed := !s.closing
	identity := s.identity
	s.mu.Unlock()
	toolsUpdateAllowed, toolsUpdateReason := s.toolsUpdateEligibility(running, busy, allowed, components.Status)
	c.JSON(http.StatusOK, EnvironmentVersionsResponse{
		VMRunning:          running,
		Busy:               busy,
		Components:         components,
		Controller:         identity,
		Tools:              tools,
		ToolsUpdateAllowed: toolsUpdateAllowed,
		ToolsUpdateReason:  toolsUpdateReason,
		Error:              detail,
	})
}

func (s *Service) handleUpdateEnvironment(c *gin.Context) {
	s.Launch(c, "environment-update", s.synchronizeEnvironment)
}

func (s *Service) handleUpdateEnvironmentTools(c *gin.Context) {
	s.Launch(c, "environment-tools", s.upgradeEnvironmentTools)
}

func (s *Service) synchronizeEnvironment() error {
	if !s.IsVMRunning() {
		return errors.New("请先启动 LadyBox 环境。")
	}
	if err := s.closeProxyGate("正在更新环境组件，外网暂时关闭"); err != nil {
		return err
	}
	s.mu.Lock()
	s.ready = false
	s.guestUpdateRequired = true
	s.guestUpdateError = "环境组件更新尚未完成，请等待结果；失败时可以重试。"
	s.mu.Unlock()
	s.publishStatus()
	s.SetMessage("正在重启浏览器组件，工作台终端保持运行…")
	if err := s.runCage(nil, "up"); err != nil {
		return err
	}
	if err := s.Attach(); err != nil {
		return err
	}
	if cfg, err := core.LoadConfig(s.configPath); err != nil || cfg.RequireManagedProxy(s.profile) != nil {
		s.publishOfflineGate(offlineNoProxyReason)
		return nil //nolint:nilerr // Missing or unconfigured proxy keeps the environment in offline mode.
	}
	if s.deps.Safety == nil || s.deps.Safety.NetworkPaused() {
		return nil
	}
	return s.deps.Safety.RunSafetyCheck()
}

func (s *Service) upgradeEnvironmentTools() error {
	if !s.IsVMRunning() {
		return errors.New("请先启动 LadyBox 环境。")
	}
	s.mu.Lock()
	allowed := !s.closing
	manifest := s.guestManifest
	s.mu.Unlock()
	if !allowed {
		return errors.New("工作台正在退出，请稍后重试工具更新。")
	}
	if manifest == nil || !manifest.Current() {
		return core.ErrGuestUpdateRequired
	}
	if cfg, err := core.LoadConfig(s.configPath); err != nil || cfg.RequireManagedProxy(s.profile) != nil {
		return errors.New(offlineToolsUpdateReason)
	}
	monitorContext, stopMonitor := context.WithCancel(s.OperationContext())
	var monitorGroup errgroup.Group
	monitorGroup.Go(func() error {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-monitorContext.Done():
				return nil
			case <-ticker.C:
				if s.deps.Safety != nil {
					s.deps.Safety.MonitorSafety()
				}
			}
		}
	})
	finishMonitor := func() {
		stopMonitor()
		if s.deps.Safety != nil {
			s.deps.Safety.CancelMonitor()
		}
		_ = monitorGroup.Wait()
	}
	s.SetMessage("正在更新 Chromium 和开发工具，工作台终端与磁盘保持运行…")
	err := s.runCage(nil, "update-tools")
	finishMonitor()
	if err != nil {
		return err
	}
	return s.synchronizeEnvironment()
}
