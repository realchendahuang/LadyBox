package cage

import _ "embed"

//go:embed claude-desktop-install.sh
var claudeDesktopInstall string

//go:embed claude-desktop-session.sh
var claudeDesktopSession string

//go:embed claude-desktop-open.sh
var claudeDesktopOpen string

//go:embed claude-desktop-start.sh
var claudeDesktopStart string

//go:embed guest-open.sh
var guestOpen string

//go:embed browser-login.mjs
var browserLogin string

func guestOpenScript() string {
	return "sudo tee /usr/local/lib/browser-login.mjs >/dev/null <<'CAGE_BROWSER_LOGIN'\n" + browserLogin + "\nCAGE_BROWSER_LOGIN\n" +
		"sudo tee /usr/local/bin/ws-open >/dev/null <<'CAGE_OPEN_URL'\n" + guestOpen + "\nCAGE_OPEN_URL\nsudo chmod 0755 /usr/local/bin/ws-open\nsudo ln -sf /usr/local/bin/ws-open /usr/local/bin/xdg-open\n"
}

func ClaudeDesktopInstallScript() string {
	return ToolInstallPrelude() + claudeDesktopInstall + "\n" + ClaudeDesktopProvisionScript()
}

// Provisioning is independent of the browser and never restarts it. Desktop
// services are deliberately not enabled at boot: the user opens the app.
func ClaudeDesktopProvisionScript() string {
	return "set -euo pipefail\n" + clientRuntimeScript() + sharedClipboardScript() + nativeInputScript() + fileInputScript() + displayGovernorScript() +
		"sudo install -d -m 0755 /etc/workbench\n" +
		"sudo tee /usr/local/bin/ws-claude-session >/dev/null <<'WS_DESKTOP_SESSION'\n" + claudeDesktopSession + "\nWS_DESKTOP_SESSION\n" +
		"sudo tee /usr/local/bin/ws-cli-open >/dev/null <<'WS_DESKTOP_OPEN'\n" + claudeDesktopOpen + "\nWS_DESKTOP_OPEN\n" +
		"sudo tee /usr/local/bin/ws-claude-start >/dev/null <<'WS_DESKTOP_START'\n" + claudeDesktopStart + "\nWS_DESKTOP_START\n" +
		"sudo chmod 0755 /usr/local/bin/ws-claude-session /usr/local/bin/ws-cli-open /usr/local/bin/ws-claude-start\n" + guestOpenScript() + `
printf 'webuser ALL=(devuser) NOPASSWD: /usr/local/bin/ws-cli-open *\n' | sudo tee /etc/sudoers.d/ws-claude-desktop >/dev/null
sudo chmod 0440 /etc/sudoers.d/ws-claude-desktop
sudo python3 - <<'CAGE_DESKTOP_DOWNLOAD_CONFIG'
import json, os
from pathlib import Path
source = Path('/etc/workbench/browser-control.json')
if source.exists():
    with source.open() as config:
        workspace = json.load(config)['workspace']
    destination = Path('/etc/workbench/desktop-downloads.json')
    destination.write_text(json.dumps({'workspace': workspace}))
    os.chmod(destination, 0o644)
CAGE_DESKTOP_DOWNLOAD_CONFIG
sudo tee /etc/workbench/desktop-openbox.xml >/dev/null <<'WS_DESKTOP_WINDOWS'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<applications><application type="normal"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>
WS_DESKTOP_WINDOWS
sudo tee /etc/systemd/system/ws-claude-desktop.service >/dev/null <<'WS_DESKTOP_UNIT'
[Unit]
Description=Workspace desktop session
[Service]
Type=notify
NotifyAccess=all
User=devuser
WorkingDirectory=/home/devuser
Environment=HOME=/home/devuser
EnvironmentFile=/etc/workbench/environment
RuntimeDirectory=ws-desktop
RuntimeDirectoryMode=0700
ExecStart=/usr/local/bin/ws-log-run /usr/local/bin/ws-claude-session
LogNamespace=workbench
KillMode=control-group
TimeoutStartSec=45
TimeoutStopSec=20
WS_DESKTOP_UNIT
sudo systemctl daemon-reload
`
}
