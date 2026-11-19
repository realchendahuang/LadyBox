package workbench

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
)

type deviceObservation struct {
	UserAgent       string   `json:"user_agent"`
	Platform        string   `json:"platform"`
	Language        string   `json:"language,omitempty"`
	Languages       []string `json:"languages,omitempty"`
	Timezone        string   `json:"timezone,omitempty"`
	Webdriver       bool     `json:"webdriver,omitempty"`
	WebdriverNative *bool    `json:"webdriver_native,omitempty"`
	ClientHints     *struct {
		Brands []struct {
			Brand   string `json:"brand"`
			Version string `json:"version"`
		} `json:"brands"`
		Platform string `json:"platform"`
		Mobile   bool   `json:"mobile"`
	} `json:"client_hints"`
	Screen struct {
		Width       int     `json:"width"`
		Height      int     `json:"height"`
		AvailWidth  int     `json:"avail_width,omitempty"`
		AvailHeight int     `json:"avail_height,omitempty"`
		ColorDepth  int     `json:"color_depth"`
		PixelRatio  float64 `json:"pixel_ratio"`
	} `json:"screen"`
	Viewport struct {
		Width       int `json:"width"`
		Height      int `json:"height"`
		OuterWidth  int `json:"outer_width,omitempty"`
		OuterHeight int `json:"outer_height,omitempty"`
	} `json:"viewport"`
	Worker *struct {
		State     string   `json:"state"`
		Timezone  string   `json:"timezone,omitempty"`
		Language  string   `json:"language,omitempty"`
		Languages []string `json:"languages,omitempty"`
		Platform  string   `json:"platform,omitempty"`
		UserAgent string   `json:"user_agent,omitempty"`
	} `json:"worker,omitempty"`
	Canvas struct {
		State    string `json:"state"`
		Checksum string `json:"checksum,omitempty"`
	} `json:"canvas"`
	WebGL struct {
		State    string `json:"state"`
		API      string `json:"api,omitempty"`
		Vendor   string `json:"vendor"`
		Renderer string `json:"renderer"`
		Version  string `json:"version"`
	} `json:"webgl"`
	Audio struct {
		State  string   `json:"state"`
		Labels []string `json:"labels"`
	} `json:"audio"`
	WebGPU bool `json:"webgpu"`
}

type deviceSystemObservation struct {
	Hostname         string   `json:"hostname"`
	Username         string   `json:"username"`
	Home             string   `json:"home"`
	AudioName        string   `json:"audio_name"`
	AudioDescription string   `json:"audio_description"`
	SandboxLeaks     []string `json:"sandbox_leaks,omitempty"`
}

type deviceCheckItem struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	State    string `json:"state"`
	Evidence string `json:"evidence"`
}
type deviceCheckReport struct {
	Target        string                   `json:"target"`
	CheckedAt     time.Time                `json:"checked_at"`
	Checks        []deviceCheckItem        `json:"checks"`
	Browser       *deviceObservation       `json:"browser,omitempty"`
	System        *deviceSystemObservation `json:"system,omitempty"`
	Application   *claudeDesktopState      `json:"application,omitempty"`
	RendererClass string                   `json:"renderer_class,omitempty"`
}

func publicDeviceText(s string, limit int) bool {
	return len(s) <= limit && !strings.ContainsAny(s, "\x00\r\n")
}
func (v *deviceObservation) valid() bool {
	if v == nil || !publicDeviceText(v.UserAgent, 1024) || !publicDeviceText(v.Platform, 128) || !publicDeviceText(v.WebGL.Renderer, 512) || !publicDeviceText(v.WebGL.Vendor, 256) || !publicDeviceText(v.WebGL.Version, 256) || len(v.Audio.Labels) > 8 {
		return false
	}
	for _, label := range v.Audio.Labels {
		if !publicDeviceText(label, 128) {
			return false
		}
	}
	if !publicDeviceText(v.WebGL.API, 16) {
		return false
	}
	if v.Canvas.State != "passed" && v.Canvas.State != "failed" && v.Canvas.State != "blocked" && v.Canvas.State != "unavailable" {
		return false
	}
	if v.WebGL.State != "passed" && v.WebGL.State != "failed" && v.WebGL.State != "unavailable" && v.WebGL.State != "readback_blocked" {
		return false
	}
	if v.Canvas.Checksum != "" && !regexp.MustCompile(`^[a-f0-9]{8}$`).MatchString(v.Canvas.Checksum) {
		return false
	}
	if v.ClientHints != nil {
		if len(v.ClientHints.Brands) > 8 || !publicDeviceText(v.ClientHints.Platform, 128) {
			return false
		}
		for _, brand := range v.ClientHints.Brands {
			if !publicDeviceText(brand.Brand, 64) || !publicDeviceText(brand.Version, 32) {
				return false
			}
		}
	}
	if !publicDeviceText(v.Language, 32) || !publicDeviceText(v.Timezone, 64) || len(v.Languages) > 16 {
		return false
	}
	for _, lang := range v.Languages {
		if !publicDeviceText(lang, 32) {
			return false
		}
	}
	if v.Worker != nil {
		if !publicDeviceText(v.Worker.State, 16) || !publicDeviceText(v.Worker.Timezone, 64) || !publicDeviceText(v.Worker.Language, 32) || !publicDeviceText(v.Worker.Platform, 128) || !publicDeviceText(v.Worker.UserAgent, 1024) || len(v.Worker.Languages) > 16 {
			return false
		}
	}
	return v.Screen.Width >= 0 && v.Screen.Width <= 32768 && v.Screen.Height >= 0 && v.Screen.Height <= 32768 && v.Screen.PixelRatio >= 0 && v.Screen.PixelRatio <= 16 && v.Viewport.Width >= 0 && v.Viewport.Width <= 32768 && v.Viewport.Height >= 0 && v.Viewport.Height <= 32768
}

var chromeMajor = regexp.MustCompile(`(?:Chrome|Chromium|Edg)/([0-9]+)\.`)
var softwareRenderer = regexp.MustCompile(`(?i)swiftshader|llvmpipe|softpipe|software|\bwarp\b|basic render`)
var virtualRenderer = regexp.MustCompile(`(?i)virgl|paravirtual|virtio`)

func evaluateDevice(p *guestprofile.Profile, v *deviceObservation) ([]deviceCheckItem, string) {
	if !v.valid() {
		return []deviceCheckItem{{"browser-evidence", "浏览器观测", "unknown", "客机尚未提供完整、有效的本地观测数据；请更新组件后重测。"}}, "unobserved"
	}
	items := []deviceCheckItem{}
	add := func(id, title, state, evidence string) {
		items = append(items, deviceCheckItem{id, title, state, evidence})
	}
	ua := chromeMajor.FindStringSubmatch(v.UserAgent)
	if strings.Contains(v.UserAgent, "HeadlessChrome") {
		add("user-agent", "浏览器 UA 与 Client Hints", "failed", "浏览器 User-Agent 暴露 HeadlessChrome 自动化标识，极易触发风控拦截。")
	} else if len(ua) == 2 && v.ClientHints != nil {
		matched := false
		inconsistent := false
		platform := ""
		switch {
		case strings.Contains(v.UserAgent, "Android"):
			platform = "Android"
		case strings.Contains(v.UserAgent, "Windows NT"):
			platform = "Windows"
		case strings.Contains(v.UserAgent, "Macintosh"):
			platform = "macOS"
		case strings.Contains(v.UserAgent, "X11; Linux"):
			platform = "Linux"
		}
		if platform != "" && v.ClientHints.Platform != "" && platform != v.ClientHints.Platform {
			inconsistent = true
		}
		if (platform == "macOS" || platform == "Windows" || platform == "Linux") && v.ClientHints.Mobile {
			inconsistent = true
		}
		for _, brand := range v.ClientHints.Brands {
			if brand.Brand == "Chromium" || brand.Brand == "Google Chrome" || brand.Brand == "Microsoft Edge" {
				matched = true
				if brand.Version != ua[1] {
					inconsistent = true
				}
			}
		}
		if inconsistent {
			add("user-agent", "浏览器 UA 与 Client Hints", "failed", "实际浏览器主版本、移动标记或系统平台不一致；请恢复浏览器的原生身份设置。")
		} else if matched {
			add("user-agent", "浏览器 UA 与 Client Hints", "passed", "已提供的浏览器主版本与系统平台信息一致。此项不验证浏览器安装来源。")
		} else {
			add("user-agent", "浏览器 UA 与 Client Hints", "unknown", "浏览器未提供可核对的 Chromium 品牌版本。")
		}
	} else {
		add("user-agent", "浏览器 UA 与 Client Hints", "unknown", "当前文档未暴露 Client Hints，不能据此判定版本一致。")
	}
	if v.Webdriver || (v.WebdriverNative != nil && !*v.WebdriverNative) {
		add("automation", "WebDriver 与自动化痕迹", "failed", "检测到 navigator.webdriver 暴露或原型链被篡改。")
	} else if v.WebdriverNative != nil {
		add("automation", "WebDriver 与自动化痕迹", "passed", "navigator.webdriver 为 false 且原生原型链访问器完好。")
	}
	if len(v.Languages) > 0 {
		if len(v.Languages) == 1 {
			add("browser-languages", "语言偏好链完整性", "warning", "navigator.languages 仅含单一语言标签（"+v.Languages[0]+"），缺少真实浏览器常见的多级回退链。")
		} else if v.Language != "" && !strings.EqualFold(v.Languages[0], v.Language) {
			add("browser-languages", "语言偏好链完整性", "failed", "navigator.language 与 navigator.languages 首项不一致。")
		} else {
			add("browser-languages", "语言偏好链完整性", "passed", "语言偏好链完整："+strings.Join(v.Languages, ", "))
		}
	}
	if v.Worker != nil && v.Worker.State == "observed" {
		mismatch := []string{}
		if v.Timezone != "" && v.Worker.Timezone != "" && v.Timezone != v.Worker.Timezone {
			mismatch = append(mismatch, "时区（主线程 "+v.Timezone+" vs Worker "+v.Worker.Timezone+"）")
		}
		if v.Language != "" && v.Worker.Language != "" && !strings.EqualFold(v.Language, v.Worker.Language) {
			mismatch = append(mismatch, "语言（主线程 "+v.Language+" vs Worker "+v.Worker.Language+"）")
		}
		if v.Platform != "" && v.Worker.Platform != "" && v.Platform != v.Worker.Platform {
			mismatch = append(mismatch, "平台（主线程 "+v.Platform+" vs Worker "+v.Worker.Platform+"）")
		}
		if len(mismatch) > 0 {
			add("worker-consistency", "主线程与 Worker 一致性", "failed", "检测到主线程与 Web Worker 环境撕裂："+strings.Join(mismatch, "；"))
		} else {
			add("worker-consistency", "主线程与 Worker 一致性", "passed", "主线程与 Web Worker 的时区、语言和平台一致。")
		}
	}
	if v.Screen.Width > 0 && v.Screen.Height > 0 {
		if v.Screen.Width < 1024 || v.Screen.Height < 600 || v.Screen.Width%2 != 0 || v.Screen.Height%2 != 0 {
			add("screen-geometry", "屏幕与视口几何特征", "warning", "检测到非标准桌面屏幕像素尺寸，可能暴露动态缩放的虚拟显示面板。")
		} else if v.Viewport.Width == v.Screen.Width && v.Viewport.Height == v.Screen.Height {
			add("screen-geometry", "屏幕与视口几何特征", "warning", "浏览器内视口与物理屏幕像素完全相等（全屏无边框模式），具有受控沙盒特征。")
		} else {
			add("screen-geometry", "屏幕与视口几何特征", "passed", "屏幕分辨率与浏览器视口边界符合常规桌面窗口特征。")
		}
	}
	class := "unobserved"
	if v.WebGL.Renderer != "" && v.WebGL.Renderer != "WebKit WebGL" && v.WebGL.Renderer != "WebGL" {
		class = "driver-reported"
		if softwareRenderer.MatchString(v.WebGL.Renderer) {
			class = "software"
		} else if virtualRenderer.MatchString(v.WebGL.Renderer) {
			class = "virtual-gpu"
		}
	}
	if p != nil && p.WebGL == "disabled" {
		if v.WebGL.State == "unavailable" {
			add("webgl-render", "WebGL 渲染正确性", "passed", "WebGL 未创建上下文，与已保存的关闭选项一致。")
		} else {
			add("webgl-render", "WebGL 渲染正确性", "warning", "创建配置曾选择关闭 WebGL，但为避免触发 Cloudflare/Stripe 等反爬风控误判，当前保留了客机原生 WebGL 能力。")
		}
	} else if v.WebGL.State == "passed" {
		add("webgl-render", "WebGL 渲染正确性", "passed", "着色器编译、链接及 4×4 像素回读符合参考颜色。此结果不证明物理 GPU 直通。")
	} else if v.WebGL.State == "failed" {
		add("webgl-render", "WebGL 渲染正确性", "failed", "着色器或像素回读不符合预期，请检查所选后端和驱动。")
	} else {
		add("webgl-render", "WebGL 渲染正确性", "unknown", "WebGL 不可用或像素读取受限，未完成渲染正确性验证。")
	}
	backend := "auto"
	if p != nil && p.GraphicsBackend != "" {
		backend = p.GraphicsBackend
	}
	if class == "software" {
		state := "warning"
		if backend != "auto" && backend != "software" {
			state = "failed"
		}
		add("graphics-backend", "实际图形后端", state, "检测到纯软件渲染器（存在虚拟机/无头环境风控风险）："+v.WebGL.Renderer)
	} else if class == "unobserved" {
		add("graphics-backend", "实际图形后端", "unknown", "未观测到渲染器，不能声称已启用硬件加速。")
	} else if class == "virtual-gpu" {
		state := "warning"
		evidence := "检测到虚拟 GPU 渲染器（暴露虚拟机特征）：" + v.WebGL.Renderer
		if backend == "software" {
			state = "failed"
			evidence = "所选软件后端与实际渲染器不一致：" + v.WebGL.Renderer
		} else if p != nil && p.GPUBackend == "virgl" && !strings.Contains(strings.ToLower(v.WebGL.Renderer), "virgl") {
			state = "failed"
			evidence = "未观测到请求的 VirGL 渲染器：" + v.WebGL.Renderer
		}
		add("graphics-backend", "实际图形后端", state, evidence)
	} else {
		state := "passed"
		evidence := v.WebGL.Renderer
		if backend == "software" {
			state = "failed"
			evidence = "所选软件后端与实际渲染器不一致：" + evidence
		}
		markers := map[string]string{"metal": "metal", "d3d11": "direct3d11", "vulkan": "vulkan", "opengl": "opengl"}
		if marker := markers[backend]; marker != "" && !strings.Contains(strings.ToLower(v.WebGL.Renderer), marker) {
			state = "unknown"
			evidence = "驱动报告未能确认所选 API：" + evidence
		}
		if p != nil && p.GPUBackend == "virgl" && !strings.Contains(strings.ToLower(v.WebGL.Renderer), "virgl") {
			state = "failed"
			evidence = "未观测到请求的 VirGL 渲染器：" + evidence
		}
		add("graphics-backend", "实际图形后端", state, evidence)
	}
	if p != nil && p.Canvas == "blocked" && (v.Canvas.State == "passed" || v.Canvas.State == "failed") {
		add("canvas-render", "Canvas 渲染与读取", "failed", "已保存阻止 Canvas 读取，但实际文档仍可回读像素；请重新启动浏览器并检查组件。")
	} else if v.Canvas.State == "passed" {
		add("canvas-render", "Canvas 渲染与读取", "passed", "已完成已知颜色回读，字体样本校验值为 "+v.Canvas.Checksum+"；不要求不同设备必须产生不同值。")
	} else if p != nil && p.Canvas == "blocked" && v.Canvas.State == "blocked" {
		add("canvas-render", "Canvas 渲染与读取", "passed", "图像读取受限，与已保存选项一致。")
	} else if v.Canvas.State == "failed" {
		add("canvas-render", "Canvas 渲染与读取", "failed", "已知颜色回读不符合预期。")
	} else {
		add("canvas-render", "Canvas 渲染与读取", "unknown", "当前无法读取 Canvas 像素，未推断实际图像特征。")
	}
	if len(v.Audio.Labels) == 0 {
		add("browser-audio", "浏览器音频设备", "unknown", "文档未获设备标签权限；检测不会申请麦克风权限，也不会把空标签判为通过。")
	} else {
		add("browser-audio", "浏览器音频设备", "observed", strings.Join(v.Audio.Labels, "；"))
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

func evaluateHostAndAccountIsolation(hostHome, guestWorkspace string, machine *deviceSystemObservation, accounts claudeAccountList) []deviceCheckItem {
	var items []deviceCheckItem
	hostUser := ""
	if hostHome != "" {
		base := filepath.Base(filepath.Clean(hostHome))
		if base != "." && base != "/" && len(base) >= 2 {
			hostUser = base
		}
	}
	leakDetails := []string{}
	if hostUser != "" {
		if guestWorkspace != "" && (strings.Contains(guestWorkspace, "/Users/"+hostUser+"/") || strings.Contains(guestWorkspace, "/home/"+hostUser+"/") || strings.Contains(strings.ToLower(guestWorkspace), "/users/"+strings.ToLower(hostUser)+"/")) {
			leakDetails = append(leakDetails, "项目挂载路径包含宿主机用户名")
		}
		if machine != nil && strings.EqualFold(machine.Username, hostUser) {
			leakDetails = append(leakDetails, "客机系统账户名与宿主机相同")
		}
	}
	if guestWorkspace != "" && (strings.Contains(guestWorkspace, "/Cage/Projects/") || strings.Contains(guestWorkspace, `\Cage\Projects\`)) {
		leakDetails = append(leakDetails, "项目路径含 Cage 沙盒标识目录")
	}
	if machine != nil && len(machine.SandboxLeaks) > 0 {
		leakDetails = append(leakDetails, "客机暴露虚拟化特征："+strings.Join(machine.SandboxLeaks, ", "))
	}
	if len(leakDetails) > 0 {
		items = append(items, deviceCheckItem{"host-isolation", "宿主机身份与沙盒痕迹脱敏", "warning", strings.Join(leakDetails, "；")})
	} else if guestWorkspace != "" || machine != nil {
		items = append(items, deviceCheckItem{"host-isolation", "宿主机身份与沙盒痕迹脱敏", "passed", "未在客机工作路径或系统标识中发现宿主机用户名泄漏。"})
	}
	readyAccounts := 0
	exitNodes := map[string]int{}
	unbound := 0
	for _, a := range accounts.Accounts {
		if !a.Enabled || a.Status != "ready" {
			continue
		}
		readyAccounts++
		node := strings.TrimSpace(a.BoundExitNode)
		if node == "" {
			unbound++
		} else {
			exitNodes[node]++
		}
	}
	if readyAccounts >= 2 {
		sharedExit := unbound > 0
		for _, count := range exitNodes {
			if count > 1 {
				sharedExit = true
			}
		}
		if sharedExit {
			items = append(items, deviceCheckItem{"account-isolation", "多账号设备与出口防关联", "warning", "当前环境启用了多个 Claude 账号但共用同一客机硬件指纹或未绑定独立粘性出口节点，存在连坐风控风险。"})
		} else {
			items = append(items, deviceCheckItem{"account-isolation", "多账号设备与出口防关联", "warning", "已配置独立出口节点绑定，但同一客机仍共享底层系统环境；高价值账号建议一盒一号。"})
		}
	}
	return items
}

func (s *Server) deviceCheck(w http.ResponseWriter, r *http.Request) {
	if !s.hasTrustedView(r) {
		http.Error(w, "请在已信任的工作台中检测客机", http.StatusForbidden)
		return
	}
	var in struct {
		Target string `json:"target"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	if in.Target != "browser" && in.Target != "desktop" {
		http.Error(w, "检测对象无效", 400)
		return
	}
	if !s.vmRunning() {
		http.Error(w, "请先启动客机", 409)
		return
	}
	if !s.op.TryLock() {
		http.Error(w, "环境操作进行中，请稍后检测", 409)
		return
	}
	defer s.op.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	p, err := guestprofile.Load(s.profile)
	if err != nil {
		requestError(w, err)
		return
	}
	report := deviceCheckReport{Target: in.Target, CheckedAt: time.Now(), Checks: []deviceCheckItem{}}
	if s.windowsGuest == nil {
		probeScript := deviceSystemProbe
		if s.macosGuest != nil {
			probeScript = macOSDeviceSystemProbe
		}
		if data, e := s.guest(ctx, probeScript); e == nil {
			var machine deviceSystemObservation
			if json.Unmarshal(data, &machine) == nil && publicDeviceText(machine.Hostname, 255) && publicDeviceText(machine.Username, 64) && publicDeviceText(machine.Home, 128) && publicDeviceText(machine.AudioName, 120) && publicDeviceText(machine.AudioDescription, 128) {
				report.System = &machine
			}
		}
	}
	if report.System != nil && p != nil && s.macosGuest == nil && s.windowsGuest == nil {
		for _, item := range []struct{ id, title, observed, expected string }{{"hostname", "客机主机名", report.System.Hostname, p.Hostname}, {"username", "工作账户", report.System.Username, p.Username}, {"home", "工作主目录", report.System.Home, p.WorkHomePath()}, {"audio-model", "系统音频设备", report.System.AudioDescription, p.AudioDescription}} {
			state := "passed"
			if item.observed == "" {
				state = "unknown"
			} else if item.observed != item.expected && !(item.id == "hostname" && strings.EqualFold(item.observed, item.expected)) {
				state = "failed"
			}
			report.Checks = append(report.Checks, deviceCheckItem{item.id, item.title, state, "实际值：" + item.observed})
		}
	}
	hostHome, _ := os.UserHomeDir()
	activeWorkspace := ""
	rawWorkspace := s.workspace()
	if rawWorkspace != "" {
		activeWorkspace = s.cliWorkspace(rawWorkspace)
	}
	s.claudeAccounts.mu.Lock()
	accounts, _ := s.loadClaudeAccounts()
	s.claudeAccounts.mu.Unlock()
	report.Checks = append(report.Checks, evaluateHostAndAccountIsolation(hostHome, activeWorkspace, report.System, accounts)...)
	s.mu.Lock()
	loc := s.location
	s.mu.Unlock()
	if loc != nil && loc.ASN != "" {
		if provider, hosting := exitpolicy.ClassifyHostingASN(loc.ASN); hosting {
			report.Checks = append(report.Checks, deviceCheckItem{"exit-asn", "出口网络属性", "warning", fmt.Sprintf("当前出口属于数据中心/云厂商 ASN（%s · %s），容易引发跳盾与新号风控，建议使用独享静态住宅 IP。", loc.ASN, provider)})
		}
	}
	if rawWorkspace != "" && rawWorkspace != s.environmentDir() {
		if leaks := gitguard.ScanIdentityLeaks(ctx, rawWorkspace); len(leaks) > 0 {
			details := make([]string, 0, len(leaks))
			for _, leak := range leaks {
				details = append(details, leak.Detail)
			}
			report.Checks = append(report.Checks, deviceCheckItem{"git-identity", "项目 Git 身份防穿透", "warning", "当前项目的 .git/config 暴露了宿主机私人身份或凭据：" + strings.Join(details, "；")})
		}
	}
	if in.Target == "desktop" {
		state, err := s.deviceDesktopState(ctx)
		if err == nil {
			report.Application = state
			status := "unknown"
			evidence := "应用未运行，无法观测进程状态。"
			if state.Running {
				status = "observed"
				evidence = "已观测到 Claude Desktop 运行状态及版本 " + state.Version
			}
			report.Checks = append(report.Checks, deviceCheckItem{"desktop-process", "Claude Desktop 应用", status, evidence})
		}
		report.Checks = append(report.Checks, deviceCheckItem{"desktop-renderer", "Claude Desktop 内部渲染器", "unknown", "官方应用没有受支持的本地渲染自检接口；未读取登录资料、注入代码或开启调试端口，未用浏览器结果代替应用内观测。"})
	} else {
		cfg, e := loadConfig(s.configPath)
		if e != nil {
			requestError(w, e)
			return
		}
		var observation browserObservation
		s.mu.Lock()
		token := s.credentials.Token
		s.mu.Unlock()
		body, _ := json.Marshal(map[string]any{"timezone": cfg.Timezone, "network": false, "device": true})
		data, err := s.guestAPI(ctx, token, http.MethodPost, "/audit", body)
		if err == nil {
			err = json.Unmarshal(data, &observation)
		}
		if err != nil {
			report.Checks = append(report.Checks, deviceCheckItem{"browser-evidence", "浏览器观测", "unknown", "本地诊断文档未完成，请确认浏览器及客机组件可用后重测。"})
		} else {
			items, class := evaluateDevice(p, observation.Device)
			report.Checks = append(report.Checks, items...)
			report.RendererClass = class
			if observation.Device.valid() {
				report.Browser = observation.Device
			}
		}
	}
	jsonReply(w, report)
}

func (s *Server) deviceDesktopState(ctx context.Context) (*claudeDesktopState, error) {
	var state claudeDesktopState
	if s.windowsGuest != nil {
		err := s.windowsDesktopRequest(ctx, "status", nil, &state)
		return &state, err
	}
	if s.macosGuest != nil {
		data, err := s.guest(ctx, `app=/Applications/Claude.app; test -d /Applications/Claude/Claude.app && app=/Applications/Claude/Claude.app; test -d "$app" && printf 'installed\n'; /usr/bin/pgrep -x Claude >/dev/null && printf 'running\n'; /usr/bin/defaults read "$app/Contents/Info" CFBundleShortVersionString 2>/dev/null || true`)
		if err != nil {
			return nil, err
		}
		lines := strings.Fields(string(data))
		for _, line := range lines {
			if line == "installed" {
				state.Installed = true
			} else if line == "running" {
				state.Running = true
			} else if regexp.MustCompile(`^[0-9]+(?:\.[0-9]+){1,4}$`).MatchString(line) {
				state.Version = line
			}
		}
		return &state, nil
	}
	data, err := s.guestQuick(ctx, claudeDesktopSnapshot)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(data, &state) != nil {
		return nil, errors.New("应用状态无效")
	}
	return &state, nil
}
