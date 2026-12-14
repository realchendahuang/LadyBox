package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/appupdate"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/cli"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/hostproxy"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const help = `LadyBox — 本地隔离的 Claude 开发环境

用法: cage <command> [args...]   （下文统一写作 "ladybox"）

ladybox desktop       打开统一的 LadyBox 工作台（桌面启动入口）
ladybox serve         运行私有本机（localhost）控制服务
ladybox init          创建私有配置文件（服务商或代理节点请在 LadyBox 设置中配置）
ladybox check         检查代理通道是否可用（无需启动虚拟机）
ladybox proxy-start   使用已应用节点启动 LadyBox 内置代理核心
ladybox proxy-stop    停止 LadyBox 代理核心并关闭外部联网
ladybox setup         构建或重建隔离的 Debian 13 基础虚拟机镜像
ladybox up            启动共享 LadyBox 环境、编辑器与隔离浏览器
ladybox login         启动环境服务，并在虚拟机内进入 Claude 登录流程
ladybox update-tools  更新共享环境内的开发工具
ladybox access        查看旧版画面访问凭据（仅用于诊断）
ladybox shell         在共享环境内打开交互式 Shell
ladybox run COMMAND   在共享环境内执行指定命令
ladybox claude        在共享环境内运行 Claude Code
ladybox stop          停止共享 LadyBox 环境及其代理核心
                      --keep-proxy 保留代理核心继续运行，便于重启环境
ladybox list | status 列出当前配置目录下的虚拟机及其运行状态
ladybox name          输出当前配置目录对应的托管虚拟机名称
ladybox info          输出机器可读的环境元数据与虚拟机状态
ladybox doctor        诊断宿主机前置条件、基础模板与托管虚拟机状态
ladybox diagnostics --json PATH.zip   导出自动脱敏的诊断包
ladybox version       输出当前构建版本号；配合 --min VERSION 可校验最低版本
ladybox licenses      输出第三方开源许可声明

命令行二进制位置（Apple Silicon macOS）：
  /Applications/LadyBox.app/Contents/Resources/cage

配置文件：~/.ladybox/config.json（可通过 LADYBOX_CONFIG 环境变量覆盖）。
每个配置目录对应一份相互独立的 LadyBox 环境配置。
仅共享显式打开的项目目录，不会导入宿主机的 Claude 登录凭据。
`

func main() {
	defer func() {
		if failure := recover(); failure != nil {
			diagnostics.Log("error", "command", fmt.Sprintf("panic: %v\n%s", failure, debug.Stack()))
			panic(failure)
		}
	}()
	code := run()
	if code != 0 {
		diagnostics.Log("error", "command", "operation exited unsuccessfully")
	}
	os.Exit(code)
}

var scrubbedHostEnvVars = []string{
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "all_proxy", "ftp_proxy", "no_proxy",
	"ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
}

func scrubHostProxyAndCredentialEnv() {
	for _, name := range scrubbedHostEnvVars {
		os.Unsetenv(name)
	}
}

func invokedCLIName() string {
	if len(os.Args) > 0 {
		base := strings.TrimSpace(filepath.Base(os.Args[0]))
		if base == "cage" || base == "ladybox" {
			return base
		}
	}
	return "cage"
}

func run() int {
	hostproxy.CaptureEnvironment()
	// Apply this before desktop/serve dispatch: the control service and every
	// child process must keep Cage's isolation even when launched from a shell
	// configured to relax agent-vm's protections.
	for _, name := range []string{
		"AGENT_VM_UNSAFE_OPEN_NETWORK",
		"AGENT_VM_UNSAFE_WRITABLE_GIT",
		"AGENT_VM_UNSAFE_DISABLE_SECURITY_PROMPTS",
	} {
		os.Unsetenv(name)
	}
	// The shared commands otherwise name agent-vm and suggest its installer.
	cli.Command = "ladybox"
	cli.UpdateHint = "请在 LadyBox 应用内检查更新，或使用原始安装器 / 安装包升级 LadyBox"
	args := os.Args[1:]
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Print(help)
		return 0
	}
	// These read only this build's own metadata. Answering them before the
	// profile is opened keeps `cage version --min` usable on a fresh install.
	if args[0] == "version" || args[0] == "--version" || args[0] == "-V" || args[0] == "licenses" {
		return cli.Main(args, cli.Stdio())
	}
	if args[0] == "verify-web-assets" {
		if len(args) != 1 {
			return 2
		}
		if err := workbench.VerifyWebAssets(); err != nil {
			return fail(err)
		}
		return 0
	}
	if args[0] == "verify-vm-assets" {
		if len(args) != 1 {
			return 2
		}
		guestdBin, err := guestd.Binary("arm64")
		if err != nil {
			return fail(err)
		}
		if !bytes.HasPrefix(guestdBin, []byte("\x7fELF")) {
			return fail(errors.New("embedded ws-sessiond asset is not a Linux ELF binary"))
		}
		return 0
	}
	path := os.Getenv(cage.ConfigEnv)
	if path == "" {
		home, _ := os.UserHomeDir()
		path = filepath.Join(home, ".ladybox", "config.json")
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return fail(err)
	}
	store := diagnostics.New(filepath.Dir(path))
	diagnostics.SetDefault(store)
	if args[0] == "diagnostic-event" {
		var event struct {
			Source  string `json:"source"`
			Message string `json:"message"`
		}
		if json.NewDecoder(io.LimitReader(os.Stdin, 32<<10)).Decode(&event) != nil {
			return 2
		}
		if event.Source != "native" {
			return 2
		}
		if err := store.Record("error", event.Source, event.Message); err != nil {
			return 1
		}
		return 0
	}
	if args[0] == "diagnostics" {
		rest, connection, err := extractConnectionFlag(args)
		if err != nil {
			return failUsage(err)
		}
		if len(rest) != 3 || rest[1] != "--json" {
			return failUsage(fmt.Errorf("用法: %s diagnostics --json [--connection ID] /absolute/path.zip", invokedCLIName()))
		}
		if err := workbench.ExportDiagnosticsForConnection(workbench.DesktopHelperConfig(path, connection), connection, rest[2]); err != nil {
			diagnostics.Log("error", "command", err.Error())
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
			return 1
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "ok"})
		return 0
	}
	if args[0] == "log-relay" {
		if len(args) != 2 {
			return 2
		}
		return relay(path, args[1])
	}
	if args[0] == "cleanup-launch-file" {
		if len(args) != 2 {
			return 2
		}
		return cleanupLaunchFileCommand(filepath.Dir(path), args[1])
	}
	if args[0] == "app-update" {
		return appupdate.Run(path, args[1:], os.Stdout)
	}
	connectionID := ""
	if args[0] == "clipboard-files" || args[0] == "upload-files" || args[0] == "browser-file" || args[0] == "desktop-file" {
		var flagErr error
		args, connectionID, flagErr = extractConnectionFlag(args)
		if flagErr != nil {
			return failUsage(flagErr)
		}
	}
	if args[0] == "clipboard-files" {
		if len(args) < 4 || args[1] != "--json" {
			return failUsage(fmt.Errorf("用法: %s clipboard-files --json [--connection ID] send|receive|cache|release PATH...", invokedCLIName()))
		}
		result, err := workbench.ClipboardFilesForConnection(workbench.DesktopHelperConfig(path, connectionID), connectionID, args[2], args[3:])
		if err != nil {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"message": err.Error()})
			return 1
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
		return 0
	}
	if args[0] == "desktop-file" {
		if len(args) != 3 || args[1] != "--json" {
			return failUsage(fmt.Errorf("用法: %s desktop-file --json [--connection ID] REQUEST", invokedCLIName()))
		}
		result, err := workbench.DesktopFileForConnection(workbench.DesktopHelperConfig(path, connectionID), connectionID, args[2])
		if err != nil {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
			return 1
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
		return 0
	}
	if args[0] == "upload-files" {
		if len(args) < 5 || args[1] != "--json" {
			return failUsage(fmt.Errorf("用法: %s upload-files --json [--connection ID] browser|desktop|terminal ID PATH...", invokedCLIName()))
		}
		result, err := workbench.UploadHostFilesForConnection(workbench.DesktopHelperConfig(path, connectionID), connectionID, args[2], args[3], args[4:])
		if err != nil {
			diagnostics.Log("error", "command", err.Error())
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
			return 1
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
		return 0
	}
	if args[0] == "browser-file" {
		if len(args) < 4 || len(args) > 5 || args[1] != "--json" {
			return failUsage(fmt.Errorf("用法: %s browser-file --json [--connection ID] save|open|reveal ID [destination]", invokedCLIName()))
		}
		destination := ""
		if len(args) == 5 {
			destination = args[4]
		}
		result, err := workbench.BrowserFileForConnection(workbench.DesktopHelperConfig(path, connectionID), connectionID, args[2], args[3], destination)
		if err != nil {
			diagnostics.Log("error", "command", err.Error())
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
			return 1
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
		return 0
	}
	if args[0] == "serve-desktop" {
		scrubHostProxyAndCredentialEnv()
		if err := serveDesktopWorkbenchFn(path); err != nil {
			return fail(err)
		}
		return 0
	}
	if args[0] == "serve" {
		scrubHostProxyAndCredentialEnv()
		if err := serveWorkbenchFn(path); err != nil {
			return fail(err)
		}
		return 0
	}
	if args[0] == "desktop" {
		options := workbench.DesktopOptions{}
		returnJSON := false
		for _, argument := range args[1:] {
			switch argument {
			case "--json":
				returnJSON = true
			case "--complete-update":
				options.CompleteUpdate = true
			case "--existing":
				options.UseExisting = true
			default:
				return failUsage(fmt.Errorf("未知的 desktop 参数：%s", argument))
			}
		}
		entry, err := workbench.DesktopEntry(path, options)
		if err != nil {
			if returnJSON {
				diagnostics.Log("error", "command", err.Error())
				_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
				return 1
			}
			return fail(err)
		}
		// Native launchers consume this on a pipe, never in a shared log.
		if returnJSON {
			_ = json.NewEncoder(os.Stdout).Encode(entry)
		} else {
			if entry.URL == "" {
				return fail(fmt.Errorf("%s", entry.Message))
			}
			if err := openWorkbenchInDir(filepath.Dir(path), entry.URL); err != nil {
				return fail(err)
			}
			fmt.Println("已打开 LadyBox 工作台。")
		}
		return 0
	}
	if args[0] == "prepare-update" {
		stop, returnJSON := false, false
		for _, argument := range args[1:] {
			switch argument {
			case "--stop":
				stop = true
			case "--json":
				returnJSON = true
			default:
				return failUsage(fmt.Errorf("未知的 prepare-update 参数：%s", argument))
			}
		}
		result, err := workbench.PrepareDesktopUpdate(path, stop)
		if err != nil {
			if returnJSON {
				diagnostics.Log("error", "command", err.Error())
				_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "error", "message": err.Error()})
				return 1
			}
			return fail(err)
		}
		if returnJSON {
			_ = json.NewEncoder(os.Stdout).Encode(result)
		} else if result.Status != "prepared" {
			return fail(fmt.Errorf("%s", result.Message))
		}
		return 0
	}
	if args[0] == "init" {
		if len(args) != 1 {
			return failUsage(fmt.Errorf("用法: %s init", invokedCLIName()))
		}
		if err := initConfigFile(path); err != nil {
			return fail(err)
		}
		fmt.Println("已创建配置文件：", path)
		return 0
	}
	// The workbench owns the proxy lifetime during internal environment
	// restarts. A normal CLI stop still shuts down both the guest and core.
	keepProxy := false
	if args[0] == "stop" {
		var stopErr error
		args, keepProxy, stopErr = parseStopArgs(args)
		if stopErr != nil {
			return failUsage(stopErr)
		}
	}
	switch args[0] {
	case "proxy-start", "proxy-stop", "check", "up", "login", "update-tools", "access":
		if len(args) != 1 {
			return failUsage(fmt.Errorf("用法: %s %s", invokedCLIName(), args[0]))
		}
	}
	cfg, err := cage.Load(path)
	management := args[0] == "stop" || args[0] == "proxy-stop" || args[0] == "list" || args[0] == "status" || args[0] == "info"
	if err != nil && !management {
		return fail(err)
	}

	os.Setenv(cage.ConfigEnv, path)
	profile := filepath.Dir(path)
	state := filepath.Join(profile, "state")
	os.Unsetenv("LADYBOX_IMAGE_CACHE_DIR")
	os.Unsetenv("CAGE_LIMA_CACHE_DIR")
	os.Unsetenv("CAGE_LOGICAL_LIMA_HOME")
	lease, location, err := cage.AcquireStorageUse(profile)
	if err != nil {
		return fail(err)
	}
	defer lease.Close()
	// Keep image caches on the same volume the initialization page shows,
	// including the default location. The saved path survives app updates.
	os.Setenv("LADYBOX_IMAGE_CACHE_DIR", filepath.Join(location.Directory, "cache", "lima"))
	if location.Custom {
		// Resolve the profile prefix once, as Lima did before migration.
		// Keep state itself logical so its original disk and socket paths survive.
		realProfile, err := filepath.EvalSymlinks(profile)
		if err != nil {
			return fail(err)
		}
		state = filepath.Join(realProfile, "state")
		os.Setenv("CAGE_LOGICAL_LIMA_HOME", filepath.Join(state, "lima"))
	}
	os.Setenv("AGENT_VM_STATE_DIR", state)
	os.Setenv("AGENT_VM_LIMA_HOME", filepath.Join(state, "lima"))
	// Do not inherit host proxy settings or credentials into VM operations.
	scrubHostProxyAndCredentialEnv()
	// Host-side image downloader follows system proxy settings/TUN.
	// Guest traffic keeps the isolated vz-hostagent hooks in vzengine.RunDaemon.
	http.DefaultTransport = hostproxy.NewTransport()
	if vzengine.RunDaemon(args) {
		return 0
	}
	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	switch args[0] {
	case "proxy-start", "stop", "up", "setup", "update-tools":
		if err := ensureNoRunningController(profile, args[0]); err != nil {
			return fail(err)
		}
	}

	if args[0] == "proxy-start" || args[0] == "proxy-stop" {
		if err := proxyCommand(ctx, args[0], profile, cfg); err != nil {
			return fail(err)
		}
		return 0
	}
	// Every Cage operation targets this profile's one persistent environment.
	switch args[0] {
	case "up", "login", "shell", "run", "claude", "stop", "doctor", "access", "info", "name", "update-tools":
		directory := cage.EnvironmentDir(profile)
		if err := os.MkdirAll(directory, 0700); err != nil {
			return fail(err)
		}
		if err := os.Chdir(directory); err != nil {
			return fail(err)
		}
	}
	if management {
		code := cli.MainContext(ctx, args, cli.Stdio())
		if code == 0 && args[0] == "stop" && !keepProxy {
			if err := managedproxy.Stop(profile); err != nil {
				return fail(err)
			}
		}
		return code
	}
	if args[0] == "check" {
		if err := cfg.RequireManagedProxy(profile); err != nil {
			return fail(err)
		}
	}
	if err := cfg.CheckRunning(state); err != nil {
		return fail(err)
	}

	if args[0] == "check" {
		e, err := cage.NewEgress(cfg)
		if err != nil {
			return fail(err)
		}
		client := &http.Client{Timeout: 25 * time.Second, Transport: &http.Transport{DialContext: e.DialContext, Proxy: nil}}
		req, _ := http.NewRequestWithContext(ctx, "GET", "https://1.1.1.1/cdn-cgi/trace", nil)
		r, err := client.Do(req)
		if err != nil {
			return fail(fmt.Errorf("代理通道检查失败（已禁用直连回退）"))
		}
		r.Body.Close()
		if r.StatusCode != 200 {
			return fail(fmt.Errorf("代理检查返回异常 HTTP 状态码 %d", r.StatusCode))
		}
		fmt.Println("代理通道正常。虚拟机出站流量仍需通过工作台验收检查。")
		return 0
	}
	if args[0] == "setup" {
		if cfg.GuestProfile == nil {
			loc, e := cage.GetStorageLocation(profile)
			if e != nil {
				return fail(e)
			}
			if !loc.HasEnvironment {
				cfg.GuestProfile, e = guestprofile.Create(profile, guestprofile.Options{})
				if e != nil {
					return fail(e)
				}
			}
		}
		if err = os.MkdirAll(state, 0700); err != nil {
			return fail(err)
		}
		if err = os.WriteFile(filepath.Join(state, "setup.sh"), []byte(cfg.SetupScript()), 0600); err != nil {
			return fail(err)
		}
		memory, cpus, resourceErr := cage.ConfiguredResourceLimits(path)
		if resourceErr != nil {
			return fail(resourceErr)
		}
		args = append([]string{"setup", "--memory", fmt.Sprint(memory), "--cpus", fmt.Sprint(cpus), "--disk", "24", "--preinstall=node,python,chromium,gh,claude,code-server,code-claude"}, args[1:]...)
	}
	if args[0] == "up" || args[0] == "login" {
		sanitizeVerifiedExitProbeForCLI(profile)
		result := ensureEnvironmentUp(ctx, profile, state)
		if result != 0 {
			return result
		}
		if err := startGuestServicesFn(ctx, path, os.Stdout, os.Stderr); err != nil {
			return fail(err)
		}
		fmt.Println("LadyBox 本机服务已就绪。请打开 LadyBox 应用或运行 ladybox desktop 完成必要的网络验收检查。在工作台放行该虚拟机前，外部网络将保持关闭；本机访问无需密码。")
		if args[0] == "login" {
			return cliMainContextFn(ctx, []string{"run", "--tty", "bash", "-lc", "source /etc/profile.d/workbench-env.sh; exec claude auth login"}, cli.Stdio())
		}
		return 0
	}
	if args[0] == "update-tools" {
		sanitizeVerifiedExitProbeForCLI(profile)
		if result := ensureEnvironmentUp(ctx, profile, state); result != 0 {
			return result
		}
		if err := workbench.RunMaintenanceScript(ctx, path, cage.ToolsUpdateScript(), os.Stdout, os.Stderr); err != nil {
			return fail(err)
		}
		if err := startGuestServicesFn(ctx, path, os.Stdout, os.Stderr); err != nil {
			return fail(err)
		}
		return 0
	}
	if args[0] == "access" {
		args = []string{"run", "bash", "-c", `printf '浏览器密码：'; cat "$HOME/.config/workbench/browser-password"; printf '\n'`}
	}
	allowed := map[string]bool{"setup": true, "run": true, "shell": true, "claude": true, "stop": true, "list": true, "status": true, "doctor": true, "info": true, "name": true}
	if !allowed[args[0]] {
		return fail(fmt.Errorf("未知的 ladybox 命令 %q；请运行 '%s help' 查看帮助", args[0], invokedCLIName()))
	}
	return cli.MainContext(ctx, args, cli.Stdio())
}

// Stream large guest service setup scripts over stdin so interactive login and
// ordinary run keep stdin untouched.
func runGuestServiceStart(script string, stdio cli.IO, invoke func([]string, cli.IO) int) int {
	stdio.Stdin = strings.NewReader(script)
	return invoke([]string{"run", "bash", "-s"}, stdio)
}

func fail(err error) int {
	diagnostics.Log("error", "command", err.Error())
	fmt.Fprintln(os.Stderr, strings.TrimSpace(err.Error()))
	return 1
}

func failUsage(err error) int {
	diagnostics.Log("error", "command", err.Error())
	fmt.Fprintln(os.Stderr, strings.TrimSpace(err.Error()))
	return 2
}

const verifiedExitProbeEnv = "LADYBOX_VERIFIED_EXIT_PROBE"

var (
	cliJobIDRe              = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
	cliMainContextFn        = cli.MainContext
	startGuestServicesFn    = workbench.StartGuestServices
	serveWorkbenchFn        = workbench.Serve
	serveDesktopWorkbenchFn = workbench.ServeDesktop
	vzEngineStartFn         = func(ctx context.Context, engine *vzengine.Engine, name string, log io.Writer) error {
		return engine.Start(ctx, name, log)
	}
)

func sanitizeVerifiedExitProbeForCLI(profile string) {
	if os.Getenv(verifiedExitProbeEnv) == "" {
		return
	}
	var rec *core.ControlFile
	if client, err := core.OpenController(profile); err == nil {
		copyRec := client.Record
		rec = &copyRec
		client.Close()
	}
	if !isControllerManagedChild(rec) {
		os.Unsetenv(verifiedExitProbeEnv)
	}
}

func lockEnvironmentVM(ctx context.Context, stateDir, name string) (func(), error) {
	lockDir := filepath.Join(stateDir, "locks")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(lockDir, name), os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = f.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			_ = f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func sameEnvironmentHostPath(a, b string) bool {
	na := paths.Host(filepath.Clean(a))
	nb := paths.Host(filepath.Clean(b))
	if paths.Equal(na, nb) {
		return true
	}
	ra, ea := paths.Resolve(a)
	rb, eb := paths.Resolve(b)
	if ea == nil && ra != "" && paths.Equal(paths.Host(ra), nb) {
		return true
	}
	if eb == nil && rb != "" && paths.Equal(na, paths.Host(rb)) {
		return true
	}
	return ea == nil && eb == nil && ra != "" && rb != "" && paths.Equal(paths.Host(ra), paths.Host(rb))
}

func instHasPrimaryTransferMount(profile, directory string, inst *vzengine.InstanceState) bool {
	if inst == nil || inst.MountType != "virtiofs" || len(inst.Mounts) == 0 {
		return false
	}
	workHome := "/home/devuser"
	if gp, err := guestprofile.Load(profile); err == nil && gp != nil {
		workHome = gp.WorkHomePath()
	}
	wantPrimaryMP := strings.TrimRight(workHome, "/") + "/Workspace"
	legacyMP := core.GuestPath(directory)
	for _, m := range inst.Mounts {
		if !m.Writable {
			continue
		}
		mpOK := m.MountPoint == wantPrimaryMP || m.MountPoint == legacyMP
		if mpOK && sameEnvironmentHostPath(m.Location, directory) {
			return true
		}
	}
	return false
}

func hasPendingProjectRevoke(profile string) bool {
	raw, err := os.ReadFile(filepath.Join(profile, "projects.json"))
	if err != nil {
		return false
	}
	var saved struct {
		PendingRevoke []string `json:"pending_revoke"`
	}
	if json.Unmarshal(raw, &saved) != nil {
		return false
	}
	return len(saved.PendingRevoke) > 0
}

func allConfiguredProjectsInStaticMounts(profile string, inst *vzengine.InstanceState) bool {
	var saved struct {
		Paths []string `json:"paths"`
	}
	if raw, err := os.ReadFile(filepath.Join(profile, "projects.json")); err == nil {
		_ = json.Unmarshal(raw, &saved)
	}
	var prefs struct {
		Workspace string `json:"workspace"`
	}
	if raw, err := os.ReadFile(filepath.Join(profile, "workbench.json")); err == nil {
		_ = json.Unmarshal(raw, &prefs)
	}
	candidates := append(saved.Paths, prefs.Workspace)
	for _, rawPath := range candidates {
		p := strings.TrimSpace(rawPath)
		if p == "" {
			continue
		}
		fi, err := os.Stat(p)
		if err != nil || !fi.IsDir() {
			continue
		}
		matched := false
		for _, m := range inst.Mounts {
			if m.Writable && sameEnvironmentHostPath(m.Location, p) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func regularFileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().IsRegular()
}

// ensureEnvironmentUp ensures this profile's persistent VZ instance is running
// without spawning redundant `ssh true` round-trips when native VZ/vsock is ready.
func ensureEnvironmentUp(ctx context.Context, profile, stateDir string) int {
	directory := cage.EnvironmentDir(profile)
	targetName := cage.InstanceName(profile, directory)

	unlock, lockErr := lockEnvironmentVM(ctx, stateDir, targetName)
	if lockErr != nil {
		if ctx.Err() != nil {
			return fail(ctx.Err())
		}
		return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
	}

	engine := vzengine.NewEngine(filepath.Join(stateDir, "lima"), stateDir)
	instances, err := engine.List(ctx)
	if err != nil {
		unlock()
		return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
	}

	var target *vzengine.InstanceState
	for _, inst := range instances {
		if inst.Name == targetName {
			target = inst
			continue
		}
		if inst.Status == "Running" {
			unlock()
			return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
		}
	}

	if target == nil || target.ConfigErr != nil || target.Orphaned || !instHasPrimaryTransferMount(profile, directory, target) {
		unlock()
		return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
	}

	if target.Status == "Running" {
		unlock()
		if target.VsockReady {
			return 0
		}
		return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
	}

	if target.Status == "Stopped" {
		hasFileMounts := regularFileExists(filepath.Join(stateDir, "file-mounts."+targetName))
		hasSuspendImage := regularFileExists(filepath.Join(target.Dir, vzengine.SuspendStateFile)) &&
			regularFileExists(filepath.Join(target.Dir, vzengine.SuspendMetaFile))
		coldBootReady := len(target.AdditionalDisks) > 0 && allConfiguredProjectsInStaticMounts(profile, target)
		if !hasPendingProjectRevoke(profile) && !hasFileMounts && (hasSuspendImage || coldBootReady) {
			startErr := vzEngineStartFn(ctx, engine, targetName, os.Stdout)
			unlock()
			if startErr != nil {
				return fail(startErr)
			}
			return 0
		}
	}

	unlock()
	return cliMainContextFn(ctx, []string{"run", "true"}, cli.Stdio())
}

func isControllerManagedChild(rec *core.ControlFile) bool {
	if rec != nil && rec.PID > 0 && os.Getppid() == rec.PID {
		return true
	}
	return cliJobIDRe.MatchString(os.Getenv(cage.JobEnv))
}

func ensureNoRunningController(profile, command string) error {
	var rec *core.ControlFile
	if client, err := core.OpenController(profile); err == nil {
		copyRec := client.Record
		rec = &copyRec
		client.Close()
	}
	if isControllerManagedChild(rec) {
		return nil
	}
	running := false
	lockPath := filepath.Join(profile, "control.lock")
	free, lockErr := core.ControllerLockStatus(profile)
	switch {
	case lockErr == nil && !free:
		running = true
	case lockErr != nil:
		running = rec != nil && rec.PID > 0 && rec.PID != os.Getpid() && core.ProcessExists(rec.PID)
	default:
		if _, statErr := os.Lstat(lockPath); os.IsNotExist(statErr) {
			running = rec != nil && rec.PID > 0 && rec.PID != os.Getpid() && core.ProcessExists(rec.PID)
		}
	}
	if !running {
		return nil
	}
	switch command {
	case "proxy-start":
		return errors.New("检测到 LadyBox 桌面端控制服务正在运行。为避免并发覆写代理配置或导致桌面端状态失同步，请在 LadyBox 桌面端中切换/启停代理，或先退出桌面端后再执行 ladybox proxy-start。")
	case "stop":
		return errors.New("检测到 LadyBox 桌面端控制服务正在运行。为避免绕过桌面端资源清理（代理桥接、共享目录与终端/IDE 状态），请在 LadyBox 桌面端中停止环境，或先退出桌面端后再执行 ladybox stop。")
	default:
		return fmt.Errorf("检测到 LadyBox 桌面端控制服务正在运行。为避免与桌面端并发修改配置或环境状态，请在 LadyBox 桌面端中操作，或先退出桌面端后再执行 ladybox %s。", command)
	}
}

// initConfigFile atomically creates path exclusively via a same-directory
// temporary file, fsync, and os.Link so ENOSPC or interruption never leaves a
// truncated 0-byte config.json behind.
func initConfigFile(path string) error {
	dir := filepath.Dir(path)
	if err := host.EnsurePrivateDir(dir); err != nil {
		return err
	}
	if _, err := os.Lstat(path); err == nil {
		return fmt.Errorf("配置文件已存在：%s: %w", path, os.ErrExist)
	} else if !os.IsNotExist(err) {
		return err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetIndent("", "  ")
	if err := enc.Encode(cage.DefaultConfig()); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".config-*.json.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := host.ProtectFile(tmpPath); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(buf.Bytes()); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Link(tmpPath, path); err != nil {
		return err
	}
	syncDirectory(dir)
	return nil
}

func extractConnectionFlag(args []string) ([]string, string, error) {
	if len(args) == 0 {
		return args, "", nil
	}
	out := make([]string, 0, len(args))
	out = append(out, args[0])
	connection := ""
	seen := false
	rest := args[1:]
	for len(rest) > 0 {
		arg := rest[0]
		rest = rest[1:]
		if arg == "--" {
			out = append(out, rest...)
			break
		}
		if arg == "--connection" {
			if len(rest) == 0 || rest[0] == "" {
				return nil, "", errors.New("缺少 --connection 连接标识")
			}
			if seen {
				return nil, "", errors.New("重复的 --connection 参数")
			}
			connection, seen = rest[0], true
			rest = rest[1:]
			continue
		}
		if strings.HasPrefix(arg, "--connection=") {
			val := strings.TrimPrefix(arg, "--connection=")
			if val == "" {
				return nil, "", errors.New("缺少 --connection 连接标识")
			}
			if seen {
				return nil, "", errors.New("重复的 --connection 参数")
			}
			connection, seen = val, true
			continue
		}
		out = append(out, arg)
	}
	return out, connection, nil
}

func parseStopArgs(args []string) ([]string, bool, error) {
	out := []string{args[0]}
	keepProxy := false
	for i := 1; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			out = append(out, args[i+1:]...)
			break
		}
		if arg == "--keep-proxy" {
			keepProxy = true
			continue
		}
		if strings.HasPrefix(arg, "-") {
			return nil, false, fmt.Errorf("未知的 stop 参数：%s", arg)
		}
		out = append(out, arg)
	}
	return out, keepProxy, nil
}

var (
	openDarwinTimeout         = 5 * time.Second
	launchFileCleanupDelay    = 30 * time.Second
	launchFileStaleAge        = 2 * time.Minute
	launchBrowserCommand      = defaultLaunchBrowser
	scheduleLaunchFileCleanup = defaultScheduleLaunchFileCleanup
)

func openWorkbench(address string) error {
	profileDir, err := defaultLaunchProfileDir()
	if err != nil {
		return err
	}
	return openWorkbenchInDir(profileDir, address)
}

func defaultLaunchProfileDir() (string, error) {
	if configured := strings.TrimSpace(os.Getenv(cage.ConfigEnv)); configured != "" {
		abs, err := filepath.Abs(configured)
		if err != nil {
			return "", errors.New("无法解析 LadyBox 私有配置目录")
		}
		return filepath.Dir(abs), nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".ladybox"), nil
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && cacheDir != "" {
		return filepath.Join(cacheDir, "ladybox"), nil
	}
	return "", errors.New("无法定位用户私有目录以创建启动跳转文件")
}

func openWorkbenchInDir(profileDir, address string) error {
	htmlPath, fileURL, err := writeWorkbenchRedirectFile(profileDir, address)
	if err != nil {
		return err
	}
	if err := launchBrowserCommand(fileURL); err != nil {
		_ = os.Remove(htmlPath)
		return err
	}
	scheduleLaunchFileCleanup(profileDir, htmlPath)
	return nil
}

func buildWorkbenchRedirectHTML(address string) ([]byte, error) {
	jsURL, err := json.Marshal(address)
	if err != nil {
		return nil, err
	}
	escapedURL := html.EscapeString(address)
	var buf bytes.Buffer
	buf.WriteString("<!doctype html>\n")
	buf.WriteString("<html lang=\"zh-CN\">\n<head>\n")
	buf.WriteString("<meta charset=\"utf-8\">\n")
	buf.WriteString("<meta name=\"referrer\" content=\"no-referrer\">\n")
	buf.WriteString("<meta http-equiv=\"Cache-Control\" content=\"no-store\">\n")
	buf.WriteString("<meta http-equiv=\"refresh\" content=\"0;url=")
	buf.WriteString(escapedURL)
	buf.WriteString("\">\n")
	buf.WriteString("<title>正在打开 LadyBox</title>\n")
	buf.WriteString("<script>window.location.replace(")
	buf.Write(jsURL)
	buf.WriteString(");</script>\n")
	buf.WriteString("</head>\n<body>\n")
	buf.WriteString("<p>正在打开 LadyBox… <a href=\"")
	buf.WriteString(escapedURL)
	buf.WriteString("\" rel=\"noreferrer\">继续前往</a></p>\n")
	buf.WriteString("</body>\n</html>\n")
	return buf.Bytes(), nil
}

func localFileURL(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	slashed := filepath.ToSlash(abs)
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	return (&url.URL{Scheme: "file", Path: slashed}).String(), nil
}

func isManagedLaunchHTMLName(name string) bool {
	return strings.HasPrefix(name, "workbench-") && strings.HasSuffix(name, ".html")
}

func cleanupStaleLaunchFiles(launchDir string, maxAge time.Duration) {
	if maxAge <= 0 {
		return
	}
	entries, err := os.ReadDir(launchDir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		name := entry.Name()
		if !isManagedLaunchHTMLName(name) {
			continue
		}
		candidate := filepath.Join(launchDir, name)
		st, statErr := os.Lstat(candidate)
		if statErr != nil || !st.Mode().IsRegular() {
			continue
		}
		if st.ModTime().Before(cutoff) {
			_ = os.Remove(candidate)
		}
	}
}

func writeWorkbenchRedirectFile(profileDir, address string) (htmlPath, fileURL string, err error) {
	if strings.ContainsAny(address, "\r\n\x00") {
		return "", "", errors.New("拒绝打开无效的工作台 URL")
	}
	parsed, err := url.Parse(address)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", "", errors.New("拒绝打开无效的工作台 URL")
	}
	if strings.TrimSpace(profileDir) == "" {
		return "", "", errors.New("拒绝在私有配置目录之外写入启动跳转文件")
	}
	launchDir := filepath.Join(profileDir, "launch")
	if err := host.EnsurePrivateDir(launchDir); err != nil {
		return "", "", errors.New("无法创建私有启动目录")
	}
	cleanupStaleLaunchFiles(launchDir, launchFileStaleAge)

	content, err := buildWorkbenchRedirectHTML(address)
	if err != nil {
		return "", "", errors.New("无法生成启动跳转文件")
	}
	tmp, err := os.CreateTemp(launchDir, "workbench-*.html")
	if err != nil {
		return "", "", errors.New("无法创建启动跳转文件")
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return "", "", errors.New("无法保护启动跳转文件权限")
	}
	if err := host.ProtectFile(tmpPath); err != nil {
		_ = tmp.Close()
		return "", "", errors.New("无法保护启动跳转文件权限")
	}
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return "", "", errors.New("无法写入启动跳转文件")
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", "", errors.New("无法保存启动跳转文件")
	}
	if err := tmp.Close(); err != nil {
		return "", "", errors.New("无法关闭启动跳转文件")
	}
	fileURL, err = localFileURL(tmpPath)
	if err != nil {
		return "", "", errors.New("无法构造启动跳转路径")
	}
	keep = true
	return tmpPath, fileURL, nil
}

func defaultLaunchBrowser(target string) error {
	return runBrowserWithTimeout("open", []string{target}, openDarwinTimeout)
}

func defaultScheduleLaunchFileCleanup(profileDir, htmlPath string) {
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return
	}
	cmd := exec.Command(exe, "cleanup-launch-file", htmlPath)
	configureRelayCommand(cmd)
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+filepath.Join(profileDir, "config.json"))
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, nil, nil
	if err := cmd.Start(); err == nil && cmd.Process != nil {
		_ = cmd.Process.Release()
	}
}

func cleanupLaunchFileCommand(profileDir, targetPath string) int {
	launchDir, err := filepath.Abs(filepath.Join(profileDir, "launch"))
	if err != nil {
		return 1
	}
	target, err := filepath.Abs(targetPath)
	if err != nil {
		return 1
	}
	if filepath.Dir(target) != launchDir || !isManagedLaunchHTMLName(filepath.Base(target)) {
		return 1
	}
	st, err := os.Lstat(target)
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil || !st.Mode().IsRegular() {
		return 1
	}
	if launchFileCleanupDelay > 0 {
		time.Sleep(launchFileCleanupDelay)
	}
	st, err = os.Lstat(target)
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil || !st.Mode().IsRegular() {
		return 1
	}
	if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return 1
	}
	return 0
}

func runBrowserWithTimeout(command string, args []string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, command, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, nil, nil
	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("调用浏览器启动器 %s 超时", command)
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return fmt.Errorf("浏览器启动器 %s 异常退出（状态码 %d）", command, exitErr.ExitCode())
		}
		return fmt.Errorf("无法通过 %s 启动浏览器", command)
	}
	return nil
}

var relayGraceTimeout = 10 * time.Second

func waitRelayCommand(cmd *exec.Cmd, signals <-chan os.Signal, grace time.Duration, source string) (forwarded os.Signal, escalated bool, err error) {
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		select {
		case sig := <-signals:
			forwarded = sig
			_ = signalRelayProcess(cmd.Process, sig)
			if grace <= 0 {
				grace = 10 * time.Second
			}
			timer := time.NewTimer(grace)
			defer timer.Stop()
			select {
			case <-done:
				return
			case <-signals:
				escalated = true
				diagnostics.Log("error", source, "second stop signal received; escalating to SIGKILL")
				_ = forceKillRelayProcess(cmd.Process)
			case <-timer.C:
				escalated = true
				diagnostics.Log("error", source, "process did not exit within grace period; escalating to SIGKILL")
				_ = forceKillRelayProcess(cmd.Process)
			}
		case <-done:
		}
	}()
	err = cmd.Wait()
	close(done)
	wg.Wait()
	return forwarded, escalated, err
}

// Relay owns stdout/stderr capture outside the child so a Go runtime panic or
// abrupt child exit is recorded without ever persisting raw output.
func relay(configPath, kind string) int {
	var cmd *exec.Cmd
	source := "controller"
	if kind == "controller" {
		exe, err := os.Executable()
		if err != nil {
			return fail(err)
		}
		cmd = exec.Command(exe, "serve")
	} else if kind == "proxy" {
		coreBin, err := managedproxy.CorePath()
		if err != nil {
			return fail(err)
		}
		profile := filepath.Dir(configPath)
		cmd = exec.Command(coreBin, "-d", managedproxy.Dir(profile), "-f", filepath.Join(managedproxy.Dir(profile), "config.yaml"))
		source = "proxy"
	} else {
		return 2
	}
	configureRelayCommand(cmd)
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+configPath)
	store := diagnostics.New(filepath.Dir(configPath))
	out := store.Stream(source, "info")
	defer out.Close()
	stderr := store.Stream(source, "error")
	defer stderr.Close()
	cmd.Stdout, cmd.Stderr = out, stderr
	if err := cmd.Start(); err != nil {
		return fail(err)
	}
	diagnostics.Log("info", source, "process started")
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	forwarded, escalated, err := waitRelayCommand(cmd, signals, relayGraceTimeout, source)
	if err != nil {
		if !escalated && expectedRelayStop(err, forwarded) {
			diagnostics.Log("info", source, "process stopped on request")
			return 0
		}
		diagnostics.Log("error", source, "process exited: "+err.Error())
		return 1
	}
	diagnostics.Log("info", source, "process exited normally")
	return 0
}

func expectedRelayStop(err error, forwarded os.Signal) bool {
	signal, ok := forwarded.(syscall.Signal)
	if !ok {
		return false
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return false
	}
	status, ok := exit.Sys().(syscall.WaitStatus)
	return ok && status.Signaled() && status.Signal() == signal || exit.ExitCode() == 128+int(signal)
}
