package remote

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// DesktopOptions controls how Desktop and DesktopEntry attach to or replace an existing controller.
type DesktopOptions struct {
	CompleteUpdate bool
	UseExisting    bool
}

// DesktopResult describes the resolved workbench endpoint and update state returned to desktop launchers.
type DesktopResult struct {
	Status     string                  `json:"status"`
	URL        string                  `json:"url,omitempty"`
	Message    string                  `json:"message,omitempty"`
	Legacy     bool                    `json:"legacy,omitempty"`
	Controller core.ControllerIdentity `json:"controller"`
}

const (
	// Connecting may start a controller and then wait for its first status.
	localBootstrapTimeout = core.WindowsVMProbeTimeout + 17*time.Second
)

func pendingUpdate(c *core.ControllerClient) DesktopResult {
	return DesktopResult{
		Status:     "upgrade_pending",
		Legacy:     c.Launch.Controller.Protocol == 0,
		Controller: c.Launch.Controller,
		Message:    "新版已准备好，当前后台仍在运行。请先打开现有环境保存文件，再选择“保存后停止环境并完成更新”。终端任务会结束，项目和登录状态会保留。",
	}
}

// Desktop attaches to a matching local controller or launches one after releasing compatible idle instances.
// Completing an update is an explicit user action because it stops the existing environment's work.
func Desktop(configPath string, options DesktopOptions) (DesktopResult, error) {
	return desktopLaunch(filepath.Dir(configPath), false, options, func() error {
		return core.StartController(configPath)
	})
}

// DesktopLaunch starts or attaches to a desktop or controller gateway service.
func DesktopLaunch(profile string, gateway bool, options DesktopOptions, start func() error) (DesktopResult, error) {
	return desktopLaunch(profile, gateway, options, start)
}

func desktopLaunch(profile string, gateway bool, options DesktopOptions, start func() error) (DesktopResult, error) {
	want, err := core.CurrentController()
	if err != nil {
		return DesktopResult{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	current, err := core.WaitControllerReady(ctx, profile)
	if err == nil {
		defer current.Close()
		if current.Launch.DesktopGateway != gateway {
			return DesktopResult{}, errors.New("此目录已被另一种 Cage 服务使用，请核对配置路径")
		}
		if options.CompleteUpdate {
			if current.Launch.DesktopGateway {
				err = releaseDesktopEntry(current)
			} else {
				err = stopAndHandoff(current)
			}
			if err != nil {
				return DesktopResult{}, err
			}
		} else if want.Matches(current.Launch.Controller) || options.UseExisting {
			status := "ready"
			if !want.Matches(current.Launch.Controller) {
				status = "existing"
			}
			return DesktopResult{
				Status:     status,
				URL:        current.Launch.URL,
				Controller: current.Launch.Controller,
				Legacy:     current.Launch.Controller.Protocol == 0,
			}, nil
		} else {
			if current.Launch.Controller.Protocol != core.ControlProtocol {
				return pendingUpdate(current), nil
			}
			status, handoffErr := current.Call("POST", "/api/handoff", map[string]string{"token": current.Record.Token}, nil)
			if handoffErr != nil {
				return DesktopResult{}, handoffErr
			}
			if status != http.StatusOK {
				return pendingUpdate(current), nil
			}
			if err = current.WaitForExit(); err != nil {
				return DesktopResult{}, err
			}
		}
	} else if !errors.Is(err, core.ErrControllerUnavailable) {
		return DesktopResult{}, err
	}
	if err = start(); err != nil {
		return DesktopResult{}, err
	}
	for i := 0; i < 60; i++ {
		c, readErr := core.ConnectController(profile)
		if readErr == nil {
			c.Close()
			if c.Launch.DesktopGateway != gateway {
				return DesktopResult{}, errors.New("打开期间控制服务身份发生变化，请重新选择")
			}
			if want.Matches(c.Launch.Controller) {
				return DesktopResult{Status: "ready", URL: c.Launch.URL, Controller: c.Launch.Controller}, nil
			}
			return pendingUpdate(c), nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return DesktopResult{}, errors.New("工作台未能启动，请查看私有配置中的 control.log 后重试。")
}

// PrepareUpdate prepares an existing controller profile for binary replacement, optionally stopping active work.
// It returns only after the old service has released its profile lock.
func PrepareUpdate(configPath string, stop bool) (DesktopResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	c, err := core.WaitControllerReady(ctx, filepath.Dir(configPath))
	if errors.Is(err, core.ErrControllerUnavailable) {
		lock, lockErr := core.OpenControllerLock(filepath.Dir(configPath), os.O_RDWR)
		if lockErr == nil {
			defer lock.Close()
			if core.LockController(lock) != nil {
				return DesktopResult{}, errors.New("后台暂时无法连接且尚未退出，请恢复连接后重试更新。")
			}
			defer func() { _ = core.UnlockController(lock) }()
		} else if !os.IsNotExist(lockErr) {
			return DesktopResult{}, lockErr
		}
		if hasVM, _ := core.ControllerHasVM(filepath.Dir(configPath)); hasVM {
			return DesktopResult{}, errors.New("后台无法连接，但仍有环境进程。请恢复工作台连接并保存停止后再更新。")
		}
		return DesktopResult{Status: "prepared"}, nil
	}
	if err != nil {
		return DesktopResult{}, err
	}
	defer c.Close()
	if stop {
		if err = stopAndHandoff(c); err != nil {
			return DesktopResult{}, err
		}
		return DesktopResult{Status: "prepared"}, nil
	}
	if c.Launch.Controller.Protocol == core.ControlProtocol {
		retryUntil := time.Now().Add(3 * time.Second)
		for {
			status, err := c.Call("POST", "/api/handoff", map[string]string{"token": c.Record.Token}, nil)
			if err != nil {
				return DesktopResult{}, err
			}
			if status == http.StatusOK {
				if err = c.WaitForExit(); err != nil {
					return DesktopResult{}, err
				}
				return DesktopResult{Status: "prepared"}, nil
			}
			if status != http.StatusConflict || time.Now().After(retryUntil) {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	return DesktopResult{Status: "stop_required", Message: "请保存文件后确认停止环境并安装更新。终端任务会结束，项目和登录状态会保留。"}, nil
}

func stopAndHandoff(c *core.ControllerClient) error {
	legacy := c.Launch.Controller.Protocol == 0
	var owner core.LegacyProcessIdentity
	var err error
	if legacy {
		owner, err = core.IdentifyLegacyController(c.Profile, c.Record)
		if err != nil {
			return err
		}
	} else if c.Launch.Controller.Protocol != core.ControlProtocol {
		return errors.New("当前后台协议不受此版本支持，已保留运行环境。请使用匹配的 Cage 版本停止环境。")
	}
	u, _ := url.Parse(c.Launch.URL)
	status, err := c.Call("POST", "/api/session", map[string]string{"token": u.Fragment}, nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return errors.New("无法建立停止会话，请重试。")
	}
	var clientContext core.ClientContext
	contextStatus, contextErr := c.Call("GET", "/api/client/context", nil, &clientContext)
	if contextErr == nil && contextStatus == http.StatusOK && (clientContext.Mode == "remote" || clientContext.ClientOnly) {
		path := "/api/client/local"
		if clientContext.ClientOnly {
			path = "/api/client/disconnect"
		}
		status, err = c.Call("POST", path, map[string]string{"connection_id": clientContext.ConnectionID}, nil)
		if err != nil || status != http.StatusOK {
			return errors.New("无法断开本地远程连接，未继续更新")
		}
		if clientContext.ClientOnly {
			status, err = c.Call("POST", "/api/handoff", map[string]string{"token": c.Record.Token}, nil)
			if err != nil || status != http.StatusOK {
				return errors.New("本地连接服务尚未退出，请稍后重试")
			}
			return c.WaitForExit()
		}
	} else if !legacy && !c.Launch.DesktopGateway && !c.Launch.ClientOnly &&
		c.Launch.ConfigPath != "" && filepath.Dir(c.Launch.ConfigPath) == filepath.Clean(c.Profile) &&
		contextErr == nil && contextStatus == http.StatusOK && !clientContext.DesktopGateway &&
		clientContext.Mode == "local" && clientContext.ConnectionID == "local" {
		// A selection change after the context request must not send the
		// stop request to a remote workload.
		c.ConnectionID = clientContext.ConnectionID
		c.SetTrustedViewCookie(u)
	}
	var requested core.Job
	status, err = c.Call("POST", "/api/stop", map[string]any{}, &requested)
	if err != nil {
		return err
	}
	if status != http.StatusOK || requested.ID == "" {
		return errors.New("后台未接受停止请求，已取消本次更新。")
	}
	deadline := time.Now().Add(2 * time.Minute)
	for {
		var state struct {
			VMRunning *bool    `json:"vm_running"`
			Job       core.Job `json:"job"`
		}
		status, err = c.Call("GET", "/api/status", nil, &state)
		if err != nil {
			return err
		}
		if status != http.StatusOK || state.VMRunning == nil || state.Job.ID != requested.ID {
			return errors.New("停止状态发生变化，未终止后台；请确认现有任务后重试。")
		}
		if !state.Job.Running {
			if state.Job.Error != "" || *state.VMRunning {
				return errors.New("环境未能安全停止，未继续更新。请在原工作台查看停止结果。")
			}
			break
		}
		if time.Now().After(deadline) {
			return errors.New("停止环境超时，后台保持运行，请稍后重试更新。")
		}
		time.Sleep(200 * time.Millisecond)
	}
	var terminals []struct {
		Closed bool `json:"closed"`
	}
	status, err = c.Call("GET", "/api/terminals", nil, &terminals)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return errors.New("无法确认终端已停止，未继续更新。")
	}
	for _, terminal := range terminals {
		if !terminal.Closed {
			return errors.New("仍有终端运行，未继续更新。")
		}
	}
	if legacy {
		verified, err := core.IdentifyLegacyController(c.Profile, c.Record)
		if err != nil || verified != owner {
			return errors.New("旧后台进程身份已变化，未发送退出信号；请重试更新。")
		}
		var final struct {
			VMRunning *bool    `json:"vm_running"`
			Job       core.Job `json:"job"`
		}
		status, err = c.Call("GET", "/api/status", nil, &final)
		hasVM, _ := core.ControllerHasVM(c.Profile)
		if err != nil || status != http.StatusOK || final.VMRunning == nil || *final.VMRunning || final.Job.ID != requested.ID || final.Job.Running || final.Job.Error != "" || hasVM {
			return errors.New("停止后又有环境工作，未终止旧后台；请保存停止后重试。")
		}
		if err = core.TerminateLegacy(owner.PID); err != nil {
			return errors.New("旧后台未能退出，未替换应用。")
		}
	} else {
		status, err = c.Call("POST", "/api/handoff", map[string]string{"token": c.Record.Token}, nil)
		if err != nil {
			return err
		}
		if status != http.StatusOK {
			return errors.New("后台仍在执行工作，未继续更新。请保存并停止后重试。")
		}
	}
	return c.WaitForExit()
}
