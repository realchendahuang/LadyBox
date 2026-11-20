package claudedesktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

const claudeDesktopSnapshot = `python3 - <<'CAGE_DESKTOP_STATE'
import json, subprocess
from pathlib import Path
def run(*args):
    return subprocess.run(args, capture_output=True, text=True).stdout.strip()
package=run('dpkg-query','-W','-f=${Status}\n${Version}','claude-desktop').splitlines()
installed=bool(package and package[0]=='install ok installed')
state=run('systemctl','is-active','ws-claude-desktop.service')
result=run('systemctl','show','--property=Result','--value','ws-claude-desktop.service') if state=='failed' else ''
print(json.dumps({'installed':installed,'version':package[1] if installed else '', 'running':state=='active','failed':state=='failed','managed':Path('/run/ws-desktop/keyring-ready').exists(),'failure_reason':'oom-kill' if result=='oom-kill' else ''}))
CAGE_DESKTOP_STATE`

var versionTokenPattern = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+){1,4}$`)

func (s *Service) claudeDesktopStatus(c *gin.Context) {
	if s.remoteWindowsDesktopUnavailable(c) {
		return
	}
	if !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "请先启动 Cage 环境")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	b, err := s.statusCache.read(ctx, s.deps.Runtime.LifetimeContext(), func(probeCtx context.Context) ([]byte, error) {
		probeCtx, probeCancel := context.WithTimeout(probeCtx, 8*time.Second)
		defer probeCancel()
		var data []byte
		if s.deps.Runtime.WindowsProfile() != nil {
			var result core.DesktopStatusSummary
			if err := s.WindowsDesktopQuick(probeCtx, "status", nil, &result); err != nil {
				return nil, err
			}
			encoded, err := json.Marshal(result)
			if err != nil {
				return nil, err
			}
			data = encoded
		} else {
			out, err := s.deps.Guest.GuestQuick(probeCtx, claudeDesktopSnapshot)
			if err != nil {
				return nil, err
			}
			data = out
		}
		s.publishDesktopStatusBytes(data)
		return data, nil
	})
	var state core.DesktopStatusSummary
	if err != nil {
		s.logger.Warn("read claude desktop state failed", "error", err)
		core.AbortError(c, http.StatusBadGateway, usererror.Wrap("读取 Claude Desktop 状态", err, "请确认环境仍在运行；重新连接后再打开应用。持续失败时导出诊断包。").Error())
		return
	}
	if json.Unmarshal(b, &state) != nil {
		core.AbortError(c, http.StatusBadGateway, "读取 Claude Desktop 状态失败：环境返回的应用状态格式无效。请更新环境组件；仍失败时导出诊断包。")
		return
	}
	c.JSON(http.StatusOK, state)
}

func (s *Service) claudeDesktopAction(c *gin.Context) {
	action := c.Param("action")
	if action != "install" && action != "update" && action != "start" && action != "stop" {
		core.AbortError(c, http.StatusNotFound, "not found")
		return
	}
	var input struct{}
	if !core.ReadJSON(c, &input) {
		return
	}
	if s.remoteWindowsDesktopUnavailable(c) {
		return
	}
	if !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "请先启动 Cage 环境")
		return
	}
	s.deps.Jobs.Launch(c, "claude-desktop-"+action, func() error {
		s.InvalidateDesktopStatus()
		defer s.InvalidateDesktopStatus()
		if s.deps.Runtime.WindowsProfile() != nil {
			if action == "update" {
				return errors.New("请使用 Claude Desktop 应用内的更新入口")
			}
			if action == "install" {
				return errors.New("Windows 客机的自动安装尚未接通，请保留已有官方应用")
			}
			return s.WindowsDesktopRequest(s.deps.Jobs.OperationContext(), action, nil, nil)
		}
		switch action {
		case "install", "update":
			if !s.deps.Runtime.ToolsNetworkAllowed() {
				return errors.New("工作台正在退出，请稍后重试安装")
			}
			monitorContext, stopMonitor := context.WithCancel(s.deps.Jobs.OperationContext())
			var monitorGroup errgroup.Group
			monitorGroup.Go(func() error {
				ticker := time.NewTicker(10 * time.Second)
				defer ticker.Stop()
				for {
					select {
					case <-monitorContext.Done():
						return nil
					case <-ticker.C:
						s.deps.Safety.MonitorSafety()
					}
				}
			})
			defer func() {
				stopMonitor()
				s.deps.Safety.CancelMonitor()
				_ = monitorGroup.Wait()
			}()
			s.deps.Jobs.SetMessage("正在下载并安装 Claude Desktop，可在操作详情查看进度…")
			script := cage.ClaudeDesktopInstallScript()
			if action == "update" {
				script = "set -e\nsudo systemctl stop ws-claude-desktop.service\n" + script
			}
			return s.deps.Guest.RunMaintenanceScript(s.deps.Jobs.OperationContext(), script, s.deps.Jobs.ExecutionWriter(), s.deps.Jobs.ExecutionWriter())
		case "start":
			return s.StartClaudeDesktop()
		default:
			s.deps.Jobs.SetMessage("正在关闭 Claude Desktop…")
			return s.runDesktopScript("sudo systemctl stop ws-claude-desktop.service", 30*time.Second)
		}
	})
}

// StartClaudeDesktop reprovisions keyring prerequisites and launches Claude Desktop inside the guest.
func (s *Service) StartClaudeDesktop() error {
	defer func() {
		s.deps.DisplayViews.ResetDesktopViews()
		s.deps.DisplayViews.BackgroundDesktopViews()
	}()
	s.InvalidateDesktopStatus()
	defer s.InvalidateDesktopStatus()
	s.deps.Jobs.SetMessage("正在打开 Claude Desktop…")
	key, err := s.deps.Runtime.DesktopKey()
	if err != nil {
		return err
	}
	defer clear(key)
	script := `test "$(dpkg-query -W -f='${Status}' claude-desktop 2>/dev/null)" = 'install ok installed' || { echo '请先安装 Claude Desktop。'; exit 1; }
` + cage.ClaudeDesktopProvisionScript()
	if err = s.runDesktopScript(script, 20*time.Second); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(s.deps.Jobs.OperationContext(), 55*time.Second)
	defer cancel()
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", "/usr/local/bin/ws-claude-start")
	cmd.Stdin = bytes.NewReader(key)
	cmd.Stdout, cmd.Stderr = s.deps.Jobs.ExecutionWriter(), s.deps.Jobs.ExecutionWriter()
	if err = cmd.Run(); err != nil {
		return core.ExecutionFailure("打开 Claude Desktop", errors.Join(ctx.Err(), err), s.deps.Jobs.Snapshot().Log)
	}
	return nil
}

func (s *Service) runDesktopScript(script string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(s.deps.Jobs.OperationContext(), timeout)
	defer cancel()
	// A guest cgroup owns apt and all descendants, including across SSH loss.
	// The application's persistent service is separate from this operation.
	command := fmt.Sprintf("sudo systemd-run --quiet --pipe --wait --collect --unit=ws-desktop-op --property=User=devuser --property=RuntimeMaxSec=%d --property=KillMode=control-group --setenv=HOME=/home/devuser --working-directory=/home/devuser /bin/bash -se", int(timeout.Seconds()))
	var renderErr error
	command, renderErr = s.deps.Guest.LinuxTemplate(command)
	if renderErr != nil {
		return renderErr
	}
	script, renderErr = s.deps.Guest.LinuxTemplate(script)
	if renderErr != nil {
		return renderErr
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(script)
	cmd.Stdout, cmd.Stderr = s.deps.Jobs.ExecutionWriter(), s.deps.Jobs.ExecutionWriter()
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			cleanup, finish := context.WithTimeout(context.Background(), 5*time.Second)
			defer finish()
			_, _ = s.deps.Guest.Guest(cleanup, "sudo systemctl stop ws-desktop-op.service")
			return ctx.Err()
		}
		return core.ExecutionFailure("准备或关闭 Claude Desktop", err, s.deps.Jobs.Snapshot().Log)
	}
	return nil
}

func (s *Service) claudeDesktopCredentials(c *gin.Context) {
	if s.deps.Runtime.WindowsProfile() != nil {
		s.windowsDesktopCredentials(c)
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	b, err := s.deps.Guest.GuestQuick(ctx, `set -eu
systemctl is-active --quiet ws-claude-desktop.service
password=$(cat "$HOME/.config/workbench/desktop-password")
printf '%s\n' "$password"
if test -f /run/ws-desktop/base-display-scale; then cat /run/ws-desktop/base-display-scale
elif test -f /run/ws-desktop/display-scale; then cat /run/ws-desktop/display-scale
else echo; fi
if test -f /run/ws-desktop/xsettings.pid; then echo dynamic; fi`)
	password, scale, _ := strings.Cut(strings.TrimSpace(string(b)), "\n")
	if err != nil || len(password) != 8 {
		core.AbortError(c, http.StatusConflict, "Claude Desktop 尚未启动")
		return
	}
	// With a settings manager the viewer chooses the density of its own screen.
	scale, dynamic, _ := strings.Cut(scale, "\n")
	density := 2.0
	if scale == "1.5" {
		density = 1.5
	}
	isDynamic := dynamic == "dynamic"
	c.JSON(http.StatusOK, vncCredentialsResponse{
		Password:     password,
		DisplayScale: density,
		DynamicScale: &isDynamic,
	})
}

func (s *Service) claudeDesktopResize(c *gin.Context) {
	if s.remoteWindowsDesktopUnavailable(c) {
		return
	}
	var input desktopResizeRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if input.Width < 320 || input.Height < 240 || input.Width > 8192 || input.Height > 8192 || !core.ValidDisplayDensity(input.Scale) {
		core.AbortError(c, http.StatusBadRequest, "画面尺寸无效")
		return
	}
	if s.deps.Runtime.WindowsProfile() != nil {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
		defer cancel()
		if err := s.WindowsDesktopRequest(ctx, "resize", map[string]any{"width": input.Width, "height": input.Height}, nil); err != nil {
			core.AbortError(c, http.StatusBadGateway, err.Error())
			return
		}
		c.JSON(http.StatusOK, desktopResizeResponse{OK: true})
		return
	}
	scale := ""
	if input.Scale != 0 {
		scale = strconv.FormatFloat(input.Scale, 'f', -1, 64)
	}
	script := desktopResizeScript(input.Width, input.Height, scale)
	ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
	defer cancel()
	output, err := s.deps.Guest.GuestQuick(ctx, script)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "Claude Desktop 画面尺寸未能调整")
		return
	}
	resp := desktopResizeResponse{OK: true}
	if applied, _, _ := strings.Cut(string(output), "\n"); scale != "" && strings.TrimSpace(applied) == "scale "+scale {
		appliedScale := input.Scale
		resp.Scale = &appliedScale
	}
	c.JSON(http.StatusOK, resp)
}

// Fixed commands and validated numbers only; no host shell executes input.
// scale is empty for a viewer that leaves the display's density alone.
func desktopResizeScript(wid, hei int, scale string) string {
	return fmt.Sprintf(`set -eu
export DISPLAY=:78 XAUTHORITY=/run/ws-desktop/Xauthority
exec 9>/run/ws-desktop/resize.lock
flock 9
requested=%s
manager=
if test -r /run/ws-desktop/xsettings.pid; then
  manager=$(cat /run/ws-desktop/xsettings.pid)
  if test "$(cat "/proc/$manager/comm" 2>/dev/null)" != xsettingsd; then manager=; fi
fi
# A fixed-density session ignores the request, and its viewer sizes for that
# density. A viewer that names none sized its display for the configured one.
scale=
if test -n "$manager"; then
  scale=${requested:-$(cat /run/ws-desktop/base-display-scale 2>/dev/null || echo 2)}
  if test -n "$requested"; then echo "scale $scale"; fi
fi
printf '%%s %%s %%s\n' %d %d "$scale" > /run/ws-desktop/desktop-size
# A phone holds the display. Its release applies this size and density.
if test -f /run/ws-phone-desktop/layout.json; then exit 0; fi
if test -n "$manager" && test "$(cat /run/ws-desktop/display-scale 2>/dev/null)" != "$scale"; then
  dpi=$(awk -v scale="$scale" 'BEGIN {printf "%%.0f", scale * 96 * 1024}')
  # A session started by an earlier version has no list of its other settings.
  { printf 'Xft/DPI %%s\nGdk/WindowScalingFactor 1\nGdk/UnscaledDPI %%s\n' "$dpi" "$dpi"
    cat /run/ws-desktop/xsettings.fixed 2>/dev/null || printf 'Gtk/DecorationLayout ":"\n'; } > /run/ws-desktop/xsettings.conf.new
  mv /run/ws-desktop/xsettings.conf.new /run/ws-desktop/xsettings.conf
  kill -HUP "$manager"
  printf '%%s\n' "$scale" > /run/ws-desktop/display-scale
fi
name=ws-%dx%d
if ! xrandr --query | grep -q " $name "; then
  xrandr --newmode "$name" %.3f %d %d %d %d %d %d %d %d +HSync -VSync
  xrandr --addmode VNC-0 "$name"
fi
xrandr --output VNC-0 --mode "$name"
for old in $(xrandr --query | awk '/^ +ws-/ {print $1}'); do
  if [ "$old" != "$name" ]; then xrandr --delmode VNC-0 "$old"; xrandr --rmmode "$old"; fi
done`, scale, wid, hei, wid, hei, float64((wid+32)*(hei+8)*60)/1000000, wid, wid+8, wid+16, wid+32, hei, hei+1, hei+2, hei+8)
}

func (s *Service) claudeDesktopVNC(c *gin.Context) {
	if s.deps.Runtime.WindowsProfile() != nil {
		s.windowsDesktopVNC(c)
		return
	}
	if !s.deps.Runtime.IsVMRunning() {
		core.AbortError(c, http.StatusConflict, "环境尚未启动")
		return
	}
	release, err := s.deps.DisplayViews.AcquireDesktopView()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "无法恢复 Claude Desktop 画面，请重新连接")
		return
	}
	defer release()
	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()
	// No extra localhost port or public VNC listener on the host. SSH is bound
	// to this profile's single guest and carries the authenticated RFB session.
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", "exec socat STDIO UNIX-CONNECT:/run/ws-desktop/vnc.sock")
	reader, err := cmd.StdoutPipe()
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, "无法连接应用画面")
		return
	}
	writer, err := cmd.StdinPipe()
	if err != nil {
		_ = reader.Close()
		core.AbortError(c, http.StatusBadGateway, "无法连接应用画面")
		return
	}
	if err = cmd.Start(); err != nil {
		_ = reader.Close()
		_ = writer.Close()
		core.AbortError(c, http.StatusBadGateway, "无法连接应用画面")
		return
	}
	defer func() { cancel(); _ = writer.Close(); _ = reader.Close(); _ = cmd.Wait() }()
	s.deps.DisplayViews.StreamVNC(c, reader, writer, func() { cancel(); _ = writer.Close(); _ = reader.Close() })
}

// DeviceDesktopState probes live Claude Desktop state inside Linux, macOS, or Windows guests.
func (s *Service) DeviceDesktopState(ctx context.Context) (*core.DesktopStatusSummary, error) {
	var state core.DesktopStatusSummary
	if s.deps.Runtime.WindowsProfile() != nil {
		err := s.WindowsDesktopRequest(ctx, "status", nil, &state)
		return &state, err
	}
	if s.deps.Runtime.MacOSProfile() != nil {
		data, err := s.deps.Guest.Guest(ctx, `app=/Applications/Claude.app; test -d /Applications/Claude/Claude.app && app=/Applications/Claude/Claude.app; test -d "$app" && printf 'installed\n'; /usr/bin/pgrep -x Claude >/dev/null && printf 'running\n'; /usr/bin/defaults read "$app/Contents/Info" CFBundleShortVersionString 2>/dev/null || true`)
		if err != nil {
			return nil, err
		}
		for _, line := range strings.Fields(string(data)) {
			if line == "installed" {
				state.Installed = true
			} else if line == "running" {
				state.Running = true
			} else if versionTokenPattern.MatchString(line) {
				state.Version = line
			}
		}
		return &state, nil
	}
	data, err := s.deps.Guest.GuestQuick(ctx, claudeDesktopSnapshot)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(data, &state) != nil {
		return nil, errors.New("应用状态无效")
	}
	return &state, nil
}
