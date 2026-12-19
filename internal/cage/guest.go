package cage

import (
	"al.essio.dev/pkg/shellescape"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/version"
)

//go:embed guest-setup.sh
var guestDependencies string

//go:embed guest-services.sh
var guestServices string

//go:embed guest-wait-services.py
var guestWaitServices string

//go:embed claude-account.py
var claudeAccountHelper string

//go:embed ws-account-ns.py
var accountNamespaceHelper string

//go:embed ws-secure-browser.py
var secureBrowserHelper string

//go:embed client_runtime.py
var ClientRuntimeHelper string

func clientRuntimeScript() string {
	return "sudo tee /usr/local/bin/client_runtime.py >/dev/null <<'CLIENT_RUNTIME'\n" + ClientRuntimeHelper + "\nCLIENT_RUNTIME\nsudo chmod 0644 /usr/local/bin/client_runtime.py\n"
}

func claudeAccountScript() string {
	return clientRuntimeScript() +
		"sudo install -d -m 0755 /usr/local/libexec\n" +
		"sudo tee /usr/local/libexec/ws-account-ns >/dev/null <<'WS_ACCOUNT_NS_SCRIPT'\n" + accountNamespaceHelper + "\nWS_ACCOUNT_NS_SCRIPT\n" +
		"sudo chown root:root /usr/local/libexec/ws-account-ns\nsudo chmod 0755 /usr/local/libexec/ws-account-ns\n" +
		"printf '%s ALL=(root) NOPASSWD: SETENV: /usr/local/libexec/ws-account-ns *\\n' \"$(id -un)\" | sudo tee /etc/sudoers.d/ws-account-ns >/dev/null\n" +
		"sudo chmod 0440 /etc/sudoers.d/ws-account-ns\n" +
		"sudo tee /usr/local/bin/ws-cli-account >/dev/null <<'WS_CLI_ACCOUNT_SCRIPT'\n" + claudeAccountHelper + "\nWS_CLI_ACCOUNT_SCRIPT\nsudo chmod 0755 /usr/local/bin/ws-cli-account\n" +
		`sudo install -d -m 0755 /usr/local/lib/ws-cli-bin
sudo tee /usr/local/lib/ws-cli-bin/claude >/dev/null <<'WS_CLI_SHIM_SCRIPT'
#!/bin/sh
exec /usr/local/bin/ws-cli-account run "$WS_CLI_ACCOUNT_ID" "$@"
WS_CLI_SHIM_SCRIPT
sudo chmod 0755 /usr/local/lib/ws-cli-bin/claude
`
}

//go:embed guest-memory.sh
var guestMemory string

//go:embed browser-agent.mjs
var browserAgent string

//go:embed browser-input.mjs
var browserInput string

//go:embed browser-visibility.mjs
var browserVisibility string

//go:embed browser-wheel.mjs
var browserWheel string

//go:embed display-density.mjs
var displayDensity string

//go:embed vnc-passwd.py
var vncPasswd string

//go:embed browser-private.mjs
var browserPrivate string

//go:embed browser-cookies.mjs
var browserCookies string

//go:embed browser-extensions.mjs
var browserExtensions string

//go:embed browser-extension-archive.py
var browserExtensionArchive string

//go:embed browser-clipboard.mjs
var browserClipboard string

//go:embed split-extension/manifest.json
var splitManifest string

//go:embed split-extension/control.html
var splitPage string

//go:embed split-extension/settings.html
var browserSettingsPage string

//go:embed split-extension/control.js
var splitControl string

func splitExtensionScript() string {
	return "split_directory=/usr/local/lib/ws-panes\nsudo install -d -m 0755 \"$split_directory\"\n" +
		"sudo tee \"$split_directory\"/manifest.json >/dev/null <<'CAGE_MANIFEST'\n" + splitManifest + "\nCAGE_MANIFEST\n" +
		"sudo tee \"$split_directory\"/control.html >/dev/null <<'CAGE_HTML'\n" + splitPage + "\nCAGE_HTML\n" +
		"sudo tee \"$split_directory\"/settings.html >/dev/null <<'CAGE_SETTINGS_HTML'\n" + browserSettingsPage + "\nCAGE_SETTINGS_HTML\n" +
		"sudo tee \"$split_directory\"/control.js >/dev/null <<'CAGE_CONTROL'\n" + splitControl + "\nCAGE_CONTROL\n"
}

func browserClipboardScript() string {
	return sharedClipboardScript() + "sudo tee /usr/local/lib/browser-clipboard.mjs >/dev/null <<'CAGE_BROWSER_CLIPBOARD'\n" + browserClipboard + "\nCAGE_BROWSER_CLIPBOARD\n"
}

//go:embed browser-audit.mjs
var browserAudit string

//go:embed device-observation.mjs
var deviceObservation string

func deviceObservationScript() string {
	return "sudo tee /usr/local/lib/device-observation.mjs >/dev/null <<'CAGE_DEVICE_OBSERVATION'\n" + deviceObservation + "\nCAGE_DEVICE_OBSERVATION\n"
}

//go:embed browser-downloads.mjs
var browserDownloads string

//go:embed browser-uploads.mjs
var browserUploads string

//go:embed save-download.py
var saveDownload string

//go:embed image-input.py
var imageInput string

//go:embed desktop-files.py
var desktopFiles string

// DesktopFileReceiver shares the same bounded attachment writer with native
// guests. Its --save-file mode uses only Python's standard library.
func DesktopFileReceiver() string { return desktopFiles }

//go:embed desktop-downloads.py
var desktopDownloads string

func fileInputScript() string {
	return "\nsudo tee /usr/local/bin/ws-desktop-files >/dev/null <<'CAGE_DESKTOP_FILES'\n" + desktopFiles + "\nCAGE_DESKTOP_FILES\nsudo chmod 0755 /usr/local/bin/ws-desktop-files\n" +
		"sudo tee /usr/local/lib/ws-desktop-downloads.py >/dev/null <<'CAGE_DESKTOP_DOWNLOADS'\n" + desktopDownloads + "\nCAGE_DESKTOP_DOWNLOADS\n" +
		"sudo tee /usr/local/bin/ws-save-download >/dev/null <<'CAGE_DESKTOP_DOWNLOAD_COPY'\n" + saveDownload + "\nCAGE_DESKTOP_DOWNLOAD_COPY\nsudo chmod 0755 /usr/local/bin/ws-save-download\n"
}

func imageInputScript() string {
	return fileInputScript() + "\nsudo tee /usr/local/bin/ws-image-input >/dev/null <<'CAGE_IMAGE_INPUT'\n" + imageInput + "\nCAGE_IMAGE_INPUT\nsudo chmod 0755 /usr/local/bin/ws-image-input\n"
}

//go:embed guest-open.sh
var guestOpen string

//go:embed browser-login.mjs
var browserLogin string

func guestOpenScript() string {
	return "sudo tee /usr/local/lib/browser-login.mjs >/dev/null <<'CAGE_BROWSER_LOGIN'\n" + browserLogin + "\nCAGE_BROWSER_LOGIN\n" +
		"sudo tee /usr/local/bin/ws-open >/dev/null <<'CAGE_OPEN_URL'\n" + guestOpen + "\nCAGE_OPEN_URL\nsudo chmod 0755 /usr/local/bin/ws-open\nsudo ln -sf /usr/local/bin/ws-open /usr/local/bin/xdg-open\n"
}

func secureBrowserScript() string {
	return "sudo install -d -m 0755 /usr/local/libexec /usr/local/lib\n" +
		"sudo tee /usr/local/libexec/ws-secure-browser >/dev/null <<'WS_SECURE_BROWSER_SCRIPT'\n" + secureBrowserHelper + "\nWS_SECURE_BROWSER_SCRIPT\n" +
		"sudo chown root:root /usr/local/libexec/ws-secure-browser\nsudo chmod 0755 /usr/local/libexec/ws-secure-browser\n" +
		"sudo tee /usr/local/lib/ws-install-secure-browser.sh >/dev/null <<'WS_INSTALL_SECURE_BROWSER'\n#!/usr/bin/env bash\nset -euo pipefail\n" + toolInstallFunctions() + "\ncage_install_secure_browser\nWS_INSTALL_SECURE_BROWSER\n" +
		"sudo chown root:root /usr/local/lib/ws-install-secure-browser.sh\nsudo chmod 0755 /usr/local/lib/ws-install-secure-browser.sh\n" +
		`cage_sb_user="$(id -un)"
printf '%s ALL=(root) NOPASSWD: /usr/local/libexec/ws-secure-browser status, /usr/local/libexec/ws-secure-browser ensure-installed, /usr/local/libexec/ws-secure-browser open, /usr/local/libexec/ws-secure-browser open *, /usr/local/libexec/ws-secure-browser resize *, /usr/local/libexec/ws-secure-browser close, /usr/local/libexec/ws-secure-browser close *, /usr/local/libexec/ws-secure-browser cleanup-account *\n' "$cage_sb_user" | sudo tee /etc/sudoers.d/ws-secure-browser >/dev/null
sudo chmod 0440 /etc/sudoers.d/ws-secure-browser
`
}

func browserServices() string {
	return deviceObservationScript() +
		secureBrowserScript() +
		"sudo tee /usr/local/lib/ws-vnc-passwd.py >/dev/null <<'CAGE_VNC_PASSWD'\n" + vncPasswd + "\nCAGE_VNC_PASSWD\n" +
		"sudo tee /usr/local/lib/ws-wait-services.py >/dev/null <<'CAGE_WAIT_SERVICES'\n" + guestWaitServices + "\nCAGE_WAIT_SERVICES\n" +
		toolInstallFunctions() + "\n" +
		"sudo tee /usr/local/lib/browser-visibility.mjs >/dev/null <<'CAGE_BROWSER_VISIBILITY'\n" + browserVisibility + "\nCAGE_BROWSER_VISIBILITY\n" +
		"sudo tee /usr/local/lib/browser-input.mjs >/dev/null <<'CAGE_BROWSER_INPUT'\n" + browserInput + "\nCAGE_BROWSER_INPUT\n" +
		"sudo tee /usr/local/lib/browser-wheel.mjs >/dev/null <<'CAGE_BROWSER_WHEEL'\n" + browserWheel + "\nCAGE_BROWSER_WHEEL\n" +
		"sudo tee /usr/local/lib/display-density.mjs >/dev/null <<'CAGE_DISPLAY_DENSITY'\n" + displayDensity + "\nCAGE_DISPLAY_DENSITY\n" +
		"sudo tee /usr/local/lib/browser-extensions.mjs >/dev/null <<'CAGE_BROWSER_EXTENSIONS'\n" + browserExtensions + "\nCAGE_BROWSER_EXTENSIONS\n" +
		"\nsudo tee /usr/local/lib/browser-extension-archive.py >/dev/null <<'CAGE_EXTENSION_ARCHIVE'\n" + browserExtensionArchive + "\nCAGE_EXTENSION_ARCHIVE\n" +
		"\nsudo tee /usr/local/lib/browser-private.mjs >/dev/null <<'CAGE_BROWSER_PRIVATE'\n" + browserPrivate + "\nCAGE_BROWSER_PRIVATE\n" +
		"\nsudo tee /usr/local/lib/browser-cookies.mjs >/dev/null <<'CAGE_BROWSER_COOKIES'\n" + browserCookies + "\nCAGE_BROWSER_COOKIES\n" +
		guestMemory + "\n" + guestDiagnostics() + guestOpenScript() + splitExtensionScript() + browserClipboardScript() + imageInputScript() +
		"\nsudo tee /usr/local/lib/browser-uploads.mjs >/dev/null <<'CAGE_BROWSER_UPLOADS'\n" + browserUploads + "\nCAGE_BROWSER_UPLOADS\n" +
		guestServices +
		"\nsudo tee /usr/local/lib/browser-downloads.mjs >/dev/null <<'CAGE_BROWSER_DOWNLOADS'\n" + browserDownloads + "\nCAGE_BROWSER_DOWNLOADS\n" +
		"\nsudo tee /usr/local/lib/browser-audit.mjs >/dev/null <<'CAGE_BROWSER_AUDIT'\n" + browserAudit + "\nCAGE_BROWSER_AUDIT\n" +
		"\nsudo tee /usr/local/lib/ws-browser-agent.mjs >/dev/null <<'CAGE_BROWSER_AGENT'\n" + browserAgent + "\nCAGE_BROWSER_AGENT\n" +
		"sudo tee /usr/local/bin/ws-save-download >/dev/null <<'CAGE_DOWNLOAD_HELPER'\n" + saveDownload + "\nCAGE_DOWNLOAD_HELPER\nsudo chmod 0755 /usr/local/bin/ws-save-download\nprintf 'webuser ALL=(root) NOPASSWD: /usr/local/bin/ws-save-download *\\n' | sudo tee /etc/sudoers.d/ws-download >/dev/null\nsudo chmod 0440 /etc/sudoers.d/ws-download\n" +
		ideServices()
}

var GuestSetup = APTBootstrapScript + "\n" + guestDependencies + "\n" + browserServices()

//go:embed guest-start.sh
var guestStart string

//go:embed guest-env.sh
var guestEnv string

//go:embed tool-versions.env
var toolVersions string

//go:embed tool-download.py
var toolDownload string

//go:embed guest-tools.sh
var guestTools string

//go:embed debian-mirrors.sh
var DebianMirrorsScript string

//go:embed apt-bootstrap.sh
var aptBootstrap string

// APTBootstrapScript preserves the temporary maintenance proxy through sudo.
var APTBootstrapScript = "set -e\nsudo env APT_CONFIG=\"${CAGE_APT_CONFIG:-/dev/null}\" sh -se <<'CAGE_APT_BOOTSTRAP'\n" + aptBootstrap + "\nCAGE_APT_BOOTSTRAP\n"

// DebianPrepareScript runs during Cage setup and covers previously created guests.
var DebianPrepareScript = "#!/bin/sh\n" + APTBootstrapScript + "\n" + DebianMirrorsScript

//go:embed chromium-download.py
var chromiumDownload string

func toolInstallFunctions() string {
	return toolVersions + `
cage_curl_download() {
  python3 - "$@" <<'CAGE_DOWNLOAD_IDLE'
` + toolDownload + `
CAGE_DOWNLOAD_IDLE
}
` + guestTools + "\n"
}

func ToolInstallPrelude() string {
	return toolInstallFunctions() + `
cage_cache_chromium() {
  local status=0
  sudo env APT_CONFIG="${CAGE_APT_CONFIG:-}" CAGE_SETUP_PROGRESS="${CAGE_SETUP_PROGRESS:-}" /usr/bin/python3 -I - "$@" <<'CAGE_CHROMIUM_DOWNLOAD' || status=$?
` + chromiumDownload + `
CAGE_CHROMIUM_DOWNLOAD
  if (( status >= 128 )); then return "$status"; fi
  if (( status != 0 )); then echo 'Chromium mirror prefetch unavailable; continuing with APT.' >&2; fi
}
cage_install_chromium() {
  if [ -x /opt/google/chrome/google-chrome ] && [ -x /usr/bin/google-chrome-stable ]; then
    if [ ! -e /usr/bin/chromium ]; then
      sudo ln -sf /usr/bin/google-chrome-stable /usr/bin/chromium
    fi
    return 0
  fi
  cage_cache_chromium --no-install-recommends chromium chromium-l10n
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends chromium chromium-l10n </dev/null
}
`
}

func RequiredToolVersions() map[string]string {
	result := map[string]string{
		"chromium": "Debian security repository",
		"claude":   "官方最新版（下载时解析）",
	}
	for _, line := range strings.Split(toolVersions, "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch key {
		case "CAGE_MISE_VERSION":
			result["mise"] = value
		case "CAGE_GH_VERSION":
			result["gh"] = value
		case "CAGE_CODE_SERVER_VERSION":
			result["code-server"] = value
		case "CAGE_CLAUDE_EXT_VERSION":
			result["claude-ext"] = value
		case "CAGE_CLAUDE_CODE_VERSION":
			if strings.TrimSpace(value) != "" {
				result["claude"] = ">= " + strings.TrimSpace(value)
			}
		}
	}
	return result
}

func ToolsUpdateScript() string {
	return "set -euo pipefail\nexport PATH=\"$HOME/.local/bin:$PATH\"\n" + `
sudo env DEBIAN_FRONTEND=noninteractive dpkg --configure -a </dev/null
` + APTBootstrapScript + ToolInstallPrelude() + `
sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get update </dev/null
cage_install_chromium
cage_install_tool kasmvnc
sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends xsettingsd </dev/null || echo 'xsettingsd is unavailable; displays keep their configured density.' >&2
cage_install_tool mise
cage_install_tool gh
cage_install_tool claude
cage_install_tool code-server
cage_install_tool claude-ext
printf 'LadyBox tool packages are ready; applying browser components.\n'
`
}

func (c Config) EnvironmentScript() string {
	const rawUpdateLocale = `sudo update-locale "LANG=$CAGE_LOCALE" "LC_ALL=$CAGE_LOCALE"`
	const guardedUpdateLocale = `if [ ! -r /etc/default/locale ] || { ! grep -Fxq -- "LANG=$CAGE_LOCALE" /etc/default/locale 2>/dev/null && ! grep -Fxq -- "LANG=\"$CAGE_LOCALE\"" /etc/default/locale 2>/dev/null; } || { ! grep -Fxq -- "LC_ALL=$CAGE_LOCALE" /etc/default/locale 2>/dev/null && ! grep -Fxq -- "LC_ALL=\"$CAGE_LOCALE\"" /etc/default/locale 2>/dev/null; }; then
  sudo update-locale "LANG=$CAGE_LOCALE" "LC_ALL=$CAGE_LOCALE"
fi`
	envBody := strings.Replace(guestEnv, rawUpdateLocale, guardedUpdateLocale, 1)
	return fmt.Sprintf("export CAGE_TZ=%s\nexport CAGE_LOCALE=%s\nexport WS_LANGUAGE=%s\n", shellescape.Quote(c.Timezone), shellescape.Quote(c.Locale), shellescape.Quote(c.BrowserLanguage)) + envBody
}

func (c Config) StartScript() string {
	profileSnippet := "cage_profile_changed=0\nif [ -e /etc/workbench/profile.json ]; then\n  sudo rm -f /etc/workbench/profile.json\n  cage_profile_changed=1\nfi\n"
	if c.GuestProfile != nil {
		if raw, err := c.GuestProfile.RuntimeJSON(); err == nil && len(raw) > 0 {
			profileSnippet = "cage_profile_changed=0\nsudo install -d -m 0755 /etc/workbench\n" +
				"cage_profile_tmp=\"$(mktemp)\"\n" +
				"cat >\"$cage_profile_tmp\" <<'CAGE_RUNTIME_PROFILE'\n" +
				string(raw) + "\nCAGE_RUNTIME_PROFILE\n" +
				"if ! cmp -s \"$cage_profile_tmp\" /etc/workbench/profile.json 2>/dev/null; then\n" +
				"  sudo install -m 0644 \"$cage_profile_tmp\" /etc/workbench/profile.json\n" +
				"  cage_profile_changed=1\n" +
				"fi\n" +
				"rm -f \"$cage_profile_tmp\"\n"
		}
	}
	req := RequiredGuestManifest()
	precheck := fmt.Sprintf(`set -euo pipefail
cage_components_current=0
if [ -r /etc/workbench/components.json ] && \
   grep -Fq %s /etc/workbench/components.json 2>/dev/null && \
   grep -Fq '"protocol":1' /etc/workbench/components.json 2>/dev/null && \
   ( [ "${CAGE_HEADLESS_VM:-0}" = "1" ] || ( [ -x /usr/bin/chromium ] && command -v Xkasmvnc >/dev/null 2>&1 && command -v openbox >/dev/null 2>&1 ) ) && \
   [ -x /usr/local/libexec/ws-account-ns ] && \
   [ -x /usr/local/libexec/ws-secure-browser ] && \
   [ -f /usr/local/lib/ws-browser-agent.mjs ] && \
   [ -f /usr/local/lib/ws-wait-services.py ]; then
  cage_components_current=1
fi
`, shellescape.Quote(`"revision":"`+req.Revision+`"`))
	startBody := c.EnvironmentScript() + "\n" + profileSnippet +
		"if [ \"${cage_components_current:-0}\" != \"1\" ] || [ \"${cage_profile_changed:-0}\" = \"1\" ]; then\n" +
		componentProvisionScript() + "\nfi\n" + guestStart
	return c.GuestProfile.Linux(precheck + markGuestStart(startBody))
}

func (c Config) SetupScript() string { return c.GuestProfile.Linux(GuestSetup) }

func componentProvisionScript() string {
	return APTBootstrapScript + "\n" + claudeAccountScript() + browserServices()
}

func componentStartScript() string {
	return componentProvisionScript() + "\n" + guestStart
}

func markGuestStart(body string) string {
	manifest, _ := json.Marshal(RequiredGuestManifest())
	return "set -euo pipefail\nsudo rm -f /etc/workbench/components.json\n(\n" + body + "\n)\nsudo python3 - <<'CAGE_COMPONENT_MANIFEST'\nfrom pathlib import Path\nimport os,tempfile\np=Path('/etc/workbench/components.json')\nfd,name=tempfile.mkstemp(prefix='.components-',dir=p.parent)\nwith os.fdopen(fd,'w') as f:\n f.write(" + fmt.Sprintf("%q", string(manifest)) + ")\n f.flush();os.fsync(f.fileno())\nos.chmod(name,0o644)\nos.replace(name,p)\nCAGE_COMPONENT_MANIFEST\n"
}

type GuestManifest struct {
	Protocol   int    `json:"protocol"`
	Revision   string `json:"revision"`
	AppVersion string `json:"app_version"`
}

var guestRevision = sync.OnceValue(func() string {
	payload := strings.Join([]string{"cage-guest-protocol-1", guestDependencies, guestEnv, componentStartScript(), ToolInstallPrelude()}, "\x00")
	return fmt.Sprintf("%x", sha256.Sum256([]byte(payload)))
})

func RequiredGuestManifest() GuestManifest {
	return GuestManifest{Protocol: 1, Revision: guestRevision(), AppVersion: version.Version}
}

func (m GuestManifest) Current() bool {
	required := RequiredGuestManifest()
	return m.Protocol == required.Protocol && m.Revision == required.Revision
}

func guestDiagnostics() string {
	return "sudo tee /usr/local/bin/ws-log-run >/dev/null <<'CAGE_LOG_RUN'\n" + diagnostics.GuestRunner() + "\nCAGE_LOG_RUN\nsudo chmod 0755 /usr/local/bin/ws-log-run\n" + `sudo install -d -m 0755 /etc/systemd/journald@workbench.conf.d
cage_jwb_tmp="$(mktemp)"
cat >"$cage_jwb_tmp" <<'CAGE_JOURNAL'
[Journal]
Storage=persistent
SystemMaxUse=10M
SystemMaxFileSize=1M
RuntimeMaxUse=10M
RuntimeMaxFileSize=1M
MaxRetentionSec=14day
MaxFileSec=1day
RateLimitIntervalSec=30s
RateLimitBurst=200
CAGE_JOURNAL
if ! cmp -s "$cage_jwb_tmp" /etc/systemd/journald@workbench.conf.d/limits.conf 2>/dev/null; then
  sudo install -m 0644 "$cage_jwb_tmp" /etc/systemd/journald@workbench.conf.d/limits.conf
  sudo systemctl try-restart systemd-journald@workbench.service 2>/dev/null || true
fi
rm -f "$cage_jwb_tmp"
`
}
