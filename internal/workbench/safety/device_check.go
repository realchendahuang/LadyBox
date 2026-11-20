package safety

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/user"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// DeviceCheckRequest identifies which isolated surface inside the guest should be audited.
type DeviceCheckRequest struct {
	Target string `json:"target"`
}

// DeviceCheckItem describes a single device isolation verification row.
type DeviceCheckItem struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Status   string `json:"status"`
	Evidence string `json:"evidence"`
}

// DeviceSystemObservation captures sanitized guest system identity fields.
type DeviceSystemObservation struct {
	Hostname         string   `json:"hostname"`
	Username         string   `json:"username"`
	Home             string   `json:"home"`
	AudioName        string   `json:"audio_name"`
	AudioDescription string   `json:"audio_description"`
	SandboxLeaks     []string `json:"sandbox_leaks"`
}

// DeviceObservation captures public navigator, screen, and WebGL properties reported by the browser.
type DeviceObservation struct {
	UserAgent           string  `json:"user_agent"`
	Language            string  `json:"language"`
	Platform            string  `json:"platform"`
	Timezone            string  `json:"timezone"`
	ScreenWidth         int     `json:"screen_width"`
	ScreenHeight        int     `json:"screen_height"`
	InnerWidth          int     `json:"inner_width"`
	InnerHeight         int     `json:"inner_height"`
	DevicePixelRatio    float64 `json:"device_pixel_ratio"`
	HardwareConcurrency int     `json:"hardware_concurrency"`
	WebGLVendor         string  `json:"webgl_vendor"`
	WebGLRenderer       string  `json:"webgl_renderer"`
	WebDriver           bool    `json:"webdriver"`
}

func (d *DeviceObservation) valid() bool {
	if d == nil || !publicDeviceText(d.UserAgent, 512) || !publicDeviceText(d.Platform, 64) || !publicDeviceText(d.Language, 32) || !publicDeviceText(d.Timezone, 64) {
		return false
	}
	if d.ScreenWidth <= 0 || d.ScreenHeight <= 0 || d.InnerWidth <= 0 || d.InnerHeight <= 0 || d.DevicePixelRatio <= 0 || d.HardwareConcurrency <= 0 {
		return false
	}
	return (d.WebGLVendor == "" || publicDeviceText(d.WebGLVendor, 256)) && (d.WebGLRenderer == "" || publicDeviceText(d.WebGLRenderer, 256))
}

// DeviceCheckReport is returned by POST /api/environment/device-check.
type DeviceCheckReport struct {
	Target        string                   `json:"target"`
	CheckedAt     time.Time                `json:"checked_at"`
	RendererClass string                   `json:"renderer_class,omitempty"`
	System        *DeviceSystemObservation `json:"system,omitempty"`
	Browser       *DeviceObservation       `json:"browser,omitempty"`
	Application   *core.DesktopStatusSummary `json:"application,omitempty"`
	Checks        []DeviceCheckItem        `json:"checks"`
}

func publicDeviceText(value string, limit int) bool {
	if value == "" || len(value) > limit {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || r == '\ufffd' {
			return false
		}
	}
	return true
}

func classifyDeviceRenderer(vendor, renderer string) string {
	combined := strings.ToLower(vendor + " " + renderer)
	switch {
	case strings.Contains(combined, "swiftshader"), strings.Contains(combined, "llvmpipe"), strings.Contains(combined, "software rasterizer"):
		return "software-renderer"
	case strings.TrimSpace(renderer) == "":
		return "missing"
	default:
		return "hardware-or-driver"
	}
}

func evaluateDevice(profile *guestprofile.Profile, obs *DeviceObservation) ([]DeviceCheckItem, string) {
	if obs == nil || !obs.valid() {
		return []DeviceCheckItem{{ID: "browser-evidence", Title: "浏览器设备画像", Status: "unknown", Evidence: "未采集到有效的浏览器设备字段"}}, ""
	}
	class := classifyDeviceRenderer(obs.WebGLVendor, obs.WebGLRenderer)
	items := make([]DeviceCheckItem, 0, 5)
	if profile != nil {
		uaState := "passed"
		if !strings.Contains(obs.Platform, "Linux") {
			uaState = "failed"
		}
		items = append(items, DeviceCheckItem{ID: "browser-platform", Title: "浏览器平台标识", Status: uaState, Evidence: fmt.Sprintf("Platform=%s UA=%s", obs.Platform, obs.UserAgent)})
	}
	wdState := "passed"
	wdEvidence := "webdriver=false"
	if obs.WebDriver {
		wdState = "failed"
		wdEvidence = "navigator.webdriver 为 true，存在自动化标记风险"
	}
	items = append(items, DeviceCheckItem{ID: "browser-webdriver", Title: "自动化标记检查", Status: wdState, Evidence: wdEvidence})

	gpuState := "passed"
	if class == "software-renderer" || class == "missing" {
		gpuState = "warning"
	}
	items = append(items, DeviceCheckItem{
		ID:       "browser-webgl",
		Title:    "WebGL 渲染器特征",
		Status:   gpuState,
		Evidence: fmt.Sprintf("class=%s vendor=%s renderer=%s", class, obs.WebGLVendor, obs.WebGLRenderer),
	})

	hwState := "passed"
	if obs.ScreenWidth < obs.InnerWidth || obs.ScreenHeight < obs.InnerHeight || obs.DevicePixelRatio <= 0 {
		hwState = "failed"
	}
	items = append(items, DeviceCheckItem{
		ID:       "browser-viewport",
		Title:    "屏幕分辨率与缩放一致",
		Status:   hwState,
		Evidence: fmt.Sprintf("screen=%dx%d inner=%dx%d dpr=%.2f concurrency=%d", obs.ScreenWidth, obs.ScreenHeight, obs.InnerWidth, obs.InnerHeight, obs.DevicePixelRatio, obs.HardwareConcurrency),
	})
	return items, class
}

// Fixed local commands return only public fields. No process arguments,
// account files, application profiles or full PulseAudio properties leave it.
const deviceSystemProbe = `python3 - <<'CAGE_DEVICE_SYSTEM'
import json, os, pathlib, pwd, socket, subprocess
account=pwd.getpwuid(os.getuid())
leaks=[]
if os.environ.get('container_uuid'):
    leaks.append('env:container_uuid')
try:
    hosts=pathlib.Path('/etc/hosts').read_text(errors='ignore')
    if 'host.lima.internal' in hosts:
        leaks.append('hosts:host.lima.internal')
except Exception:
    pass
try:
    vendor=pathlib.Path('/sys/class/dmi/id/sys_vendor').read_text(errors='ignore').strip()
    if vendor and 'qemu' in vendor.lower():
        leaks.append('dmi:QEMU')
except Exception:
    pass
result={'hostname':socket.gethostname(),'username':account.pw_name,'home':account.pw_dir,'audio_name':'','audio_description':'','sandbox_leaks':leaks}
try:
    text=subprocess.run(['pactl','--server=unix:/run/ws-audio/native','-f','json','list','sinks'],capture_output=True,text=True,timeout=3,check=True).stdout
    sinks=json.loads(text)
    if len(sinks)==1:
        result['audio_name']=str(sinks[0].get('name',''))[:120]
        result['audio_description']=str(sinks[0].get('description',''))[:128]
except Exception:
    pass
print(json.dumps(result))
CAGE_DEVICE_SYSTEM`

const macOSDeviceSystemProbe = `/usr/bin/python3 - <<'CAGE_MAC_DEVICE_SYSTEM'
import json, os, pathlib, pwd, socket, subprocess
account=pwd.getpwuid(os.getuid())
leaks=[]
if pathlib.Path('/var/db/ws-intel-macos.json').exists():
    leaks.append('file:/var/db/ws-intel-macos.json')
try:
    model=subprocess.run(['/usr/sbin/sysctl','-n','hw.model'],capture_output=True,text=True,timeout=2).stdout.strip()
    if model.startswith('VirtualMac'):
        leaks.append('sysctl:' + model)
except Exception:
    pass
print(json.dumps({'hostname':socket.gethostname(),'username':account.pw_name,'home':account.pw_dir,'audio_name':'','audio_description':'','sandbox_leaks':leaks}))
CAGE_MAC_DEVICE_SYSTEM`

func evaluateHostAndAccountIsolation(hostHome, guestWorkspace string, machine *DeviceSystemObservation, accounts []core.AccountIsolationSummary) []DeviceCheckItem {
	var items []DeviceCheckItem
	hostUser := ""
	if u, err := user.Current(); err == nil {
		hostUser = u.Username
	}
	if machine != nil {
		leakState := "passed"
		leakEvidence := "未检测到容器/虚拟化标识或宿主用户名泄露"
		if len(machine.SandboxLeaks) > 0 {
			leakState = "warning"
			leakEvidence = "检测到环境标识：" + strings.Join(machine.SandboxLeaks, ", ")
		}
		items = append(items, DeviceCheckItem{ID: "sandbox-leaks", Title: "虚拟化与容器特征检查", Status: leakState, Evidence: leakEvidence})

		if hostUser != "" && !strings.EqualFold(hostUser, "work") && (strings.EqualFold(machine.Username, hostUser) || strings.Contains(strings.ToLower(machine.Hostname), strings.ToLower(hostUser))) {
			items = append(items, DeviceCheckItem{ID: "host-user-leak", Title: "宿主用户名隔离", Status: "failed", Evidence: "客机用户名或主机名暴露了宿主账户名称"})
		} else {
			items = append(items, DeviceCheckItem{ID: "host-user-leak", Title: "宿主用户名隔离", Status: "passed", Evidence: "客机用户名与主机名已与宿主解耦"})
		}
	}
	if guestWorkspace != "" && hostHome != "" && strings.HasPrefix(guestWorkspace, hostHome) {
		items = append(items, DeviceCheckItem{ID: "workspace-path", Title: "客机工作区路径暴露", Status: "warning", Evidence: "客机工作区路径包含宿主机主目录前缀，建议映射为统一工作区路径"})
	}
	if len(accounts) > 1 {
		sharedNodes := make(map[string]int)
		active := 0
		for _, a := range accounts {
			if a.Enabled {
				active++
				sharedNodes[a.BoundExitNode]++
			}
		}
		if active > 1 && sharedNodes[""] > 1 {
			items = append(items, DeviceCheckItem{ID: "account-exit-isolation", Title: "多账号独立出口绑定", Status: "warning", Evidence: "多个启用账号尚未分别绑定独立出口节点"})
		}
	}
	return items
}

func (s *Service) deviceCheck(c *gin.Context) {
	if s.deps.Auth != nil && !s.deps.Auth.HasTrustedView(c) {
		core.AbortErrorCode(c, http.StatusForbidden, "untrusted_view", "请在已信任的工作台中检测客机")
		return
	}
	var in DeviceCheckRequest
	if !core.ReadJSON(c, &in, 1<<20) {
		return
	}
	if in.Target != "browser" && in.Target != "desktop" {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_target", "检测对象无效")
		return
	}
	if !s.vmRunning() {
		core.AbortErrorCode(c, http.StatusConflict, "vm_not_running", "请先启动客机")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "op_busy", "环境操作进行中，请稍后检测")
		return
	}
	defer s.deps.Runtime.OpUnlock()

	ctx, cancel := context.WithTimeout(c.Request.Context(), 20*time.Second)
	defer cancel()
	p, err := guestprofile.Load(s.profile())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	report := DeviceCheckReport{Target: in.Target, CheckedAt: time.Now(), Checks: []DeviceCheckItem{}}
	if s.windowsProfile() == nil && s.deps.Guest != nil {
		probeScript := deviceSystemProbe
		if s.macOSProfile() != nil {
			probeScript = macOSDeviceSystemProbe
		}
		if data, e := s.deps.Guest.Guest(ctx, probeScript); e == nil {
			var machine DeviceSystemObservation
			if json.Unmarshal(data, &machine) == nil &&
				publicDeviceText(machine.Hostname, 255) &&
				publicDeviceText(machine.Username, 64) &&
				publicDeviceText(machine.Home, 128) &&
				(machine.AudioName == "" || publicDeviceText(machine.AudioName, 120)) &&
				(machine.AudioDescription == "" || publicDeviceText(machine.AudioDescription, 128)) {
				report.System = &machine
			}
		}
	}
	if report.System != nil && p != nil && s.macOSProfile() == nil && s.windowsProfile() == nil {
		for _, item := range []struct{ id, title, observed, expected string }{
			{"hostname", "客机主机名", report.System.Hostname, p.Hostname},
			{"username", "工作账户", report.System.Username, p.Username},
			{"home", "工作主目录", report.System.Home, p.WorkHomePath()},
			{"audio-model", "系统音频设备", report.System.AudioDescription, p.AudioDescription},
		} {
			state := "passed"
			if item.observed == "" {
				state = "unknown"
			} else if item.observed != item.expected && !(item.id == "hostname" && strings.EqualFold(item.observed, item.expected)) {
				state = "failed"
			}
			report.Checks = append(report.Checks, DeviceCheckItem{ID: item.id, Title: item.title, Status: state, Evidence: "实际值：" + item.observed})
		}
	}
	hostHome, _ := os.UserHomeDir()
	activeWorkspace := ""
	rawWorkspace := s.workspace()
	if rawWorkspace != "" && s.deps.Projects != nil {
		activeWorkspace = s.deps.Projects.CLIWorkspace(rawWorkspace)
	}
	var accounts []core.AccountIsolationSummary
	if s.deps.Accounts != nil {
		accounts, _ = s.deps.Accounts.LoadClaudeAccountsForDeviceCheck()
	}
	report.Checks = append(report.Checks, evaluateHostAndAccountIsolation(hostHome, activeWorkspace, report.System, accounts)...)

	s.mu.Lock()
	loc := s.location
	s.mu.Unlock()
	if loc != nil && loc.ASN != "" {
		if provider, hosting := exitpolicy.ClassifyHostingASN(loc.ASN); hosting {
			report.Checks = append(report.Checks, DeviceCheckItem{
				ID:       "exit-asn",
				Title:    "出口网络属性",
				Status:   "warning",
				Evidence: fmt.Sprintf("当前出口属于数据中心/云厂商 ASN（%s · %s），容易引发跳盾与新号风控，建议使用独享静态住宅 IP。", loc.ASN, provider),
			})
		}
	}
	if rawWorkspace != "" && rawWorkspace != s.envDir() {
		if leaks := gitguard.ScanIdentityLeaks(ctx, rawWorkspace); len(leaks) > 0 {
			details := make([]string, 0, len(leaks))
			for _, leak := range leaks {
				details = append(details, leak.Detail)
			}
			report.Checks = append(report.Checks, DeviceCheckItem{
				ID:       "git-identity",
				Title:    "项目 Git 身份防穿透",
				Status:   "warning",
				Evidence: "当前项目的 .git/config 暴露了宿主机私人身份或凭据：" + strings.Join(details, "；"),
			})
		}
	}
	if in.Target == "desktop" {
		state, err := s.deviceDesktopState(ctx)
		if err == nil && state != nil {
			report.Application = state
			status := "unknown"
			evidence := "应用未运行，无法观测进程状态。"
			if state.Running {
				status = "observed"
				evidence = "已观测到 Claude Desktop 运行状态及版本 " + state.Version
			}
			report.Checks = append(report.Checks, DeviceCheckItem{ID: "desktop-process", Title: "Claude Desktop 应用", Status: status, Evidence: evidence})
		}
		report.Checks = append(report.Checks, DeviceCheckItem{
			ID:       "desktop-renderer",
			Title:    "Claude Desktop 内部渲染器",
			Status:   "unknown",
			Evidence: "官方应用没有受支持的本地渲染自检接口；未读取登录资料、注入代码或开启调试端口，未用浏览器结果代替应用内观测。",
		})
	} else {
		cfg, e := core.LoadConfig(s.configPath())
		if e != nil {
			core.RequestError(c, s.logger, e)
			return
		}
		var observation browserObservation
		var obsErr error
		if s.macOSProfile() != nil && s.deps.Browser != nil {
			data, err := s.deps.Browser.AuditNativeBrowser(ctx, "/audit", map[string]any{"timezone": cfg.Timezone, "network": false, "device": true})
			obsErr = err
			if err == nil {
				obsErr = json.Unmarshal(data, &observation)
			}
		} else if s.deps.GuestAPI != nil && s.deps.Runtime != nil {
			token := s.deps.Runtime.GuestCredentials().Token
			body, _ := json.Marshal(map[string]any{"timezone": cfg.Timezone, "network": false, "device": true})
			data, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/audit", body)
			obsErr = err
			if err == nil {
				obsErr = json.Unmarshal(data, &observation)
			}
		} else {
			obsErr = errors.New("浏览器观测接口未就绪")
		}
		if obsErr != nil {
			report.Checks = append(report.Checks, DeviceCheckItem{ID: "browser-evidence", Title: "浏览器观测", Status: "unknown", Evidence: "本地诊断文档未完成，请确认浏览器及客机组件可用后重测。"})
		} else {
			items, class := evaluateDevice(p, observation.Device)
			report.Checks = append(report.Checks, items...)
			report.RendererClass = class
			if observation.Device != nil && observation.Device.valid() {
				report.Browser = observation.Device
			}
		}
	}
	c.JSON(http.StatusOK, report)
}

func (s *Service) deviceDesktopState(ctx context.Context) (*core.DesktopStatusSummary, error) {
	if s.deps.Desktop != nil {
		return s.deps.Desktop.DeviceDesktopState(ctx)
	}
	if s.macOSProfile() != nil && s.deps.Guest != nil {
		data, err := s.deps.Guest.Guest(ctx, `app=/Applications/Claude.app; test -d /Applications/Claude/Claude.app && app=/Applications/Claude/Claude.app; test -d "$app" && printf 'installed\n'; /usr/bin/pgrep -x Claude >/dev/null && printf 'running\n'; /usr/bin/defaults read "$app/Contents/Info" CFBundleShortVersionString 2>/dev/null || true`)
		if err != nil {
			return nil, err
		}
		var state core.DesktopStatusSummary
		verRe := regexp.MustCompile(`^[0-9]+(?:\.[0-9]+){1,4}$`)
		for _, line := range strings.Fields(string(data)) {
			switch {
			case line == "installed":
				state.Installed = true
			case line == "running":
				state.Running = true
			case verRe.MatchString(line):
				state.Version = line
			}
		}
		return &state, nil
	}
	return nil, errors.New("桌面检测服务未就绪")
}

func originPortFromURL(origin string) int {
	u, err := url.Parse(origin)
	if err != nil {
		return 0
	}
	port, _ := strconv.Atoi(u.Port())
	return port
}
