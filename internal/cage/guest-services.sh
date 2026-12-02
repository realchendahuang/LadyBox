# shellcheck shell=bash
# Clean up legacy display governor, standalone websockify, and X11 IME artifacts when upgrading.
sudo systemctl disable --now ws-webvnc ws-display-governor 2>/dev/null || true
sudo rm -rf /etc/systemd/system/ws-webvnc.service /etc/systemd/system/ws-display-governor.service \
  /usr/local/bin/ws-display-governor /usr/local/bin/ws-native-input /usr/local/bin/ws-input-session \
  /usr/local/lib/native-input.mjs /etc/sudoers.d/ws-input /usr/local/share/ws-webvnc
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
sudo install -d -m 0755 /etc/workbench /usr/local/lib
# Apply privacy defaults via recommended policy so Chromium does not advertise
# Enterprise "Managed by your organization" state to web pages or chrome://management.
cage_browser_policy_json='{"QuicAllowed":false,"WebRtcIPHandling":"disable_non_proxied_udp","BuiltInDnsClientEnabled":false,"DnsOverHttpsMode":"off","MetricsReportingEnabled":false,"UrlKeyedAnonymizedDataCollectionEnabled":false,"FeedbackSurveysEnabled":false,"CloudReportingEnabled":false}'
for cage_browser_policy_base in /etc/chromium/policies /etc/opt/chrome/policies; do
  sudo rm -f "$cage_browser_policy_base/managed/password-vault.json"
  sudo install -d -m 0755 "$cage_browser_policy_base/recommended"
  printf '%s\n' "$cage_browser_policy_json" | sudo tee "$cage_browser_policy_base/recommended/browser-defaults.json" >/dev/null
  sudo chmod 0644 "$cage_browser_policy_base/recommended/browser-defaults.json"
done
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
# Disable mDNS/LLMNR broadcasts and UDP/123 systemd-timesyncd (UDP is blocked by EgressGate;
# host-pushed smooth adjtimex clock sync keeps guest time accurate without leap jumps).
sudo install -d -m 0755 /etc/systemd/resolved.conf.d
sudo tee /etc/systemd/resolved.conf.d/00-workbench-no-mdns.conf >/dev/null <<'RESOLVED'
[Resolve]
MulticastDNS=no
LLMNR=no
RESOLVED
sudo rm -f /etc/systemd/resolved.conf.d/00-lima-enable-mdns.conf 2>/dev/null || true
sudo systemctl restart systemd-resolved 2>/dev/null || true
sudo systemctl disable --now systemd-timesyncd 2>/dev/null || true
# Bound guest systemd-journald disk usage (system + workbench namespace) and clean
# orphaned historical machine-id directories so /var/log/journal never grows unbounded.
sudo install -d -m 0755 /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/99-workbench.conf >/dev/null <<'JOURNALD'
[Journal]
SystemMaxUse=32M
RuntimeMaxUse=16M
MaxRetentionSec=14day
JOURNALD
sudo tee /etc/systemd/journald@workbench.conf >/dev/null <<'JOURNALD_WB'
[Journal]
SystemMaxUse=32M
RuntimeMaxUse=16M
MaxRetentionSec=14day
JOURNALD_WB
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
sudo systemctl restart systemd-journald 2>/dev/null || true
sudo systemctl try-restart systemd-journald@workbench 2>/dev/null || true
# Mask duplicate user-level PulseAudio units for login shells (ws-audio.service owns virtual audio).
sudo install -d -m 0755 /etc/systemd/user
sudo ln -sf /dev/null /etc/systemd/user/pulseaudio.socket
sudo ln -sf /dev/null /etc/systemd/user/pulseaudio.service
if command -v pulseaudio >/dev/null 2>&1; then
  sudo tee /etc/workbench/pulse-audio.pa >/dev/null <<'PULSEPA'
load-module module-null-sink sink_name=ws_audio_out sink_properties="device.description='Built-in Audio Analog Stereo'"
load-module module-native-protocol-unix socket=/run/ws-audio/pulse.sock
PULSEPA
  sudo chmod 0644 /etc/workbench/pulse-audio.pa
  sudo tee /etc/systemd/system/ws-audio.service >/dev/null <<'AUDIOUNIT'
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
  sudo systemctl daemon-reload 2>/dev/null || true
  sudo systemctl enable --now ws-audio 2>/dev/null || true
  sudo systemctl restart ws-audio 2>/dev/null || true
fi
# Pre-configure lightweight native kernel zram swap (25% RAM capped at 2 GiB, low
# priority, zstd/lz4) and ext4 rootfs / /dev/shm tuning for both new and upgraded VMs.
if ! { command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; }; then
  sudo install -d -m 0755 /etc/sysctl.d /usr/local/sbin
  sudo tee /etc/sysctl.d/99-ws-zram.conf >/dev/null <<'ZRAM_SYSCTL'
vm.swappiness = 60
vm.page-cluster = 0
ZRAM_SYSCTL
  sudo chmod 0644 /etc/sysctl.d/99-ws-zram.conf
  sudo sysctl -q -w vm.swappiness=60 vm.page-cluster=0 2>/dev/null || true
  sudo tee /usr/local/sbin/ws-zram-setup >/dev/null <<'ZRAM_SCRIPT'
#!/bin/sh
set -eu

if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; then
  exit 0
fi

[ -w /proc/sys/vm/swappiness ] && printf '60\n' > /proc/sys/vm/swappiness || true
[ -w /proc/sys/vm/page-cluster ] && printf '0\n' > /proc/sys/vm/page-cluster || true

if awk 'NR > 1 { found = 1 } END { exit !found }' /proc/swaps 2>/dev/null; then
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
  sudo chmod 0755 /usr/local/sbin/ws-zram-setup
  sudo tee /etc/systemd/system/ws-zram.service >/dev/null <<'ZRAM_UNIT'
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
  sudo chmod 0644 /etc/systemd/system/ws-zram.service
  sudo systemctl daemon-reload 2>/dev/null || true
  sudo systemctl enable ws-zram.service 2>/dev/null || true
  sudo /usr/local/sbin/ws-zram-setup 2>/dev/null || true
fi

# Optimize ext4 root filesystem mount options (noatime,commit=30) without altering userdata disks.
if [ -r /etc/fstab ]; then
  cage_tmp_fstab="$(mktemp)"
  awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { print; next }
    $2 == "/" && $3 == "ext4" && NF >= 4 {
      n = split($4, arr, ",")
      out = ""
      has_noatime = 0
      has_commit = 0
      for (i = 1; i <= n; i++) {
        opt = arr[i]
        if (opt == "" || opt == "atime" || opt == "relatime" || opt == "strictatime") continue
        if (opt == "noatime") has_noatime = 1
        if (opt ~ /^commit=/) has_commit = 1
        out = (out == "" ? opt : out "," opt)
      }
      if (!has_noatime) out = (out == "" ? "noatime" : out ",noatime")
      if (!has_commit) out = (out == "" ? "commit=30" : out ",commit=30")
      $4 = out
      print
      next
    }
    { print }
  ' /etc/fstab > "$cage_tmp_fstab"
  if ! cmp -s /etc/fstab "$cage_tmp_fstab" 2>/dev/null; then
    sudo install -m 0644 "$cage_tmp_fstab" /etc/fstab 2>/dev/null || true
  fi
  rm -f "$cage_tmp_fstab"
fi
if command -v findmnt >/dev/null 2>&1 && [ "$(findmnt -n -o FSTYPE --target / 2>/dev/null | head -n 1 || true)" = "ext4" ]; then
  cage_root_opts="$(findmnt -n -o OPTIONS --target / 2>/dev/null | head -n 1 || true)"
  if [[ ",${cage_root_opts}," != *",noatime,"* || ",${cage_root_opts}," != *",commit="* ]]; then
    sudo mount -o remount,noatime,commit=30 / 2>/dev/null || true
  fi
fi

# Ensure /dev/shm has at least 512M-1G (capped at 50% RAM) so multi-tab Chromium does not crash.
cage_mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"
if [[ -n "$cage_mem_kb" && "$cage_mem_kb" =~ ^[0-9]+$ && "$cage_mem_kb" -gt 0 ]]; then
  cage_half_mb=$(( cage_mem_kb / 2048 ))
  cage_shm_target_mb=1024
  if (( cage_half_mb < cage_shm_target_mb )); then
    cage_shm_target_mb=$cage_half_mb
  fi
  if (( cage_shm_target_mb >= 64 )); then
    cage_shm_target_bytes=$(( cage_shm_target_mb * 1024 * 1024 ))
    if command -v findmnt >/dev/null 2>&1 && [ "$(findmnt -n -o FSTYPE --target /dev/shm 2>/dev/null | head -n 1 || true)" = "tmpfs" ]; then
      cage_shm_cur_bytes="$(df -B1 /dev/shm 2>/dev/null | awk 'NR == 2 { print $2 }' || true)"
      if [[ -n "$cage_shm_cur_bytes" && "$cage_shm_cur_bytes" =~ ^[0-9]+$ ]] && (( cage_shm_cur_bytes < cage_shm_target_bytes )); then
        sudo mount -o "remount,size=${cage_shm_target_mb}M" /dev/shm 2>/dev/null || true
      fi
    fi
  fi
fi

sudo tee /etc/systemd/system/ws-display.service >/dev/null <<'UNIT'
[Unit]
Description=Virtual browser display
[Service]
User=webuser
ExecStartPre=/usr/bin/rm -f /home/webuser/.vnc/display.sock
ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1440x900 -depth 24 -rfbport 15900 -noWebsocket -DisableBasicAuth -SendCutText=0 -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 30 -CompareFB 1 -VideoOutTime 2 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0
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
sudo tee /etc/systemd/system/ws-ide.service >/dev/null <<'UNIT'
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
sudo systemctl daemon-reload

if ! grep -q 'WORKBENCH_PROMPT' /home/devuser/.bashrc; then
  sudo tee -a /home/devuser/.bashrc >/dev/null <<'PROMPT'
# WORKBENCH_PROMPT
if [ "${WORKBENCH_TERMINAL:-}" = 1 ]; then
  PS1='\[\e[32m\]\u\[\e[0m\]:\[\e[34m\]\W\[\e[0m\]\$ '
fi
PROMPT
fi
