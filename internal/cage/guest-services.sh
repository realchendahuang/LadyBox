# shellcheck shell=bash
cage_units_changed=0
cage_install_if_changed() {
  local mode="$1" dst="$2" tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  if ! cmp -s "$tmp" "$dst" 2>/dev/null; then
    sudo install -d -m 0755 "$(dirname "$dst")"
    sudo install -m "$mode" "$tmp" "$dst"
    rm -f "$tmp"
    return 0
  fi
  rm -f "$tmp"
  return 1
}

# Clean up legacy display governor, standalone websockify, X11 IME artifacts, and
# duplicate ws-memory.service (unified under zstd ws-zram.service) when upgrading.
for cage_legacy_unit in ws-webvnc.service ws-display-governor.service ws-memory.service; do
  if [ -e "/etc/systemd/system/$cage_legacy_unit" ] || [ -L "/etc/systemd/system/$cage_legacy_unit" ]; then
    sudo systemctl disable --now "$cage_legacy_unit" 2>/dev/null || true
    sudo rm -f "/etc/systemd/system/$cage_legacy_unit" "/etc/systemd/system/multi-user.target.wants/$cage_legacy_unit"
    cage_units_changed=1
  fi
done
sudo rm -rf /usr/local/bin/ws-display-governor /usr/local/bin/ws-native-input /usr/local/bin/ws-input-session \
  /usr/local/lib/native-input.mjs /etc/sudoers.d/ws-input /usr/local/share/ws-webvnc /usr/local/bin/ws-memory-start

# Reclaim any idle legacy /dev/zram[1-9]* created by old ws-memory-start so ws-zram.service owns /dev/zram0.
if ! { command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; }; then
  for cage_legacy_zram in /dev/zram[1-9]*; do
    [ -b "$cage_legacy_zram" ] || continue
    if awk -v dev="$cage_legacy_zram" 'NR > 1 && $1 == dev { exit ($4 == 0 ? 0 : 1) } END { exit 1 }' /proc/swaps 2>/dev/null; then
      sudo swapoff "$cage_legacy_zram" 2>/dev/null || true
    fi
    if ! awk -v dev="$cage_legacy_zram" 'NR > 1 && $1 == dev { found = 1 } END { exit !found }' /proc/swaps 2>/dev/null; then
      cage_zram_num="${cage_legacy_zram#/dev/zram}"
      if [ -w /sys/class/zram-control/hot_remove ]; then
        printf '%s\n' "$cage_zram_num" | sudo tee /sys/class/zram-control/hot_remove >/dev/null 2>&1 || true
      fi
      if [ "$(cat /run/ws-zram-device 2>/dev/null || true)" = "$cage_legacy_zram" ]; then
        sudo rm -f /run/ws-zram-device 2>/dev/null || true
      fi
    fi
  done
fi

if [ "${CAGE_HEADLESS_VM:-0}" != "1" ]; then
  if ! command -v Xkasmvnc >/dev/null || ! command -v openbox >/dev/null || ! command -v xrandr >/dev/null || ! command -v xdotool >/dev/null || ! command -v xsettingsd >/dev/null || ! /usr/bin/python3 -c 'import gi; gi.require_version("Gtk", "3.0")' 2>/dev/null; then
    if ! command -v Xkasmvnc >/dev/null; then
      cage_install_tool kasmvnc
    fi
    if ! find /var/lib/apt/lists -maxdepth 1 -type f -name '*_Packages*' -size +0c -print -quit 2>/dev/null | grep -q .; then
      sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
        -o 'APT::Update::Pre-Invoke::=find /var/lib/apt/lists -maxdepth 1 -type f -name "*_Packages*" -empty -delete' \
        -o APT::Update::Error-Mode=any update </dev/null
    fi
    sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends openbox x11-xserver-utils xdotool libgtk-3-0 gir1.2-gtk-3.0 python3-gi xsettingsd </dev/null
  fi
fi
sudo install -d -m 0755 /etc/workbench /usr/local/lib
# Apply privacy defaults via recommended policy so Chromium does not advertise
# Enterprise "Managed by your organization" state to web pages or chrome://management.
cage_browser_policy_json='{"QuicAllowed":false,"WebRtcIPHandling":"disable_non_proxied_udp","BuiltInDnsClientEnabled":false,"DnsOverHttpsMode":"off","MetricsReportingEnabled":false,"UrlKeyedAnonymizedDataCollectionEnabled":false,"FeedbackSurveysEnabled":false,"CloudReportingEnabled":false}'
for cage_browser_policy_base in /etc/chromium/policies /etc/opt/chrome/policies; do
  sudo rm -f "$cage_browser_policy_base/managed/password-vault.json"
  printf '%s\n' "$cage_browser_policy_json" | cage_install_if_changed 0644 "$cage_browser_policy_base/recommended/browser-defaults.json" || true
done
if command -v git >/dev/null 2>&1; then
  if ! git config --system --get-all safe.directory 2>/dev/null | grep -qxF '*'; then
    sudo git config --system --add safe.directory '*'
  fi
fi
cage_install_if_changed 0644 /etc/profile.d/workbench-env.sh <<'SCRIPT' || true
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
# Disable mDNS/LLMNR broadcasts and UDP/123 systemd-timesyncd (UDP is blocked by EgressGate;
# host-pushed smooth adjtimex clock sync keeps guest time accurate without leap jumps).
cage_resolved_changed=0
if cage_install_if_changed 0644 /etc/systemd/resolved.conf.d/00-workbench-no-mdns.conf <<'RESOLVED'
[Resolve]
MulticastDNS=no
LLMNR=no
FallbackDNS=
RESOLVED
then
  cage_resolved_changed=1
fi
if [ -e /etc/systemd/resolved.conf.d/00-lima-enable-mdns.conf ]; then
  sudo rm -f /etc/systemd/resolved.conf.d/00-lima-enable-mdns.conf 2>/dev/null || true
  cage_resolved_changed=1
fi
if [ "$cage_resolved_changed" = "1" ]; then
  sudo systemctl restart systemd-resolved 2>/dev/null || true
fi
sudo systemctl disable --now systemd-timesyncd 2>/dev/null || true

# Mask background maintenance timers and wait-online units so idle VMs do not wake or lock dpkg.
for cage_bg_unit in apt-daily.timer apt-daily-upgrade.timer man-db.timer e2scrub_all.timer systemd-networkd-wait-online.service; do
  if [ "$(readlink "/etc/systemd/system/$cage_bg_unit" 2>/dev/null || true)" != "/dev/null" ]; then
    sudo systemctl disable --now "$cage_bg_unit" 2>/dev/null || true
    sudo systemctl mask "$cage_bg_unit" 2>/dev/null || sudo ln -sf /dev/null "/etc/systemd/system/$cage_bg_unit"
    cage_units_changed=1
  fi
done

# Bound guest systemd-journald disk usage (system + workbench namespace) and clean
# orphaned historical machine-id directories so /var/log/journal never grows unbounded.
cage_journal_changed=0
if cage_install_if_changed 0644 /etc/systemd/journald.conf.d/99-workbench.conf <<'JOURNALD'
[Journal]
SystemMaxUse=32M
RuntimeMaxUse=16M
MaxRetentionSec=14day
JOURNALD
then
  cage_journal_changed=1
fi
if cage_install_if_changed 0644 /etc/systemd/journald@workbench.conf <<'JOURNALD_WB'
[Journal]
SystemMaxUse=32M
RuntimeMaxUse=16M
MaxRetentionSec=14day
JOURNALD_WB
then
  cage_journal_changed=1
fi
if [ -r /etc/machine-id ] && [ -d /var/log/journal ]; then
  current_machine_id="$(tr -d '[:space:]' < /etc/machine-id 2>/dev/null || true)"
  if [ -n "$current_machine_id" ]; then
    for jdir in /var/log/journal/*; do
      [ -d "$jdir" ] || continue
      jbase="$(basename "$jdir")"
      if [ "$jbase" != "$current_machine_id" ] && printf '%s' "$jbase" | grep -Eq '^[0-9a-f]{32}$'; then
        sudo rm -rf "$jdir" 2>/dev/null || true
      fi
    done
  fi
fi
if [ "$cage_journal_changed" = "1" ]; then
  sudo systemctl restart systemd-journald 2>/dev/null || true
  sudo systemctl try-restart systemd-journald@workbench 2>/dev/null || true
fi

# Mask duplicate user-level PulseAudio units for login shells (ws-audio.service owns virtual audio).
sudo install -d -m 0755 /etc/systemd/user
[ "$(readlink /etc/systemd/user/pulseaudio.socket 2>/dev/null || true)" = "/dev/null" ] || sudo ln -sf /dev/null /etc/systemd/user/pulseaudio.socket
[ "$(readlink /etc/systemd/user/pulseaudio.service 2>/dev/null || true)" = "/dev/null" ] || sudo ln -sf /dev/null /etc/systemd/user/pulseaudio.service
cage_has_pulseaudio=0
cage_audio_changed=0
if command -v pulseaudio >/dev/null 2>&1; then
  cage_has_pulseaudio=1
  if cage_install_if_changed 0644 /etc/workbench/pulse-audio.pa <<'PULSEPA'
load-module module-null-sink sink_name=ws_audio_out sink_properties="device.description='Built-in Audio Analog Stereo'"
load-module module-native-protocol-unix socket=/run/ws-audio/pulse.sock
PULSEPA
  then
    cage_audio_changed=1
  fi
  if cage_install_if_changed 0644 /etc/systemd/system/ws-audio.service <<'AUDIOUNIT'
[Unit]
Description=Virtual desktop audio sink
StartLimitIntervalSec=0
[Service]
User=webuser
Environment=XDG_RUNTIME_DIR=/run/ws-audio
ExecStartPre=+/usr/bin/install -d -o webuser -g webuser -m 0700 /run/ws-audio
ExecStartPre=/usr/bin/rm -f /run/ws-audio/pulse.sock
ExecStart=/usr/local/bin/ws-log-run /usr/bin/pulseaudio -n -F /etc/workbench/pulse-audio.pa --daemonize=no --exit-idle-time=-1 --disallow-exit
LogNamespace=workbench
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
AUDIOUNIT
  then
    cage_units_changed=1
    cage_audio_changed=1
  fi
fi

# Pre-configure lightweight native kernel zram swap (25% RAM capped at 2 GiB, low
# priority, zstd/lz4) via ws-zram.service; runtime activation runs once in guest-start.sh.
cage_zram_installed=0
if ! { command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; }; then
  cage_zram_installed=1
  cage_install_if_changed 0644 /etc/sysctl.d/99-ws-zram.conf <<'ZRAM_SYSCTL' || true
vm.swappiness = 60
vm.page-cluster = 0
ZRAM_SYSCTL
  cage_install_if_changed 0755 /usr/local/sbin/ws-zram-setup <<'ZRAM_SCRIPT' || true
#!/bin/sh
set -eu

if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; then
  exit 0
fi

[ -w /proc/sys/vm/swappiness ] && printf '60\n' > /proc/sys/vm/swappiness || true
[ -w /proc/sys/vm/page-cluster ] && printf '0\n' > /proc/sys/vm/page-cluster || true

if grep -q '^/dev/zram0 ' /proc/swaps 2>/dev/null; then
  exit 0
fi

if [ ! -e /sys/block/zram0 ]; then
  modprobe zram num_devices=1 2>/dev/null || modprobe zram 2>/dev/null || true
fi
if [ ! -e /sys/block/zram0 ] || [ ! -b /dev/zram0 ]; then
  exit 0
fi

cur_size="$(cat /sys/block/zram0/disksize 2>/dev/null || echo 0)"
if [ "$cur_size" != "0" ]; then
  echo 1 > /sys/block/zram0/reset 2>/dev/null || true
fi

if [ -r /sys/block/zram0/comp_algorithm ] && [ -w /sys/block/zram0/comp_algorithm ]; then
  algos="$(cat /sys/block/zram0/comp_algorithm 2>/dev/null || true)"
  case " $algos " in
    *" zstd "*|*" [zstd] "*) echo zstd > /sys/block/zram0/comp_algorithm 2>/dev/null || true ;;
    *" lz4 "*|*" [lz4] "*) echo lz4 > /sys/block/zram0/comp_algorithm 2>/dev/null || true ;;
  esac
fi

size="$(awk '/^MemTotal:/ { n = int($2 * 1024 / 4); if (n > 2147483648) n = 2147483648; if (n > 0) printf "%.0f\n", n }' /proc/meminfo 2>/dev/null || true)"
if [ -z "$size" ] || [ "$size" = "0" ]; then
  exit 0
fi

echo "$size" > /sys/block/zram0/disksize
mkswap /dev/zram0 >/dev/null
swapon -p 5 /dev/zram0 2>/dev/null || swapon /dev/zram0
mkdir -p /run
printf '/dev/zram0\n' > /run/ws-zram-device 2>/dev/null || true
ZRAM_SCRIPT
  if cage_install_if_changed 0644 /etc/systemd/system/ws-zram.service <<'ZRAM_UNIT'
[Unit]
Description=Lightweight ZRAM Compressed Swap
ConditionVirtualization=!container
After=local-fs.target systemd-modules-load.service
Before=swap.target multi-user.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/ws-zram-setup
ExecStop=/bin/sh -c 'if grep -q "^/dev/zram0 " /proc/swaps 2>/dev/null; then swapoff /dev/zram0; fi; if [ -w /sys/block/zram0/reset ]; then echo 1 > /sys/block/zram0/reset; fi'

[Install]
WantedBy=multi-user.target
ZRAM_UNIT
  then
    cage_units_changed=1
  fi
fi

if cage_install_if_changed 0644 /etc/systemd/system/ws-display.service <<'UNIT'
[Unit]
Description=Virtual browser display
[Service]
User=webuser
ExecStartPre=/usr/bin/rm -f /home/webuser/.vnc/display.sock
ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1440x900 -depth 24 -rfbport 15900 -noWebsocket -DisableBasicAuth -SendCutText=0 -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 30 -CompareFB 1 -VideoOutTime 2 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0
LogNamespace=workbench
Restart=on-failure
UNIT
then
  cage_units_changed=1
fi
cage_install_if_changed 0644 /etc/workbench/openbox.xml <<'WINDOW_CONFIG' || true
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>
WINDOW_CONFIG
if cage_install_if_changed 0644 /etc/systemd/system/ws-window-manager.service <<'UNIT'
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
then
  cage_units_changed=1
fi
if cage_install_if_changed 0644 /etc/systemd/system/ws-browser.service <<'UNIT'
[Unit]
Description=Persistent workspace browser
Requires=ws-display.service ws-window-manager.service
Wants=ws-audio.service
After=ws-display.service ws-window-manager.service ws-audio.service
[Service]
User=webuser
Environment=DISPLAY=:77
Environment=PULSE_SERVER=unix:/run/ws-audio/pulse.sock
EnvironmentFile=/etc/workbench/environment
EnvironmentFile=-/etc/workbench/browser.env
ExecStart=/usr/local/bin/ws-log-run /usr/bin/node /usr/local/lib/ws-browser-agent.mjs
LogNamespace=workbench
# Let the controller close Chromium and flush its tabs and profile before
# systemd terminates any remaining child processes.
KillMode=mixed
Restart=on-failure
RestartSec=2
UNIT
then
  cage_units_changed=1
fi
if cage_install_if_changed 0644 /etc/systemd/system/ws-ide.service <<'UNIT'
[Unit]
Description=Workspace editor service
After=network.target
[Service]
User=devuser
RuntimeDirectory=workbench-ide
RuntimeDirectoryMode=0700
EnvironmentFile=-/etc/workbench/environment
EnvironmentFile=-/etc/workbench/ide-account.env
Environment=BROWSER=/usr/local/bin/ws-open
Environment=VSCODE_PROXY_URI=
ExecStart=/usr/local/bin/ws-log-run /usr/local/bin/ws-ide-start
LogNamespace=workbench
Restart=on-failure
RestartSec=2
UNIT
then
  cage_units_changed=1
fi

if [ "$cage_units_changed" = "1" ]; then
  sudo systemctl daemon-reload 2>/dev/null || true
fi
if [ "${CAGE_HEADLESS_VM:-0}" != "1" ] && [ "$cage_has_pulseaudio" = "1" ]; then
  if [ ! -L /etc/systemd/system/multi-user.target.wants/ws-audio.service ]; then
    sudo systemctl enable ws-audio.service 2>/dev/null || true
  fi
  if [ "$cage_audio_changed" = "1" ]; then
    sudo systemctl restart ws-audio 2>/dev/null || true
  fi
fi
if [ "$cage_zram_installed" = "1" ] && [ ! -L /etc/systemd/system/multi-user.target.wants/ws-zram.service ]; then
  sudo systemctl enable ws-zram.service 2>/dev/null || true
fi

if ! grep -q 'WORKBENCH_PROMPT' /home/devuser/.bashrc; then
  sudo tee -a /home/devuser/.bashrc >/dev/null <<'PROMPT'
# WORKBENCH_PROMPT
if [ "${WORKBENCH_TERMINAL:-}" = 1 ]; then
  PS1='\[\e[32m\]\u\[\e[0m\]:\[\e[34m\]\W\[\e[0m\]\$ '
fi
PROMPT
fi
