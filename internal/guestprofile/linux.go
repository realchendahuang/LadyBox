package guestprofile

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// Linux renders Cage-owned provisioning/control templates, never user commands.
// Service names and clipboard role names deliberately stay stable: only OS
// accounts, home directories and the chosen public device preferences change.
func (p *Profile) Linux(script string) string {
	if p == nil {
		return script
	}
	script = linuxHomePaths.ReplaceAllStringFunc(script, func(path string) string {
		m := linuxHomePaths.FindStringSubmatch(path)
		home := p.WorkHomePath()
		if m[1] == "webuser" {
			home = p.BrowserHomePath()
		}
		return home + m[2]
	})
	for _, rule := range linuxAccountRules {
		name := p.Username
		if rule.browser {
			name = p.BrowserUsername
		}
		script = rule.pattern.ReplaceAllString(script, rule.prefix+name+"${1}")
	}
	script = strings.NewReplacer("webuser ALL=", p.BrowserUsername+" ALL=", "devuser ALL=", p.Username+" ALL=").Replace(script)
	script = strings.ReplaceAll(script, "useradd --create-home --shell /bin/bash "+p.BrowserUsername, "useradd --create-home --home-dir "+p.BrowserHomePath()+" --shell /bin/bash "+p.BrowserUsername)
	// Clipboard messages carry stable roles, not operating-system usernames.
	roles := fmt.Sprintf("{'devuser': '%s', 'webuser': '%s'}", p.Username, p.BrowserUsername)
	for _, v := range []string{"user", "sys.argv[2]"} {
		script = strings.ReplaceAll(script, "pwd.getpwnam("+v+")", "pwd.getpwnam("+roles+".get("+v+", "+v+"))")
	}
	script = strings.ReplaceAll(script, "ws_audio_out", p.AudioName)
	audioDescription := `sink_properties="device.description='` + p.AudioDescription + `'"`
	script = strings.ReplaceAll(script, `sink_properties="device.description='Built-in Audio Analog Stereo'"`, audioDescription)
	script = strings.ReplaceAll(script, "sink_properties=device.description=Audio", audioDescription)
	script = strings.ReplaceAll(script, "/run/user/webuser-audio", "/run/ws-audio")
	script = strings.ReplaceAll(script, "2880x1800", fmt.Sprintf("%dx%d", p.DisplayWidth, p.DisplayHeight))
	script = strings.ReplaceAll(script, "-geometry 1440x900 ", fmt.Sprintf("-geometry %dx%d ", p.DisplayWidth, p.DisplayHeight))
	script = strings.ReplaceAll(script, "--window-size=1440,900", fmt.Sprintf("--window-size=%d,%d", p.BrowserWidth, p.BrowserHeight))
	if p.GPUBackend == "virgl" {
		script = strings.ReplaceAll(script, "/usr/bin/Xkasmvnc :77 -geometry ", "/usr/bin/Xkasmvnc :77 -hw3d -drinode /dev/dri/renderD128 -geometry ")
		script = strings.ReplaceAll(script, `Xkasmvnc "$DISPLAY" -geometry `, `Xkasmvnc "$DISPLAY" -hw3d -drinode /dev/dri/renderD128 -geometry `)
		// Dependencies and both accounts must exist before checking DRI3.
		marker := "# Apply privacy defaults via recommended policy so Chromium does not advertise"
		if !strings.Contains(script, "# CAGE_VIRGL_SETUP") {
			script = strings.Replace(script, marker, p.virGLSetup()+"\n"+marker, 1)
		}
	}
	manifestName, _ := json.Marshal(p.ExtensionName)
	script = strings.ReplaceAll(script, `"name": "Browser Workspace Panes"`, `"name": `+string(manifestName))
	// The unpacked extension ID is derived from its path. Give each new
	// environment a saved path as well as a configurable display name.
	script = strings.NewReplacer(
		"/usr/local/lib/ws-panes", "/usr/local/lib/browser-panes-"+p.ExtensionSuffix,
		"/var/snap/chromium/common/workbench-extension", "/var/snap/chromium/common/browser-panes-"+p.ExtensionSuffix,
	).Replace(script)
	flags := p.GraphicsFlags()
	// Never pass --disable-3d-apis, --disable-webgl, or --disable-reading-from-canvas:
	// disabling WebGL or Canvas readback is a high-entropy automation/sandbox signal
	// flagged immediately by Cloudflare / Stripe anti-bot engines.
	for _, flag := range flags {
		if strings.Contains(script, fmt.Sprintf("%q", flag)) {
			continue
		}
		script = strings.ReplaceAll(script, `"--no-first-run",`, `"--no-first-run", `+fmt.Sprintf("%q", flag)+",")
	}
	return script
}

func (p *Profile) virGLSetup() string {
	return `# CAGE_VIRGL_SETUP
cage_vnc_help=$(/usr/bin/Xkasmvnc -help 2>&1 || true)
if ! printf '%s' "$cage_vnc_help" | grep -qi drinode; then
  echo 'This guest needs KasmVNC with DRI3 drinode support; select a newer Linux image.' >&2
  exit 1
fi
test -c /dev/dri/renderD128 || { echo 'VirGL render node is unavailable in this guest.' >&2; exit 1; }
sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends libgl1-mesa-dri libegl1 mesa-vulkan-drivers
cage_render_group=$(stat -c %G /dev/dri/renderD128)
getent group "$cage_render_group" >/dev/null
sudo usermod -a -G "$cage_render_group" ` + p.Username + `
sudo usermod -a -G "$cage_render_group" ` + p.BrowserUsername + `
sudo -u ` + p.BrowserUsername + ` test -r /dev/dri/renderD128
sudo -u ` + p.BrowserUsername + ` test -w /dev/dri/renderD128
`
}

var linuxHomePaths = regexp.MustCompile(`/home/(webuser|devuser)([/\s"']|$)`)

type accountRule struct {
	pattern *regexp.Regexp
	prefix  string
	browser bool
}

var linuxAccountRules = func() []accountRule {
	var rules []accountRule
	for _, old := range []string{"webuser", "devuser"} {
		for _, prefix := range []string{"User=", "Group=", "-u ", `"-u", "`, "-o ", "-g ", "chown ", ":", "id ", "id -u ", "enable-linger ", "--shell /bin/bash ", "-G ws-audio ", "ALL=(", "getpwnam('", "getgrnam('", `getpwnam("`, `getgrnam("`, "= "} {
			rules = append(rules, accountRule{regexp.MustCompile(regexp.QuoteMeta(prefix+old) + `([^A-Za-z0-9_-]|$)`), prefix, old == "webuser"})
		}
	}
	return rules
}()

func (p *Profile) WorkUser() string {
	if p == nil {
		return "devuser"
	}
	return p.Username
}
func (p *Profile) BrowserUser() string {
	if p == nil {
		return "webuser"
	}
	return p.BrowserUsername
}
