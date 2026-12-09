#!/usr/bin/env bash
set -euo pipefail
cage_headless_vm="${CAGE_HEADLESS_VM:-0}"
if [ "$cage_headless_vm" != "1" ]; then
  if [[ ! -x /usr/bin/chromium ]]; then
    echo 'Missing chromium; run cage setup first.' >&2
    exit 1
  fi
  for app in Xkasmvnc openbox; do
    command -v "$app" >/dev/null || { echo "Missing $app; run cage setup first." >&2; exit 1; }
  done
fi
# Keep full multi-language desktop fonts available (never reject CJK fonts) so
# international and CJK pages render naturally without synthetic missing-glyph tells.
case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in
  zh*|*:zh*)
    if [ -e /etc/fonts/conf.d/71-reject-cjk-fonts.conf ] || [ -L /etc/fonts/conf.d/71-reject-cjk-fonts.conf ]; then
      sudo rm -f /etc/fonts/conf.d/71-reject-cjk-fonts.conf
    fi
    cjk_face="Noto Sans CJK SC"
    cjk_serif="Noto Serif CJK SC"
    cjk_mono="Noto Sans Mono CJK SC"
    case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in
      zh-TW*|zh-HK*|*:zh_TW*|*:zh_HK*)
        cjk_face="Noto Sans CJK TC"
        cjk_serif="Noto Serif CJK TC"
        cjk_mono="Noto Sans Mono CJK TC"
        ;;
    esac
    cjk_tmp="$(mktemp)"
    cat >"$cjk_tmp" <<FONTCONFIG
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <match target="pattern">
    <test name="lang" qual="first" compare="contains"><string>en</string></test>
    <test name="family"><string>sans-serif</string></test>
    <edit name="family" mode="append_last" binding="weak"><string>${cjk_face}</string></edit>
  </match>
  <match target="pattern">
    <test name="lang" qual="first" compare="contains"><string>en</string></test>
    <test name="family"><string>serif</string></test>
    <edit name="family" mode="append_last" binding="weak"><string>${cjk_serif}</string></edit>
  </match>
  <match target="pattern">
    <test name="lang" qual="first" compare="contains"><string>en</string></test>
    <test name="family"><string>monospace</string></test>
    <edit name="family" mode="append_last" binding="weak"><string>${cjk_mono}</string></edit>
  </match>
</fontconfig>
FONTCONFIG
    if ! cmp -s "$cjk_tmp" /etc/fonts/conf.d/71-english-cjk-fallback.conf 2>/dev/null; then
      sudo install -d -m 0755 "$(dirname /etc/fonts/conf.d/71-english-cjk-fallback.conf)"
      sudo install -m 0644 "$cjk_tmp" /etc/fonts/conf.d/71-english-cjk-fallback.conf
    fi
    rm -f "$cjk_tmp"
    ;;
  *)
    for cjk_stale in /etc/fonts/conf.d/71-english-cjk-fallback.conf /etc/fonts/conf.d/71-reject-cjk-fonts.conf; do
      if [ -e "$cjk_stale" ] || [ -L "$cjk_stale" ]; then
        sudo rm -f "$cjk_stale"
      fi
    done
    ;;
esac
cage_start_units_changed=0
for cage_bg_unit in apt-daily.timer apt-daily-upgrade.timer man-db.timer e2scrub_all.timer systemd-networkd-wait-online.service; do
  if [ "$(readlink "/etc/systemd/system/$cage_bg_unit" 2>/dev/null || true)" != "/dev/null" ]; then
    sudo systemctl disable --now "$cage_bg_unit" 2>/dev/null || true
    sudo systemctl mask "$cage_bg_unit" 2>/dev/null || sudo ln -sf /dev/null "/etc/systemd/system/$cage_bg_unit"
    cage_start_units_changed=1
  fi
done
if [ -e /etc/systemd/system/ws-memory.service ] || [ -L /etc/systemd/system/ws-memory.service ] || [ -e /usr/local/bin/ws-memory-start ]; then
  sudo systemctl disable --now ws-memory.service 2>/dev/null || true
  sudo rm -f /etc/systemd/system/ws-memory.service /etc/systemd/system/multi-user.target.wants/ws-memory.service /usr/local/bin/ws-memory-start
  cage_start_units_changed=1
fi
# Enforce mDNS/LLMNR/FallbackDNS off and strip legacy non-VZ static DNS servers
# (e.g. Lima 192.168.5.2 in /etc/netplan/50-cloud-init.yaml) on every start.
cage_resolved_conf=/etc/systemd/resolved.conf.d/00-workbench-no-mdns.conf
if [ ! -r "$cage_resolved_conf" ] || ! grep -Fqx 'FallbackDNS=' "$cage_resolved_conf" 2>/dev/null; then
  sudo install -d -m 0755 /etc/systemd/resolved.conf.d
  printf '[Resolve]\nMulticastDNS=no\nLLMNR=no\nFallbackDNS=\n' | sudo tee "$cage_resolved_conf" >/dev/null
  sudo chmod 0644 "$cage_resolved_conf"
  sudo systemctl restart systemd-resolved 2>/dev/null || true
fi
cage_netplan_has_ns=0
for _np_file in /etc/netplan/*.yaml /etc/netplan/*.yml; do
  if sudo test -f "$_np_file" 2>/dev/null && sudo grep -Eq '^[[:space:]]*nameservers:' "$_np_file" 2>/dev/null; then
    cage_netplan_has_ns=1
    break
  fi
done
if [ "$cage_netplan_has_ns" -eq 1 ]; then
  cage_netplan_rc=0
  sudo /usr/bin/python3 - /etc/netplan <<'PY_START_NETPLAN_DNS' || cage_netplan_rc=$?
import ipaddress, os, re, sys
from pathlib import Path

allowed = ipaddress.ip_network("192.168.105.0/24")
netplan_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/etc/netplan")
changed = False

def is_unconfined_token(tok):
    tok = tok.strip().strip(",[]{}'\"")
    if not tok or tok.startswith("#"):
        return False
    ip_part = tok.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(ip_part)
    except ValueError:
        return False
    return not addr.is_loopback and addr not in allowed

for path in sorted(netplan_dir.glob("*.y*ml")):
    if not path.is_file() or path.is_symlink():
        continue
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines(keepends=True)
    out = []
    i = 0
    file_changed = False
    while i < len(lines):
        line = lines[i]
        m = re.match(r'^([ \t]*)nameservers\s*:(.*)$', line.rstrip("\r\n"))
        if not m:
            out.append(line)
            i += 1
            continue
        indent = len(m.group(1).expandtabs(2))
        rest = m.group(2)
        block = [line]
        j = i + 1
        while j < len(lines):
            nxt = lines[j]
            stripped = nxt.strip()
            if stripped == "" or stripped.startswith("#"):
                k = j + 1
                while k < len(lines) and (lines[k].strip() == "" or lines[k].strip().startswith("#")):
                    k += 1
                if k < len(lines) and len((lines[k][:-len(lines[k].lstrip(" \t"))]).expandtabs(2)) > indent:
                    block.append(nxt)
                    j += 1
                    continue
                break
            nxt_indent = len((nxt[:-len(nxt.lstrip(" \t"))]).expandtabs(2))
            if nxt_indent > indent:
                block.append(nxt)
                j += 1
            else:
                break
        tokens = re.findall(r'[^\s,\[\]{}\'"]+', rest + "\n" + "".join(block[1:]))
        if any(is_unconfined_token(tok) for tok in tokens):
            file_changed = True
            i = j
        else:
            out.extend(block)
            i = j
    if file_changed:
        mode = path.stat().st_mode & 0o777
        tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode or 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write("".join(out))
            os.chmod(tmp, mode or 0o600)
            os.replace(tmp, path)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
        changed = True

sys.exit(0 if changed else 10)
PY_START_NETPLAN_DNS
  if [ "$cage_netplan_rc" -eq 0 ]; then
    if command -v netplan >/dev/null 2>&1; then
      sudo netplan apply 2>/dev/null || true
    fi
    sudo networkctl reload 2>/dev/null || true
    if [ -r /run/systemd/resolve/resolv.conf ] && grep -E '^[[:space:]]*nameserver[[:space:]]+' /run/systemd/resolve/resolv.conf 2>/dev/null | grep -Evq '^[[:space:]]*nameserver[[:space:]]+(127\.|::1|192\.168\.105\.)'; then
      for _np_iface in $(networkctl --no-legend --no-pager list 2>/dev/null | awk '$2 != "lo" && $2 != "" {print $2}'); do
        sudo networkctl reconfigure "$_np_iface" 2>/dev/null || true
      done
    fi
    sudo resolvectl flush-caches 2>/dev/null || true
  fi
fi
if sudo test -f /root/.ws-image.json 2>/dev/null; then
  sudo chmod 0700 /root 2>/dev/null || true
  sudo chmod 0600 /root/.ws-image.json 2>/dev/null || true
fi
# Ensure existing/legacy instances benefit from 4 MiB TCP buffers + BBR + inotify/dirty
# sysctls, unified zstd zram0 swap, ext4 rootfs noatime+commit=30 tuning (never altering
# userdata disks), and a sufficient /dev/shm floor for multi-tab Chromium on every start.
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
  cage_tuning_tmp="$(mktemp)"
  cat >"$cage_tuning_tmp" <<'WS_TUNING_SYSCTL'
net.core.rmem_max = 4194304
net.core.wmem_max = 4194304
net.ipv4.tcp_rmem = 4096 262144 4194304
net.ipv4.tcp_wmem = 4096 262144 4194304
net.core.default_qdisc = fq
net.ipv4.tcp_fastopen = 3
fs.inotify.max_user_watches = 524288
fs.inotify.max_user_instances = 1024
vm.dirty_background_ratio = 5
vm.dirty_ratio = 15
WS_TUNING_SYSCTL
  if ! cmp -s "$cage_tuning_tmp" /etc/sysctl.d/99-ws-tuning.conf 2>/dev/null; then
    sudo install -d -m 0755 /etc/sysctl.d
    sudo install -m 0644 "$cage_tuning_tmp" /etc/sysctl.d/99-ws-tuning.conf 2>/dev/null || true
    sudo sysctl --system >/dev/null 2>&1 || true
  fi
  rm -f "$cage_tuning_tmp"
  if [ "$(cat /proc/sys/vm/swappiness 2>/dev/null || true)" != "60" ] || [ "$(cat /proc/sys/vm/page-cluster 2>/dev/null || true)" != "0" ]; then
    sudo sysctl -q -w vm.swappiness=60 vm.page-cluster=0 2>/dev/null || true
  fi
  cage_cur_cc="$(cat /proc/sys/net/ipv4/tcp_congestion_control 2>/dev/null || true)"
  if [ "$cage_cur_cc" != "bbr" ]; then
    sudo modprobe tcp_bbr 2>/dev/null || true
    cage_avail_cc="$(cat /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null || true)"
    case " $cage_avail_cc " in
      *" bbr "*)
        sudo sysctl -q -w net.ipv4.tcp_congestion_control=bbr 2>/dev/null || sudo sysctl -q -w net.ipv4.tcp_congestion_control=cubic 2>/dev/null || true
        if [ ! -f /etc/modules-load.d/ws-tuning.conf ] || ! grep -qxF 'tcp_bbr' /etc/modules-load.d/ws-tuning.conf 2>/dev/null; then
          sudo install -d -m 0755 /etc/modules-load.d
          printf 'tcp_bbr\n' | sudo tee /etc/modules-load.d/ws-tuning.conf >/dev/null 2>&1 || true
          sudo chmod 0644 /etc/modules-load.d/ws-tuning.conf 2>/dev/null || true
        fi
        ;;
      *)
        if [ -n "$cage_cur_cc" ] && [ "$cage_cur_cc" != "cubic" ]; then
          sudo sysctl -q -w net.ipv4.tcp_congestion_control=cubic 2>/dev/null || true
        fi
        ;;
    esac
  fi
  if ! grep -q '^/dev/zram0 ' /proc/swaps 2>/dev/null; then
    if [ -x /usr/local/sbin/ws-zram-setup ]; then
      sudo /usr/local/sbin/ws-zram-setup 2>/dev/null || true
    elif ! awk 'NR > 1 { found = 1 } END { exit !found }' /proc/swaps 2>/dev/null; then
      if [ ! -e /sys/block/zram0 ]; then
        sudo modprobe zram num_devices=1 2>/dev/null || sudo modprobe zram 2>/dev/null || true
      fi
      if [ -e /sys/block/zram0 ] && [ -b /dev/zram0 ]; then
        zram_cur_size="$(cat /sys/block/zram0/disksize 2>/dev/null || echo 0)"
        if [ "$zram_cur_size" != "0" ] && [ -e /sys/block/zram0/reset ]; then
          printf '1\n' | sudo tee /sys/block/zram0/reset >/dev/null 2>&1 || true
        fi
        if [ -r /sys/block/zram0/comp_algorithm ]; then
          zram_algos="$(cat /sys/block/zram0/comp_algorithm 2>/dev/null || true)"
          case " $zram_algos " in
            *" zstd "*|*" [zstd] "*) printf 'zstd\n' | sudo tee /sys/block/zram0/comp_algorithm >/dev/null 2>&1 || true ;;
            *" lz4 "*|*" [lz4] "*) printf 'lz4\n' | sudo tee /sys/block/zram0/comp_algorithm >/dev/null 2>&1 || true ;;
          esac
        fi
        zram_size="$(awk '/^MemTotal:/ { n = int($2 * 1024 / 4); if (n > 2147483648) n = 2147483648; if (n > 0) printf "%.0f\n", n }' /proc/meminfo 2>/dev/null || true)"
        if [ -n "$zram_size" ] && [ "$zram_size" != "0" ]; then
          if printf '%s\n' "$zram_size" | sudo tee /sys/block/zram0/disksize >/dev/null 2>&1 &&
             sudo mkswap /dev/zram0 >/dev/null 2>&1 &&
             { sudo swapon -p 5 /dev/zram0 2>/dev/null || sudo swapon /dev/zram0 2>/dev/null; }; then
            printf '/dev/zram0\n' | sudo tee /run/ws-zram-device >/dev/null 2>&1 || true
          fi
        fi
      fi
    fi
  fi
fi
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
    elif [ -d /dev/shm ] && ! { command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; }; then
      sudo mount -t tmpfs -o "nosuid,nodev,size=${cage_shm_target_mb}M" tmpfs /dev/shm 2>/dev/null || true
    fi
  fi
fi
mkdir -p "$HOME/.config/workbench" "$HOME/Workspace"
chmod 700 "$HOME/.config/workbench"
# Lock persistent userdata backing mountpoints to 0700 root:root, switch userdata
# and home mount trees to private propagation (blocking shared peer mirroring of
# virtiofs/.git mounts), and cleanly detach any previously mirrored submounts
# under /mnt/lima-userdata* without propagating unmounts back to $HOME.
if sudo mountpoint -q "$HOME" 2>/dev/null; then
  sudo mount --make-rprivate "$HOME" 2>/dev/null || sudo mount --make-private "$HOME" 2>/dev/null || true
fi
for home_mp in /home/*; do
  if [ ! -L "$home_mp" ] && [ -d "$home_mp" ] && [ "$home_mp" != "$HOME" ] && sudo mountpoint -q "$home_mp" 2>/dev/null; then
    sudo mount --make-rprivate "$home_mp" 2>/dev/null || sudo mount --make-private "$home_mp" 2>/dev/null || true
  fi
done
ud_mounts=()
ud_seen=$'\n'
add_ud_mount() {
  local p="${1%/}"
  [ -n "$p" ] && [ ! -L "$p" ] && [ -d "$p" ] || return 0
  case "$ud_seen" in
    *$'\n'"$p"$'\n'*) return 0 ;;
  esac
  ud_seen="${ud_seen}${p}"$'\n'
  ud_mounts+=("$p")
}
if [ -r /etc/workbench/userdata-homes.env ]; then
  while IFS= read -r ud_line; do
    case "$ud_line" in
      USERDATA_MOUNT=*|WORK_HOME=*|BROWSER_HOME=*)
        ud_val="${ud_line#*=}"
        ud_val="${ud_val#\"}"
        ud_val="${ud_val%\"}"
        ud_val="${ud_val#\'}"
        ud_val="${ud_val%\'}"
        case "$ud_line" in
          USERDATA_MOUNT=*) add_ud_mount "$ud_val" ;;
          WORK_HOME=*|BROWSER_HOME=*)
            if [ -n "$ud_val" ] && [ ! -L "$ud_val" ] && [ -d "$ud_val" ] && sudo mountpoint -q "$ud_val" 2>/dev/null; then
              sudo mount --make-rprivate "$ud_val" 2>/dev/null || sudo mount --make-private "$ud_val" 2>/dev/null || true
            fi
            ;;
        esac
        ;;
    esac
  done < /etc/workbench/userdata-homes.env
fi
for ud_mp in /mnt/lima-userdata /mnt/lima-userdata-*; do
  add_ud_mount "$ud_mp"
done
for ud_mp in "${ud_mounts[@]+"${ud_mounts[@]}"}"; do
  sudo chown 0:0 "$ud_mp" 2>/dev/null || true
  sudo chmod 0700 "$ud_mp" 2>/dev/null || true
  if sudo mountpoint -q "$ud_mp" 2>/dev/null; then
    sudo mount --make-rprivate "$ud_mp" 2>/dev/null || sudo mount --make-private "$ud_mp" 2>/dev/null || true
    sudo /usr/bin/python3 - "$ud_mp" <<'PY_DETACH_UD_MIRRORS'
import os, re, subprocess, sys
base = sys.argv[1].rstrip('/')
if not base or not os.path.isfile('/proc/self/mountinfo'):
    sys.exit(0)
prefix = base + '/'
_MAP = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
def unescape(s):
    return re.sub(r'\\(040|011|012|134)', lambda m: _MAP[m.group(1)], s)
counts = {}
mirrors = []
with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='surrogateescape') as f:
    for line in f:
        before, sep, _ = line.rstrip('\n').partition(' - ')
        if not sep:
            continue
        pre = before.split(' ')
        if len(pre) < 5:
            continue
        mp = unescape(pre[4])
        if mp.startswith(prefix):
            if mp not in counts:
                mirrors.append(mp)
                counts[mp] = 1
            else:
                counts[mp] += 1
mirrors.sort(key=len, reverse=True)
for mp in mirrors:
    subprocess.run(['mount', '--make-private', mp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for mp in mirrors:
    for idx in range(counts[mp]):
        if idx > 0:
            subprocess.run(['mount', '--make-private', mp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        res = subprocess.run(['umount', mp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if res.returncode != 0:
            subprocess.run(['umount', '-l', mp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            break
PY_DETACH_UD_MIRRORS
  fi
done
if [ "$PWD" != "$HOME/Workspace" ] && ! mountpoint -q "$HOME/Workspace" 2>/dev/null; then
  if sudo mount --bind "$PWD" "$HOME/Workspace" 2>/dev/null; then
    sudo mount --make-private "$HOME/Workspace" 2>/dev/null || true
  fi
fi
# Re-attach fstab virtiofs project submounts when shadowed by the userdata home bind-mount.
if [ -r /etc/fstab ] && mountpoint -q "$HOME" 2>/dev/null; then
  /usr/bin/python3 - "$HOME" "$(id -u)" "$(id -g)" <<'PY_FSTAB_REMOUNT'
import os, re, subprocess, sys
home = sys.argv[1].rstrip('/')
uid_gid = f"{sys.argv[2]}:{sys.argv[3]}"
prefix = home + '/'
projects_dir = home + '/Projects'
_MAP = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
def unescape(s):
    return re.sub(r'\\(040|011|012|134)', lambda m: _MAP[m.group(1)], s)
try:
    home_dev = os.stat(home).st_dev
except OSError:
    sys.exit(0)
mounted_targets = set()
if os.path.isfile('/proc/self/mountinfo'):
    with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='surrogateescape') as f:
        for line in f:
            before, sep, _ = line.rstrip('\n').partition(' - ')
            if not sep:
                continue
            pre = before.split(' ')
            if len(pre) >= 5:
                mounted_targets.add(unescape(pre[4]).rstrip('/') or '/')
entries = []
seen = set()
with open('/etc/fstab', 'r', encoding='utf-8', errors='surrogateescape') as f:
    for raw in f:
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        fields = line.split()
        if len(fields) < 3 or fields[2] != 'virtiofs':
            continue
        src = unescape(fields[0])
        tgt = unescape(fields[1])
        if tgt.startswith(prefix) and (src, tgt) not in seen:
            seen.add((src, tgt))
            entries.append((src, tgt))
entries.sort(key=lambda item: (item[1].count('/'), len(item[1])))
for src, tgt in entries:
    norm_tgt = tgt.rstrip('/') or '/'
    if mounted_targets:
        needs_mount = norm_tgt not in mounted_targets
    else:
        try:
            tgt_dev = os.stat(tgt).st_dev
        except OSError:
            tgt_dev = None
        needs_mount = tgt_dev is None or tgt_dev == home_dev
    if needs_mount:
        subprocess.run(['sudo', 'mkdir', '-p', tgt], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if os.path.dirname(tgt.rstrip('/')) == projects_dir:
            subprocess.run(['sudo', 'chown', uid_gid, projects_dir], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(['sudo', 'chown', uid_gid, tgt], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        res = subprocess.run(['sudo', 'mount', '-t', 'virtiofs', '-o', 'rw,relatime', src, tgt], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if res.returncode == 0:
            mounted_targets.add(norm_tgt)
            subprocess.run(['sudo', 'mount', '--make-private', tgt], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
PY_FSTAB_REMOUNT
fi
# Always protect shared project .git/hooks & .git/config with read-only bind masks
# against guest-to-host RCE across ALL non-system virtiofs mountpoints (including
# paths outside $HOME with spaces/tabs/backslashes) plus $HOME/Workspace & $HOME/Projects/*.
WS_RO_EMPTY_DIR=/run/ws-ro-empty
is_ro_mountpoint() {
  findmnt -n -o OPTIONS --mountpoint "$1" 2>/dev/null | tail -n 1 | tr ',' '\n' | grep -qx ro
}
bind_mask_ro() {
  local src="$1" dst="$2"
  if [ -L "$dst" ]; then
    printf 'Warning: refusing symlink at protected git path %s.\n' "$dst" >&2
    return 1
  fi
  if is_ro_mountpoint "$dst"; then
    return 0
  fi
  if sudo mount --bind "$src" "$dst"; then
    sudo mount --make-private "$dst" 2>/dev/null || true
    if ! sudo mount -o remount,ro,bind "$dst" || ! is_ro_mountpoint "$dst"; then
      printf 'Warning: failed to remount %s read-only; rolling back bind mount.\n' "$dst" >&2
      sudo umount "$dst" 2>/dev/null || sudo umount -l "$dst" 2>/dev/null || true
      return 1
    fi
  else
    printf 'Warning: failed to bind-mount %s for read-only protection.\n' "$dst" >&2
    return 1
  fi
}
protect_git_meta_dir() {
  local meta="$1" hooks cfg
  if [ -L "$meta" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$meta" >&2
    return 1
  fi
  [ -d "$meta" ] || return 0
  sudo install -d -m 0555 "$WS_RO_EMPTY_DIR" || return 1
  hooks="$meta/hooks"
  if [ -L "$hooks" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$hooks" >&2
    return 1
  fi
  if [ -e "$hooks" ]; then
    if [ ! -d "$hooks" ]; then
      printf 'WS_GIT_PROTECT_ERR: unexpected non-directory at %s\n' "$hooks" >&2
      return 1
    fi
    bind_mask_ro "$hooks" "$hooks" || return 1
  else
    sudo mkdir "$hooks" || { printf 'WS_GIT_PROTECT_ERR: failed to create hooks mountpoint at %s\n' "$hooks" >&2; return 1; }
    if ! bind_mask_ro "$WS_RO_EMPTY_DIR" "$hooks"; then
      sudo rmdir "$hooks" 2>/dev/null || true
      return 1
    fi
  fi
  for cfg in "$meta/config" "$meta/config.worktree"; do
    if [ -L "$cfg" ]; then
      printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$cfg" >&2
      return 1
    fi
    if [ -e "$cfg" ]; then
      bind_mask_ro "$cfg" "$cfg" || return 1
    fi
  done
}
protect_git_subcontainer() {
  local container="$1" depth="$2" child
  [ -e "$container" ] || [ -L "$container" ] || return 0
  if [ -L "$container" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$container" >&2
    return 1
  fi
  [ -d "$container" ] || return 0
  [ "$depth" -le 8 ] || return 0
  while IFS= read -r -d '' child; do
    if [ -L "$child" ]; then
      printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$child" >&2
      return 1
    fi
    [ -d "$child" ] || continue
    if [ -e "$child/HEAD" ] || [ -e "$child/config" ] || [ -L "$child/config" ] || [ -e "$child/hooks" ] || [ -L "$child/hooks" ] || [ -e "$child/commondir" ] || [ -e "$child/gitdir" ] || [ -d "$child/objects" ] || [ -d "$child/refs" ]; then
      protect_git_meta_dir "$child" || return 1
      protect_git_subcontainer "$child/modules" $((depth + 1)) || return 1
      protect_git_subcontainer "$child/worktrees" $((depth + 1)) || return 1
    else
      protect_git_subcontainer "$child" $((depth + 1)) || return 1
    fi
  done < <(find "$container" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -print0)
}
protect_git_dir() {
  local gitdir="$1"
  if [ -L "$gitdir" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$gitdir" >&2
    return 1
  fi
  [ -d "$gitdir" ] || return 0
  protect_git_meta_dir "$gitdir" || return 1
  protect_git_subcontainer "$gitdir/modules" 0 || return 1
  protect_git_subcontainer "$gitdir/worktrees" 0 || return 1
}
protect_git_paths() {
  local proj_dir="$1" gitdir
  [ -d "$proj_dir" ] || return 0
  if findmnt -n --mountpoint "$proj_dir" >/dev/null 2>&1; then
    sudo mount --make-private "$proj_dir" 2>/dev/null || true
  fi
  while IFS= read -r -d '' gitdir; do
    protect_git_dir "$gitdir" || return 1
  done < <(find "$proj_dir" -maxdepth 3 \( -name node_modules -o -name .venv -o -name __pycache__ -o -name target -o -name dist -o -name build -o -name .cache \) -prune -o -name .git \( -type d -o -type l \) -print0 -prune)
}
while IFS= read -r -d '' proj_dir; do
  if [ -n "$proj_dir" ]; then
    protect_git_paths "$proj_dir" || exit 42
  fi
done < <(/usr/bin/python3 - "$HOME" <<'PY_ENUM_VFS'
import json, os, re, subprocess, sys
home = sys.argv[1].rstrip('/')
_MAP = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
def unescape(s):
    return re.sub(r'\\(040|011|012|134)', lambda m: _MAP[m.group(1)], s)
system_prefixes = ['/proc', '/sys', '/dev', '/run', '/tmp/lima']
if os.path.isfile('/etc/workbench/userdata-homes.env'):
    try:
        with open('/etc/workbench/userdata-homes.env', 'r', encoding='utf-8', errors='replace') as f:
            for raw in f:
                if raw.startswith('USERDATA_MOUNT='):
                    ud = raw.split('=', 1)[1].strip().strip(chr(34) + chr(39)).rstrip('/')
                    if ud:
                        system_prefixes.append(ud)
    except OSError:
        pass
def is_system_or_git_mask(p):
    if not p or p == '/':
        return True
    if p == '/mnt/lima-userdata' or p.startswith('/mnt/lima-userdata/') or p.startswith('/mnt/lima-userdata-'):
        return True
    for sp in system_prefixes:
        if p == sp or p.startswith(sp + '/'):
            return True
    if '/.git/' in p or p.endswith('/.git'):
        return True
    return False
seen = set()
targets = []
def add(p):
    if not p:
        return
    p = p.rstrip('/')
    if is_system_or_git_mask(p):
        return
    if p not in seen and os.path.isdir(p):
        seen.add(p)
        targets.append(p)
# Enumerate all virtiofs mountpoints via findmnt -t virtiofs (JSON avoids \x20 escaping).
try:
    res = subprocess.run(['findmnt', '-J', '-t', 'virtiofs', '-o', 'TARGET'], capture_output=True, text=True)
    if res.returncode == 0 and res.stdout.strip():
        data = json.loads(res.stdout)
        def walk(nodes):
            for n in nodes or []:
                if isinstance(n, dict):
                    add(n.get('target', ''))
                    walk(n.get('children'))
        walk(data.get('filesystems'))
except Exception:
    pass
# Also inspect /proc/self/mountinfo with strict octal decoding so special characters are never missed.
if os.path.isfile('/proc/self/mountinfo'):
    with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='surrogateescape') as f:
        for line in f:
            before, sep, after = line.rstrip('\n').partition(' - ')
            if not sep:
                continue
            pre = before.split(' ')
            post = after.split(' ')
            if len(pre) < 5 or len(post) < 1:
                continue
            if unescape(post[0]) == 'virtiofs':
                add(unescape(pre[4]))
add(home + '/Workspace')
projects_root = home + '/Projects'
if os.path.isdir(projects_root):
    try:
        for name in sorted(os.listdir(projects_root)):
            add(os.path.join(projects_root, name))
    except OSError:
        pass
out = sys.stdout.buffer
for t in targets:
    out.write(t.encode('utf-8', errors='surrogateescape') + b'\0')
PY_ENUM_VFS
)
if [ ! -s "$HOME/.config/workbench/browser-password" ]; then
  (umask 077; od -An -N4 -tx1 /dev/urandom | tr -d ' \n' > "$HOME/.config/workbench/browser-password")
fi
if [ "$cage_headless_vm" != "1" ] && id -u webuser >/dev/null 2>&1; then
  sudo install -d -o webuser -g webuser -m 0700 /home/webuser/.vnc
  { sudo -u webuser sh -c 'umask 077; /usr/bin/python3 /usr/local/lib/ws-vnc-passwd.py > "$HOME/.vnc/passwd"'; } < "$HOME/.config/workbench/browser-password"
fi
sudo systemctl stop ws-browser 2>/dev/null || true
lock_std="${CAGE_LOCK_STANDARD_RESOLUTION:-0}"
sudo install -d -m 0755 /etc/workbench
if [ "$cage_headless_vm" = "1" ]; then
  printf '1\n' | sudo tee /etc/workbench/host-browser-mode >/dev/null
  sudo chmod 0644 /etc/workbench/host-browser-mode
  ob_decor="no"
  ob_max="yes"
else
  sudo rm -f /etc/workbench/host-browser-mode
  # Existing images may predate the explicit locale dependency. The scoped
  # maintenance channel can install it while business networking stays closed.
if ! dpkg-query -W -f='${Status}' chromium-l10n 2>/dev/null | grep -qx 'install ok installed'; then
  if [ "${CAGE_OFFLINE:-0}" = "1" ] || [ -z "${CAGE_APT_CONFIG:-}" ]; then
    printf 'Skipping chromium-l10n install in offline mode.\n' >&2
  else
    # APT can reuse an empty Packages file after an InRelease cache hit. Clear
    # empty package indexes under APT's lists lock so they are fetched again.
    sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
      -o 'APT::Update::Pre-Invoke::=find /var/lib/apt/lists -maxdepth 1 -type f -name "*_Packages*" -empty -delete' \
      -o APT::Update::Error-Mode=any update </dev/null
    sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends --no-remove chromium-l10n </dev/null
  fi
fi
  # Configure display geometry and Openbox window decoration according to LockStandardResolution.
  sudo install -d -m 0755 /etc/systemd/system/ws-display.service.d
  cage_display_marker="$(sudo mktemp /run/ws-display-changed.XXXXXX)"
  sudo chmod 0600 "$cage_display_marker"
  # KasmVNC 1.5.2 requires -DisableBasicAuth alongside -noWebsocket + VncAuth so
  # VNCSConnST::getPerms grants read/write permissions to authenticated VNC clients.
  # Upgrade existing VMs in place while preserving custom geometry, continuations, and -hw3d flags,
  # and derive the lock-standard-resolution drop-in from the unit so -hw3d is never stripped.
  cage_display_rc=0
  if ! sudo env CAGE_LOCK_STANDARD_RESOLUTION="$lock_std" CAGE_DISPLAY_CHANGED_MARKER="$cage_display_marker" python3 - <<'PYDISPLAY_UPGRADE'
import os, shlex, tempfile
from pathlib import Path

unit_path = Path(os.environ.get("CAGE_DISPLAY_UNIT", "/etc/systemd/system/ws-display.service"))
dropin_path = Path(os.environ.get("CAGE_DISPLAY_DROPIN", "/etc/systemd/system/ws-display.service.d/10-standard-res.conf"))
changed_marker = os.environ.get("CAGE_DISPLAY_CHANGED_MARKER", "")
lock_std = os.environ.get("CAGE_LOCK_STANDARD_RESOLUTION", "0") == "1"
fallback_exec = "/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1920x1080 -depth 24 -rfbport 15900 -noWebsocket -DisableBasicAuth -SendCutText=0 -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 30 -CompareFB 1 -VideoOutTime 2 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0"

def mark_changed():
    if changed_marker:
        try:
            flags = os.O_WRONLY | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(changed_marker, flags)
            try:
                os.write(fd, b"1\n")
            finally:
                os.close(fd)
        except OSError:
            pass

def atomic_write(path, content, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    mark_changed()

def ensure_flags(cmd):
    try:
        tokens = shlex.split(cmd)
    except ValueError:
        return cmd
    if not tokens:
        return cmd
    if "-DisableBasicAuth" not in tokens:
        if "-noWebsocket" in tokens:
            tokens.insert(tokens.index("-noWebsocket") + 1, "-DisableBasicAuth")
        else:
            tokens.append("-DisableBasicAuth")
    cleaned = []
    has_sendcut = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "-SendCutText=0":
            if not has_sendcut:
                cleaned.append(tok)
                has_sendcut = True
        elif tok.startswith("-SendCutText="):
            if not has_sendcut:
                cleaned.append("-SendCutText=0")
                has_sendcut = True
        elif tok == "-FrameRate" and i + 1 < len(tokens) and tokens[i + 1] == "60":
            cleaned.extend(["-FrameRate", "30"])
            i += 2
            continue
        elif tok == "-FrameRate=60":
            cleaned.extend(["-FrameRate", "30"])
        else:
            cleaned.append(tok)
        i += 1
    if not has_sendcut:
        if "-DisableBasicAuth" in cleaned:
            cleaned.insert(cleaned.index("-DisableBasicAuth") + 1, "-SendCutText=0")
        elif "-noWebsocket" in cleaned:
            cleaned.insert(cleaned.index("-noWebsocket") + 1, "-SendCutText=0")
        else:
            cleaned.append("-SendCutText=0")
    has_tuning_profile = any(
        t in ("-FrameRate", "-DynamicQualityMin") or t.startswith("-FrameRate=") or t.startswith("-DynamicQualityMin=")
        for t in cleaned
    )
    if has_tuning_profile:
        if not any(t == "-CompareFB" or t.startswith("-CompareFB=") for t in cleaned):
            insert_at = cleaned.index("-FrameRate") + 2 if "-FrameRate" in cleaned and cleaned.index("-FrameRate") + 1 < len(cleaned) else len(cleaned)
            cleaned[insert_at:insert_at] = ["-CompareFB", "1"]
        if not any(t == "-VideoOutTime" or t.startswith("-VideoOutTime=") for t in cleaned):
            insert_at = cleaned.index("-CompareFB") + 2 if "-CompareFB" in cleaned and cleaned.index("-CompareFB") + 1 < len(cleaned) else len(cleaned)
            cleaned[insert_at:insert_at] = ["-VideoOutTime", "2"]
    return shlex.join(cleaned)

def lock_geometry(cmd, geom="1920x1080"):
    if not cmd:
        return ""
    try:
        tokens = shlex.split(ensure_flags(cmd))
    except ValueError:
        return ""
    if not tokens:
        return ""
    out = []
    replaced = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "-geometry":
            if i + 1 < len(tokens) and not tokens[i + 1].startswith("-"):
                i += 2
            else:
                i += 1
            if not replaced:
                out.extend(["-geometry", geom])
                replaced = True
            continue
        if tok.startswith("-geometry="):
            i += 1
            if not replaced:
                out.extend(["-geometry", geom])
                replaced = True
            continue
        out.append(tok)
        i += 1
    if not replaced:
        insert_at = len(out)
        for idx, tok in enumerate(out):
            if tok.endswith("Xkasmvnc") or tok == "Xkasmvnc":
                insert_at = idx + 1
                if insert_at < len(out) and out[insert_at].startswith(":"):
                    insert_at += 1
                break
        out[insert_at:insert_at] = ["-geometry", geom]
    return shlex.join(out)

base_exec = ""
if unit_path.is_file():
    raw = unit_path.read_text(encoding="utf-8")
    lines = raw.splitlines(keepends=True)
    in_service = False
    i = 0
    found = None
    while i < len(lines):
        raw_line = lines[i].rstrip("\r\n")
        stripped = raw_line.lstrip()
        if stripped.startswith("[") and stripped.rstrip().endswith("]"):
            in_service = (stripped.rstrip() == "[Service]")
            i += 1
            continue
        if in_service and stripped.startswith("ExecStart="):
            start = i
            rhs = stripped[len("ExecStart="):]
            parts = []
            cur = rhs
            while True:
                if cur.endswith("\\"):
                    parts.append(cur[:-1])
                    i += 1
                    while i < len(lines):
                        nxt_raw = lines[i].rstrip("\r\n")
                        nxt_stripped = nxt_raw.lstrip()
                        if nxt_stripped.startswith("#") or nxt_stripped.startswith(";"):
                            i += 1
                            continue
                        cur = nxt_raw
                        break
                    else:
                        break
                else:
                    parts.append(cur)
                    i += 1
                    break
            end = i
            cmd = " ".join(p.strip() for p in parts if p.strip()).strip()
            if cmd:
                found = (start, end, cmd)
                break
            continue
        i += 1
    if found is not None:
        start, end, parsed_cmd = found
        normalized = ensure_flags(parsed_cmd)
        base_exec = normalized
        if normalized != parsed_cmd:
            new_raw = "".join(lines[:start] + [f"ExecStart={normalized}\n"] + lines[end:])
            if new_raw != raw:
                atomic_write(unit_path, new_raw, 0o644)

if lock_std:
    target_exec = lock_geometry(base_exec, "1920x1080") or lock_geometry(fallback_exec, "1920x1080")
    desired_dropin = f"[Service]\nExecStart=\nExecStart={target_exec}\n"
    existing_dropin = None
    if dropin_path.is_file():
        try:
            existing_dropin = dropin_path.read_text(encoding="utf-8")
        except OSError:
            existing_dropin = None
    if existing_dropin != desired_dropin:
        atomic_write(dropin_path, desired_dropin, 0o644)
PYDISPLAY_UPGRADE
  then
    cage_display_rc=1
  fi
  if sudo test -s "$cage_display_marker"; then
    cage_start_units_changed=1
  fi
  sudo rm -f "$cage_display_marker"
  if [ "$cage_display_rc" -ne 0 ]; then
    exit "$cage_display_rc"
  fi
  if [ -f /etc/systemd/system/ws-audio.service ] && ! grep -q -- '/usr/local/bin/ws-log-run' /etc/systemd/system/ws-audio.service; then
    sudo sed -i 's|^ExecStart=/usr/bin/pulseaudio |ExecStart=/usr/local/bin/ws-log-run /usr/bin/pulseaudio |g' /etc/systemd/system/ws-audio.service
    cage_start_units_changed=1
  fi
  if [ "$lock_std" = "1" ]; then
    ob_decor="yes"
    ob_max="no"
  else
    ob_decor="no"
    ob_max="yes"
    if [ -e /etc/systemd/system/ws-display.service.d/10-standard-res.conf ]; then
      sudo rm -f /etc/systemd/system/ws-display.service.d/10-standard-res.conf
      cage_start_units_changed=1
    fi
  fi
fi
if [ "$cage_start_units_changed" = "1" ]; then
  sudo systemctl daemon-reload 2>/dev/null || true
fi
cage_browser_env_tmp="$(mktemp)"
printf 'CAGE_LOCK_STANDARD_RESOLUTION=%s\n' "$lock_std" >"$cage_browser_env_tmp"
if ! cmp -s "$cage_browser_env_tmp" /etc/workbench/browser.env 2>/dev/null; then
  sudo install -m 0644 "$cage_browser_env_tmp" /etc/workbench/browser.env
fi
rm -f "$cage_browser_env_tmp"
if [ "$cage_headless_vm" != "1" ]; then
  cage_ob_tmp="$(mktemp)"
  cat >"$cage_ob_tmp" <<OBXML
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>${ob_decor}</decor><maximized>${ob_max}</maximized></application></applications>
</openbox_config>
OBXML
  if ! cmp -s "$cage_ob_tmp" /etc/workbench/openbox.xml 2>/dev/null; then
    sudo install -m 0644 "$cage_ob_tmp" /etc/workbench/openbox.xml
  fi
  rm -f "$cage_ob_tmp"
fi
# Publish per-VM control credentials for the browser process and SSH owner only.
sudo env CAGE_DISPLAY_SCALE="${CAGE_DISPLAY_SCALE:-2}" CAGE_LOCK_STANDARD_RESOLUTION="$lock_std" CAGE_WORKSPACE="$HOME/Workspace" CAGE_USER_HOME="$HOME" python3 - <<'PYCONTROL'
import json, os, secrets, grp, tempfile
from pathlib import Path

def atomic_write(path, content, mode, gid=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        if gid is not None:
            os.chown(tmp, 0, gid)
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

p = Path(os.environ.get('CAGE_BROWSER_CONTROL_PATH', '/etc/workbench/browser-control.json'))
d = None
if p.exists():
    try:
        loaded = json.loads(p.read_text(encoding='utf-8'))
        if isinstance(loaded, dict):
            d = loaded
    except (ValueError, OSError):
        d = None
if not isinstance(d, dict):
    d = {'token': secrets.token_hex(32)}
elif not isinstance(d.get('token'), str) or not d.get('token'):
    d['token'] = secrets.token_hex(32)
scale = 1.5 if os.environ['CAGE_DISPLAY_SCALE'] == '1.5' else 2
d['display_scale'] = scale
# With a settings manager each viewer chooses the density of its own screen.
d['dynamic_scale'] = os.path.exists('/usr/bin/xsettingsd')
d['lock_standard_resolution'] = os.environ.get('CAGE_LOCK_STANDARD_RESOLUTION') == '1'
scale_file = Path(os.environ.get('CAGE_DISPLAY_SCALE_PATH', '/etc/workbench/display-scale'))
atomic_write(scale_file, str(scale) + '\n', 0o644)
d['workspace'] = os.environ['CAGE_WORKSPACE']
gid = None
if os.environ.get('CAGE_SKIP_CHOWN') != '1':
    try:
        gid = grp.getgrnam('webuser').gr_gid
    except KeyError:
        gid = None
atomic_write(p, json.dumps(d), 0o640, gid=gid)
PYCONTROL
if [ "$cage_headless_vm" != "1" ] && id -u webuser >/dev/null 2>&1; then
sudo -u webuser env WS_LANGUAGE="$WS_LANGUAGE" python3 - <<'PYCODE'
import json, os, re
from pathlib import Path
acct = "default"
import tempfile
acct_file = Path("/etc/workbench/browser-account")
if acct_file.exists():
    try:
        raw_acct = acct_file.read_text(encoding="utf-8").strip()
    except OSError:
        raw_acct = ""
    if raw_acct == "default" or re.fullmatch(r"[0-9a-f]{24}", raw_acct):
        acct = raw_acct
profile_base = Path.home() / "profiles" / acct
if acct == "default" and not profile_base.exists() and (Path.home() / "profile").exists():
    profile_base.parent.mkdir(parents=True, exist_ok=True)
    (Path.home() / "profile").rename(profile_base)
p = profile_base / "Default/Preferences"
p.parent.mkdir(parents=True, exist_ok=True)
d = {}
if p.exists():
    try:
        loaded = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            d = loaded
    except (ValueError, OSError):
        d = {}
raw = os.environ["WS_LANGUAGE"].strip()
tags = [t.split(";", 1)[0].strip() for t in raw.split(",") if t.strip()] or ["en-US"]
primary = tags[0]
base = primary.split("-", 1)[0].lower()
chain = []
def push(item):
    if item and not any(x.lower() == item.lower() for x in chain):
        chain.append(item)
for t in tags:
    push(t)
if "-" in primary:
    push(base)
if base != "en":
    push("en-US")
    push("en")
expanded = ",".join(chain)
if not isinstance(d.get("intl"), dict):
    d["intl"] = {}
d["intl"]["accept_languages"] = expanded
d["intl"]["selected_languages"] = expanded
if not isinstance(d.get("translate"), dict):
    d["translate"] = {}
d["translate"]["enabled"] = False
d["credentials_enable_service"] = False
if not isinstance(d.get("profile"), dict):
    d["profile"] = {}
d["profile"]["password_manager_enabled"] = False
fd, tmp = tempfile.mkstemp(prefix=".Preferences.", suffix=".tmp", dir=str(p.parent))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(d))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, str(p))
except BaseException:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PYCODE
fi
sudo sed -i '/host\.lima\.internal/d' /etc/hosts 2>/dev/null || true
if [ "$cage_headless_vm" = "1" ]; then
  sudo systemctl stop ws-browser ws-window-manager ws-display ws-audio 2>/dev/null || true
  sudo systemctl reset-failed ws-audio ws-display ws-window-manager ws-browser 2>/dev/null || true
  sudo env CAGE_HEADLESS_VM=1 python3 /usr/local/lib/ws-wait-services.py --headless
else
  sudo systemctl reset-failed ws-audio ws-display ws-window-manager ws-browser 2>/dev/null || true
  if [ -f /etc/systemd/system/ws-audio.service ]; then
    sudo systemctl start ws-audio 2>/dev/null || true
  fi
  sudo systemctl restart ws-display ws-window-manager ws-browser
  sudo python3 /usr/local/lib/ws-wait-services.py
fi
if command -v code-server >/dev/null 2>&1; then
  sudo systemctl reset-failed ws-ide 2>/dev/null || true
  # Lazy-start ws-ide on demand via ensureGuestIDERunning; only reload if already active.
  if sudo systemctl is-active --quiet ws-ide 2>/dev/null; then
    sudo systemctl restart ws-ide || true
  fi
fi
# Ensure Docker remains socket-activated rather than idling memory at boot.
if systemctl list-unit-files docker.socket >/dev/null 2>&1; then
  sudo systemctl disable docker.service >/dev/null 2>&1 || true
  sudo systemctl enable docker.socket >/dev/null 2>&1 || true
fi
printf 'Services ready. Timezone=%s Locale=%s Browser=%s\n' "$CAGE_TZ" "$CAGE_LOCALE" "$WS_LANGUAGE"
