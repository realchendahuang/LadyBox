# Publish browser assets while the web endpoint is stopped, so clients cannot
# mix old and new noVNC modules during an upgrade.
if systemctl is-active --quiet ws-webvnc; then
  sudo systemctl stop ws-webvnc
fi
if ! command -v Xtigervnc >/dev/null || ! command -v openbox >/dev/null || ! command -v xrandr >/dev/null || ! command -v xdotool >/dev/null || ! command -v ibus-daemon >/dev/null || ! /usr/bin/python3 -c 'import gi; gi.require_version("IBus", "1.0"); gi.require_version("Gtk", "3.0")' 2>/dev/null; then
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends tigervnc-standalone-server tigervnc-tools openbox x11-xserver-utils xdotool libgtk-3-0 ibus ibus-gtk3 gir1.2-ibus-1.0 gir1.2-gtk-3.0 python3-gi python3-xlib xsettingsd
fi
cage_novnc_root=/usr/share/novnc
sudo install -d -m 0755 /usr/local/share
sudo ln -sfn "$cage_novnc_root" /usr/local/share/ws-webvnc
sudo install -d -m 0755 /etc/workbench /usr/local/lib
# Apply privacy defaults via recommended policy so Chromium does not advertise
# Enterprise "Managed by your organization" state to web pages or chrome://management.
cage_browser_policy_base=/etc/chromium/policies
sudo rm -f "$cage_browser_policy_base/managed/password-vault.json"
sudo install -d -m 0755 "$cage_browser_policy_base/recommended"
cage_browser_policy_json='{"QuicAllowed":false,"WebRtcIPHandling":"disable_non_proxied_udp","BuiltInDnsClientEnabled":false,"MetricsReportingEnabled":false,"UrlKeyedAnonymizedDataCollectionEnabled":false,"FeedbackSurveysEnabled":false,"CloudReportingEnabled":false}'
printf '%s\n' "$cage_browser_policy_json" | sudo tee "$cage_browser_policy_base/recommended/browser-defaults.json" >/dev/null
sudo chmod 0644 "$cage_browser_policy_base/recommended/browser-defaults.json"
if command -v git >/dev/null 2>&1; then
  if ! git config --system --get-all safe.directory 2>/dev/null | grep -qxF '*'; then
    sudo git config --system --add safe.directory '*'
  fi
fi
sudo tee /etc/profile.d/workbench-env.sh >/dev/null <<'SCRIPT'
if [ -f /etc/workbench/environment ]; then
  set -a
  . /etc/workbench/environment
  set +a
fi
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY FTP_PROXY NO_PROXY CAGE_INSTALL_PROXY CAGE_APT_CONFIG NODE_USE_ENV_PROXY http_proxy https_proxy all_proxy ftp_proxy no_proxy
export BROWSER=/usr/local/bin/ws-open
export UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/uv}"
export PIP_CACHE_DIR="${PIP_CACHE_DIR:-$HOME/.cache/pip}"
export npm_config_cache="${npm_config_cache:-$HOME/.cache/npm}"
export PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}"
export YARN_CACHE_FOLDER="${YARN_CACHE_FOLDER:-$HOME/.cache/yarn}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/cargo-target}"
export GOCACHE="${GOCACHE:-$HOME/.cache/go-build}"
export GOMODCACHE="${GOMODCACHE:-$HOME/.cache/go-mod}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
SCRIPT
if ! grep -q '/etc/profile.d/workbench-env.sh' /etc/zsh/zshenv; then
  echo '. /etc/profile.d/workbench-env.sh' | sudo tee -a /etc/zsh/zshenv >/dev/null
fi
if [ -f /etc/bash.bashrc ] && ! grep -q '/etc/profile.d/workbench-env.sh' /etc/bash.bashrc; then
  echo '. /etc/profile.d/workbench-env.sh' | sudo tee -a /etc/bash.bashrc >/dev/null
fi
sudo tee /etc/systemd/system/ws-display.service >/dev/null <<'UNIT'
[Unit]
Description=Virtual browser display
Wants=ws-display-governor.service
[Service]
User=webuser
ExecStartPre=/usr/bin/rm -f /home/webuser/.vnc/display.sock
ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xtigervnc :77 -geometry 2880x1800 -depth 24 -rfbport 15900 -localhost -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared
LogNamespace=workbench
Restart=on-failure
UNIT
sudo tee /etc/workbench/openbox.xml >/dev/null <<'WINDOW_CONFIG'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>
WINDOW_CONFIG
sudo tee /etc/systemd/system/ws-window-manager.service >/dev/null <<'UNIT'
[Unit]
Description=Window geometry and focus (no desktop shell)
Requires=ws-display.service
After=ws-display.service
[Service]
User=webuser
Environment=DISPLAY=:77
ExecStart=/usr/local/bin/ws-log-run /usr/bin/openbox --config-file /etc/workbench/openbox.xml
LogNamespace=workbench
Restart=on-failure
UNIT
sudo tee /etc/systemd/system/ws-browser.service >/dev/null <<'UNIT'
[Unit]
Description=Persistent workspace browser
Requires=ws-display.service ws-window-manager.service
After=ws-display.service ws-window-manager.service
[Service]
User=webuser
Environment=DISPLAY=:77
EnvironmentFile=/etc/workbench/environment
ExecStart=/usr/local/bin/ws-log-run /usr/local/bin/ws-input-session /usr/bin/node /usr/local/lib/ws-browser-agent.mjs
LogNamespace=workbench
# Let the controller close Chromium and flush its tabs and profile before
# systemd terminates any remaining child processes.
KillMode=mixed
Restart=on-failure
RestartSec=2
UNIT
# Starts, restarts and stops with the display it paces. The display only
# wants it: a guest without python3-xlib keeps its full refresh rate.
sudo tee /etc/systemd/system/ws-display-governor.service >/dev/null <<'UNIT'
[Unit]
Description=Browser display pacing
PartOf=ws-display.service
After=ws-display.service
[Service]
User=webuser
Environment=DISPLAY=:77
# The browser controller reports here the scrolling it delivers to a page.
Environment=WS_DISPLAY_ACTIVITY=/home/webuser/.cache/ws-display/activity.sock
ExecStart=/usr/local/bin/ws-log-run /usr/local/bin/ws-display-governor
LogNamespace=workbench
Restart=on-failure
RestartSec=5
UNIT
sudo tee /etc/systemd/system/ws-webvnc.service >/dev/null <<'UNIT'
[Unit]
Description=Browser web access
Requires=ws-display.service
After=ws-display.service
[Service]
User=webuser
ExecStart=/usr/local/bin/ws-log-run /usr/bin/websockify --web=/usr/local/share/ws-webvnc 127.0.0.1:16080 127.0.0.1:15900
LogNamespace=workbench
Restart=on-failure
UNIT
sudo systemctl daemon-reload

if ! grep -q 'WORKBENCH_PROMPT' /home/devuser/.bashrc; then
  sudo tee -a /home/devuser/.bashrc >/dev/null <<'PROMPT'
# WORKBENCH_PROMPT
if [ "${WORKBENCH_TERMINAL:-}" = 1 ]; then
  PS1='\[\e[32m\]\u\[\e[0m\]:\[\e[34m\]\W\[\e[0m\]\$ '
fi
PROMPT
fi
