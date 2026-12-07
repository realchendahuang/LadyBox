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
	Hostname     string   `json:"hostname"`
	Username     string   `json:"username"`
	Home         string   `json:"home"`
	SandboxLeaks []string `json:"sandbox_leaks"`
}

// DeviceObservation captures public navigator, screen, and WebGL properties reported by the browser.
// Its UnmarshalJSON accepts both flat payloads and the nested structure emitted by device-observation.mjs.
type DeviceObservation struct {
	UserAgent           string  `json:"user_agent"`
	Language            string  `json:"language"`
	Platform            string  `json:"platform"`
	Timezone            string  `json:"timezone"`
	ScreenWidth         int     `json:"screen_width"`
	ScreenHeight        int     `json:"screen_height"`
	InnerWidth          int     `json:"inner_width"`
	InnerHeight         int     `json:"inner_height"`
	OuterWidth          int     `json:"outer_width,omitempty"`
	OuterHeight         int     `json:"outer_height,omitempty"`
	DevicePixelRatio    float64 `json:"device_pixel_ratio"`
	HardwareConcurrency int     `json:"hardware_concurrency"`
	WebGLVendor         string  `json:"webgl_vendor"`
	WebGLRenderer       string  `json:"webgl_renderer"`
	WebDriver           bool    `json:"webdriver"`
	WebDriverNative     *bool   `json:"webdriver_native,omitempty"`
	CanvasState         string  `json:"canvas_state,omitempty"`
	WorkerTimezone      string  `json:"worker_timezone,omitempty"`
	WorkerLanguage      string  `json:"worker_language,omitempty"`
	ClientHintBrands    []string `json:"client_hint_brands,omitempty"`
}

func (d *DeviceObservation) UnmarshalJSON(data []byte) error {
	type flatAlias DeviceObservation
	var flat flatAlias
	if err := json.Unmarshal(data, &flat); err != nil {
		return err
	}
	var nested struct {
		Screen *struct {
			Width      int     `json:"width"`
			Height     int     `json:"height"`
			PixelRatio float64 `json:"pixel_ratio"`
		} `json:"screen"`
		Viewport *struct {
			Width       int `json:"width"`
			Height      int `json:"height"`
			OuterWidth  int `json:"outer_width"`
			OuterHeight int `json:"outer_height"`
		} `json:"viewport"`
		WebGL *struct {
			Vendor   string `json:"vendor"`
			Renderer string `json:"renderer"`
		} `json:"webgl"`
		Canvas *struct {
			State string `json:"state"`
		} `json:"canvas"`
		Worker *struct {
			State    string `json:"state"`
			Timezone string `json:"timezone"`
			Language string `json:"language"`
		} `json:"worker"`
		ClientHints *struct {
			Brands []struct {
				Brand string `json:"brand"`
			} `json:"brands"`
		} `json:"client_hints"`
	}
	if err := json.Unmarshal(data, &nested); err == nil {
		if flat.ScreenWidth == 0 && nested.Screen != nil {
			flat.ScreenWidth = nested.Screen.Width
		}
		if flat.ScreenHeight == 0 && nested.Screen != nil {
			flat.ScreenHeight = nested.Screen.Height
		}
		if flat.DevicePixelRatio == 0 && nested.Screen != nil {
			flat.DevicePixelRatio = nested.Screen.PixelRatio
		}
		if flat.InnerWidth == 0 && nested.Viewport != nil {
			flat.InnerWidth = nested.Viewport.Width
		}
		if flat.InnerHeight == 0 && nested.Viewport != nil {
			flat.InnerHeight = nested.Viewport.Height
		}
		if flat.OuterWidth == 0 && nested.Viewport != nil {
			flat.OuterWidth = nested.Viewport.OuterWidth
		}
		if flat.OuterHeight == 0 && nested.Viewport != nil {
			flat.OuterHeight = nested.Viewport.OuterHeight
		}
		if flat.WebGLVendor == "" && nested.WebGL != nil {
			flat.WebGLVendor = nested.WebGL.Vendor
		}
		if flat.WebGLRenderer == "" && nested.WebGL != nil {
			flat.WebGLRenderer = nested.WebGL.Renderer
		}
		if flat.CanvasState == "" && nested.Canvas != nil {
			flat.CanvasState = nested.Canvas.State
		}
		if nested.Worker != nil && nested.Worker.State == "observed" {
			if flat.WorkerTimezone == "" {
				flat.WorkerTimezone = nested.Worker.Timezone
			}
			if flat.WorkerLanguage == "" {
				flat.WorkerLanguage = nested.Worker.Language
			}
		}
		if len(flat.ClientHintBrands) == 0 && nested.ClientHints != nil {
			for _, item := range nested.ClientHints.Brands {
				if b := strings.TrimSpace(item.Brand); b != "" {
					flat.ClientHintBrands = append(flat.ClientHintBrands, b)
				}
			}
		}
	}
	*d = DeviceObservation(flat)
	return nil
}

func (d *DeviceObservation) valid() bool {
	if d == nil || !publicDeviceText(d.UserAgent, 512) || !publicDeviceText(d.Platform, 64) || !publicDeviceText(d.Language, 32) || !publicDeviceText(d.Timezone, 64) {
		return false
	}
	if d.ScreenWidth <= 0 || d.ScreenHeight <= 0 || d.InnerWidth <= 0 || d.InnerHeight <= 0 || d.DevicePixelRatio <= 0 || d.HardwareConcurrency < 0 {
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
	return evaluateDeviceForMode(profile, obs, false)
}

func evaluateDeviceForMode(profile *guestprofile.Profile, obs *DeviceObservation, hostNative bool) ([]DeviceCheckItem, string) {
	if obs == nil || !obs.valid() {
		return []DeviceCheckItem{{ID: "browser-evidence", Title: "浏览器设备画像", Status: "unknown", Evidence: "未采集到有效的浏览器设备字段"}}, ""
	}
	class := classifyDeviceRenderer(obs.WebGLVendor, obs.WebGLRenderer)
	items := make([]DeviceCheckItem, 0, 5)
	if profile != nil {
		uaState := "passed"
		if hostNative {
			if !isMacOSPlatform(obs.Platform) {
				uaState = "failed"
			}
		} else if !strings.Contains(obs.Platform, "Linux") {
			uaState = "failed"
		}
		items = append(items, DeviceCheckItem{ID: "browser-platform", Title: "浏览器平台标识", Status: uaState, Evidence: fmt.Sprintf("Platform=%s UA=%s", obs.Platform, obs.UserAgent)})
	}
	rendererLower := strings.ToLower(obs.WebGLVendor + " " + obs.WebGLRenderer)
	if strings.TrimSpace(obs.WebGLRenderer) != "" {
		if !hostNative && (strings.Contains(rendererLower, "apple") || strings.Contains(rendererLower, "direct3d") || strings.Contains(rendererLower, "metal")) {
			items = append(items, DeviceCheckItem{
				ID:       "browser-renderer-consistency",
				Title:    "GPU 渲染器与平台一致性",
				Status:   "warning",
				Evidence: fmt.Sprintf("Linux 隔离环境上报了跨平台渲染器（%s），可能暴露指纹伪造", obs.WebGLRenderer),
			})
		} else if hostNative && strings.Contains(rendererLower, "direct3d") {
			items = append(items, DeviceCheckItem{
				ID:       "browser-renderer-consistency",
				Title:    "GPU 渲染器与平台一致性",
				Status:   "warning",
				Evidence: fmt.Sprintf("macOS 原生环境上报了 Windows Direct3D 渲染器（%s）", obs.WebGLRenderer),
			})
		}
	}
	wdState := "passed"
	wdEvidence := "webdriver=false"
	if obs.WebDriver {
		wdState = "failed"
		wdEvidence = "navigator.webdriver 为 true，存在自动化标记风险"
	} else if obs.WebDriverNative != nil && !*obs.WebDriverNative {
		wdState = "warning"
		wdEvidence = "navigator.webdriver getter 非原生实现，可能被反机器人脚本识别"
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
	hwEvidence := fmt.Sprintf("screen=%dx%d inner=%dx%d dpr=%.2f concurrency=%d", obs.ScreenWidth, obs.ScreenHeight, obs.InnerWidth, obs.InnerHeight, obs.DevicePixelRatio, obs.HardwareConcurrency)
	if obs.ScreenWidth < obs.InnerWidth || obs.ScreenHeight < obs.InnerHeight || obs.DevicePixelRatio <= 0 {
		hwState = "failed"
	} else if obs.OuterWidth > 0 && obs.OuterHeight > 0 && obs.OuterWidth == obs.ScreenWidth && obs.OuterHeight == obs.ScreenHeight && obs.InnerHeight == obs.ScreenHeight {
		hwState = "warning"
		hwEvidence += "（全屏零边框模式，可能被部分反机器人脚本视为 kiosk/自动化特征）"
	}
	items = append(items, DeviceCheckItem{
		ID:       "browser-viewport",
		Title:    "屏幕分辨率与缩放一致",
		Status:   hwState,
		Evidence: hwEvidence,
	})

	if obs.CanvasState == "blocked" {
		items = append(items, DeviceCheckItem{
			ID:       "browser-canvas",
			Title:    "Canvas 读取能力",
			Status:   "warning",
			Evidence: "Canvas 图像读取已被阻止，容易触发 Cloudflare / Stripe 风控拦截",
		})
	}
	if obs.WorkerTimezone != "" && obs.WorkerTimezone != obs.Timezone {
		items = append(items, DeviceCheckItem{
			ID:       "browser-worker-consistency",
			Title:    "Worker 与主线程环境一致性",
			Status:   "failed",
			Evidence: fmt.Sprintf("Worker 时区（%s）与页面主线程时区（%s）不一致", obs.WorkerTimezone, obs.Timezone),
		})
	}
	if len(obs.ClientHintBrands) > 0 {
		if containsElectronBrand(obs.ClientHintBrands) {
			items = append(items, DeviceCheckItem{
				ID:       "browser-brand",
				Title:    "浏览器品牌特征（Client Hints）",
				Status:   "failed",
				Evidence: fmt.Sprintf("检测到浏览器 Client Hints 包含 Electron 标识（brands=%s），需剥离应用特征以防触发风控", strings.Join(obs.ClientHintBrands, ", ")),
			})
		} else {
			hasChromeBrand := false
			for _, brand := range obs.ClientHintBrands {
				if strings.EqualFold(brand, "Google Chrome") {
					hasChromeBrand = true
					break
				}
			}
			if !hasChromeBrand {
				items = append(items, DeviceCheckItem{
					ID:       "browser-brand",
					Title:    "浏览器品牌特征（Client Hints）",
					Status:   "warning",
					Evidence: fmt.Sprintf("当前为开源 Chromium（brands=%s），缺少 Google Chrome 品牌与专有媒体编解码器，高敏绑卡/过盾场景建议注意风控", strings.Join(obs.ClientHintBrands, ", ")),
				})
			}
		}
	}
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
result={'hostname':socket.gethostname(),'username':account.pw_name,'home':account.pw_dir,'sandbox_leaks':leaks}
print(json.dumps(result))
CAGE_DEVICE_SYSTEM`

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
			items = append(items, DeviceCheckItem{ID: "host-user-leak", Title: "宿主用户名隔离", Status: "failed", Evidence: "隔离环境用户名或主机名暴露了宿主账户名称"})
		} else {
			items = append(items, DeviceCheckItem{ID: "host-user-leak", Title: "宿主用户名隔离", Status: "passed", Evidence: "隔离环境用户名与主机名已与宿主解耦"})
		}
	}
	if guestWorkspace != "" && hostHome != "" && strings.HasPrefix(guestWorkspace, hostHome) {
		items = append(items, DeviceCheckItem{ID: "workspace-path", Title: "隔离环境工作区路径暴露", Status: "warning", Evidence: "隔离环境工作区路径包含宿主机主目录前缀，建议映射为统一工作区路径"})
	}
	if len(accounts) > 1 {
		sharedNodes := make(map[string]int)
		active := 0
		for _, a := range accounts {
			if a.Enabled {
				active++
				sharedNodes[strings.TrimSpace(a.BoundExitNode)]++
			}
		}
		if active > 1 {
			var duplicateNodes []string
			for node, count := range sharedNodes {
				if node != "" && count > 1 {
					duplicateNodes = append(duplicateNodes, node)
				}
			}
			switch {
			case len(duplicateNodes) > 0:
				items = append(items, DeviceCheckItem{
					ID:       "account-exit-isolation",
					Title:    "多账号独立出口绑定",
					Status:   "warning",
					Evidence: fmt.Sprintf("多个启用账号绑定了相同出口节点（%s），存在账号关联连坐风控", strings.Join(duplicateNodes, "、")),
				})
			case sharedNodes[""] > 1:
				items = append(items, DeviceCheckItem{
					ID:       "account-exit-isolation",
					Title:    "多账号独立出口绑定",
					Status:   "warning",
					Evidence: "多个启用账号尚未分别绑定独立出口节点",
				})
			}
		}
	}
	return items
}

func (s *Service) deviceCheck(c *gin.Context) {
	if s.deps.Auth != nil && !s.deps.Auth.HasTrustedView(c) {
		core.AbortErrorCode(c, http.StatusForbidden, "untrusted_view", "请在已信任的工作台中检测隔离环境")
		return
	}
	var in DeviceCheckRequest
	if !core.ReadJSON(c, &in, 1<<20) {
		return
	}
	if in.Target != "browser" {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_target", "检测对象无效")
		return
	}
	if !s.vmRunning() {
		core.AbortErrorCode(c, http.StatusConflict, "vm_not_running", "请先启动隔离环境")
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
	if s.deps.Guest != nil {
		var machine DeviceSystemObservation
		rpcOK := false
		if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
			if err := rpc.CallGuestRPC(ctx, "device.system", nil, &machine); err == nil {
				// Older ws-sessiond binaries running as root reported user.Current() ("root").
				// Fall back to executing deviceSystemProbe as the real work user in that case.
				if machine.Username != "" && (machine.Username != "root" || (p != nil && p.Username == "root")) {
					rpcOK = true
				}
			}
		}
		if !rpcOK {
			if data, e := s.deps.Guest.Guest(ctx, deviceSystemProbe); e == nil && json.Unmarshal(data, &machine) == nil {
				rpcOK = true
			}
		}
		if rpcOK &&
			publicDeviceText(machine.Hostname, 255) &&
			publicDeviceText(machine.Username, 64) &&
			publicDeviceText(machine.Home, 128) {
			report.System = &machine
		}
	}
	if report.System != nil && p != nil {
		for _, item := range []struct{ id, title, observed, expected string }{
			{"hostname", "隔离环境主机名", report.System.Hostname, p.Hostname},
			{"username", "工作账户", report.System.Username, p.Username},
			{"home", "工作主目录", report.System.Home, p.WorkHomePath()},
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
	cfg, e := core.LoadConfig(s.configPath())
	if e != nil {
		core.RequestError(c, s.logger, e)
		return
	}
	var observation browserObservation
	var obsErr error
	if s.deps.GuestAPI != nil && s.deps.Runtime != nil {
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
		report.Checks = append(report.Checks, DeviceCheckItem{ID: "browser-evidence", Title: "浏览器观测", Status: "unknown", Evidence: "本地诊断文档未完成，请确认浏览器及环境组件可用后重测。"})
	} else {
		hostNative := strings.EqualFold(strings.TrimSpace(observation.Mode), "host-native") || s.isHostBrowserMode()
		items, class := evaluateDeviceForMode(p, observation.Device, hostNative)
		report.Checks = append(report.Checks, items...)
		report.RendererClass = class
		if observation.Device != nil && observation.Device.valid() {
			report.Browser = observation.Device
		}
	}
	c.JSON(http.StatusOK, report)
}

func originPortFromURL(origin string) int {
	u, err := url.Parse(origin)
	if err != nil {
		return 0
	}
	port, _ := strconv.Atoi(u.Port())
	return port
}
