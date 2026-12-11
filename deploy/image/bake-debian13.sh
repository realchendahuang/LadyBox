#!/usr/bin/env bash
# Builds a pre-baked Debian 13 (trixie) ARM64 golden cloud image for LadyBox
# without requiring nested KVM (uses qemu-nbd + chroot on an arm64 Linux runner).
#
# Usage:
#   sudo bash deploy/image/bake-debian13.sh [arm64] [output_dir]
set -euo pipefail

ARCH="${1:-$(dpkg --print-architecture)}"
OUT_DIR="${2:-${PWD}/dist/guest-image}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DEFAULT_IMAGE_VERSION="0.1.8"
if [[ -f "${REPO_ROOT}/VERSION" ]]; then
  repo_version="$(tr -d ' \t\r\n' < "${REPO_ROOT}/VERSION")"
  if [[ -n "$repo_version" ]]; then
    DEFAULT_IMAGE_VERSION="$repo_version"
  fi
fi
RELEASE_TAG="${LADYBOX_IMAGE_VERSION:-${DEFAULT_IMAGE_VERSION}}"
BASE_BUILD="20260712-2537"

case "$ARCH" in
  arm64)
    BASE_FILE="debian-13-genericcloud-arm64-${BASE_BUILD}.qcow2"
    BASE_SHA512="8543d795f2fde630eb66c492f245a8c1da19dedc636e0a8e7b3d0f95920e1a05aa911ef2d82d177d41cc53ced5fccbd2a3945d07fa5e15018914c4d864bb07ed"
    MISE_ARCH="arm64"
    ;;
  *)
    echo "Unsupported architecture: $ARCH (expected arm64)" >&2
    exit 1
    ;;
esac

# shellcheck disable=SC1091
. "${REPO_ROOT}/internal/cage/tool-versions.env"

BASE_URL="https://cloud.debian.org/images/cloud/trixie/${BASE_BUILD}/${BASE_FILE}"
OUT_IMAGE="${OUT_DIR}/ladybox-debian-13-${ARCH}.qcow2"

WORK_DIR="$(mktemp -d)"
MNT_DIR="${WORK_DIR}/mnt"
NBD_DEV=""

cleanup() {
  set +e
  for mp in dev/pts dev proc sys run etc/resolv.conf; do
    if mountpoint -q "${MNT_DIR}/${mp}" 2>/dev/null; then
      umount -lf "${MNT_DIR}/${mp}" >/dev/null 2>&1 || true
    fi
  done
  if mountpoint -q "${MNT_DIR}/boot/efi" 2>/dev/null; then
    umount -lf "${MNT_DIR}/boot/efi" >/dev/null 2>&1 || true
  fi
  if mountpoint -q "${MNT_DIR}" 2>/dev/null; then
    umount -lf "${MNT_DIR}" >/dev/null 2>&1 || true
  fi
  if [[ -n "$NBD_DEV" ]]; then
    qemu-nbd -d "$NBD_DEV" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

for cmd in curl qemu-img qemu-nbd chroot partprobe sha512sum sha256sum; do
  command -v "$cmd" >/dev/null || { echo "Missing required host tool: $cmd" >&2; exit 1; }
done

mkdir -p "$OUT_DIR" "$MNT_DIR"
CACHE_DIR="${LADYBOX_IMAGE_CACHE:-/var/tmp/ladybox-image-cache}"
mkdir -p "$CACHE_DIR"
CACHED_BASE="${CACHE_DIR}/${BASE_FILE}"

if [[ ! -f "$CACHED_BASE" ]] || ! printf '%s  %s\n' "$BASE_SHA512" "$CACHED_BASE" | sha512sum --check --status; then
  rm -f "$CACHED_BASE"
  echo "Downloading pinned Debian 13 cloud image (${ARCH})..."
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 "$BASE_URL" -o "${CACHED_BASE}.part"
  printf '%s  %s\n' "$BASE_SHA512" "${CACHED_BASE}.part" | sha512sum --check --status
  mv -f "${CACHED_BASE}.part" "$CACHED_BASE"
fi

RAW_WORK="${WORK_DIR}/image.raw"
echo "Expanding base image to raw workspace..."
qemu-img convert -f qcow2 -O raw "$CACHED_BASE" "$RAW_WORK"
qemu-img resize -f raw "$RAW_WORK" 12G

modprobe nbd max_part=8
for dev in /dev/nbd{0..15}; do
  [[ -e "$dev" ]] || continue
  if ! grep -q '^0$' "/sys/block/${dev##*/}/size" 2>/dev/null; then
    continue
  fi
  if qemu-nbd -c "$dev" -f raw "$RAW_WORK" 2>/dev/null; then
    NBD_DEV="$dev"
    break
  fi
done
if [[ -z "$NBD_DEV" ]]; then
  echo "No free /dev/nbd device found" >&2
  exit 1
fi

partprobe "$NBD_DEV"
sleep 1

ROOT_PART=""
for candidate in "${NBD_DEV}p1" "${NBD_DEV}p2"; do
  if [[ -b "$candidate" ]] && blkid -o value -s TYPE "$candidate" 2>/dev/null | grep -qx 'ext4'; then
    ROOT_PART="$candidate"
    break
  fi
done
if [[ -z "$ROOT_PART" ]]; then
  echo "Could not locate Debian ext4 root partition on $NBD_DEV" >&2
  exit 1
fi

if command -v growpart >/dev/null 2>&1; then
  part_num="${ROOT_PART#"${NBD_DEV}"p}"
  growpart "$NBD_DEV" "$part_num" || true
fi
e2fsck -f -p "$ROOT_PART" || true
resize2fs "$ROOT_PART"

mount "$ROOT_PART" "$MNT_DIR"
for mp in dev dev/pts proc sys run; do
  mkdir -p "${MNT_DIR}/${mp}"
  mount --bind "/${mp}" "${MNT_DIR}/${mp}"
done

mkdir -p "${MNT_DIR}/etc"
touch "${MNT_DIR}/etc/resolv.conf"
mount --bind /etc/resolv.conf "${MNT_DIR}/etc/resolv.conf"

# Prevent daemon auto-start inside chroot.
cat > "${MNT_DIR}/usr/sbin/policy-rc.d" <<'POLICY'
#!/bin/sh
exit 101
POLICY
chmod 0755 "${MNT_DIR}/usr/sbin/policy-rc.d"

GH_SHA256="$CAGE_GH_ARM64_SHA256"
MISE_SHA256="$CAGE_MISE_ARM64_SHA256"
KASMVNC_SHA256="$CAGE_KASMVNC_ARM64_SHA256"
CODE_SERVER_SHA256="$CAGE_CODE_SERVER_ARM64_SHA256"
CLAUDE_EXT_SHA256="$CAGE_CLAUDE_EXT_ARM64_SHA256"
VSIX_ARCH="arm64"
GUESTD_ARCH="aarch64"

# Pre-install ws-sessiond and ws-account-ns into the golden image so first boot
# has structured guest RPC and per-account Linux namespace isolation ready immediately.
install -d -m 0755 "${MNT_DIR}/usr/local/libexec"
GUESTD_GZ="${REPO_ROOT}/internal/guestd/assets/ws-sessiond.Linux-${GUESTD_ARCH}.gz"
if [[ ! -f "$GUESTD_GZ" ]]; then
  echo "Missing required prebuilt ws-sessiond asset: $GUESTD_GZ (build ./cmd/ws-sessiond first)" >&2
  exit 1
fi
gzip -dc "$GUESTD_GZ" > "${MNT_DIR}/usr/local/libexec/ws-sessiond"
chmod 0755 "${MNT_DIR}/usr/local/libexec/ws-sessiond"
if [[ ! -f "${REPO_ROOT}/internal/cage/ws-account-ns.py" ]]; then
  echo "Missing required ws-account-ns helper: ${REPO_ROOT}/internal/cage/ws-account-ns.py" >&2
  exit 1
fi
install -m 0755 "${REPO_ROOT}/internal/cage/ws-account-ns.py" "${MNT_DIR}/usr/local/libexec/ws-account-ns"

echo "Provisioning pre-baked Debian 13 packages inside chroot..."
chroot "$MNT_DIR" /usr/bin/env -i \
  HOME=/root \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  DEBIAN_FRONTEND=noninteractive \
  ARCH="$ARCH" \
  MISE_ARCH="$MISE_ARCH" \
  VSIX_ARCH="$VSIX_ARCH" \
  CAGE_MISE_VERSION="$CAGE_MISE_VERSION" \
  MISE_SHA256="$MISE_SHA256" \
  CAGE_GH_VERSION="$CAGE_GH_VERSION" \
  GH_SHA256="$GH_SHA256" \
  CAGE_KASMVNC_VERSION="$CAGE_KASMVNC_VERSION" \
  KASMVNC_SHA256="$KASMVNC_SHA256" \
  CAGE_CODE_SERVER_VERSION="$CAGE_CODE_SERVER_VERSION" \
  CODE_SERVER_SHA256="$CODE_SERVER_SHA256" \
  CAGE_CLAUDE_CODE_VERSION="$CAGE_CLAUDE_CODE_VERSION" \
  CAGE_CLAUDE_EXT_VERSION="$CAGE_CLAUDE_EXT_VERSION" \
  CLAUDE_EXT_SHA256="$CLAUDE_EXT_SHA256" \
  RELEASE_TAG="$RELEASE_TAG" \
  BASE_BUILD="$BASE_BUILD" \
  /bin/bash -seu <<'CHROOT_SETUP'
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates locales tzdata openssh-server tmux \
  git curl jq zsh wget build-essential pkgconf patch \
  ripgrep fd-find htop unzip zip \
  libssl-dev libreadline-dev zlib1g-dev libyaml-dev libffi-dev \
  python3 python3-pip python3-venv python3-dev \
  fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
  fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea \
  xvfb xauth openbox xdg-utils x11-xserver-utils xdotool \
  libgtk-3-0 python3-gi gir1.2-gtk-3.0 xsettingsd \
  pulseaudio pulseaudio-utils

# Use Debian Chromium + chromium-l10n so --load-extension and locale bundles
# stay consistent without Chrome 137+ breakage.
apt-get install -y --no-install-recommends chromium chromium-l10n

# NodeSource 24 LTS repository
install -m 0755 -d /etc/apt/keyrings
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc
chmod a+r /etc/apt/keyrings/nodesource.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodejs

# Docker CE official repository
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable" > /etc/apt/sources.list.d/docker.list

apt-get update
apt-get install -y --no-install-recommends \
  nodejs \
  docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-buildx-plugin pigz

# GitHub CLI pinned .deb
tmp_gh="$(mktemp --suffix=.deb)"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://github.com/cli/cli/releases/download/v${CAGE_GH_VERSION}/gh_${CAGE_GH_VERSION}_linux_${ARCH}.deb" -o "$tmp_gh"
printf '%s  %s\n' "$GH_SHA256" "$tmp_gh" | sha256sum --check --status
apt-get install -y --no-install-recommends "$tmp_gh"
rm -f "$tmp_gh"

# KasmVNC pinned .deb (Debian Trixie)
tmp_kasm="$(mktemp --suffix=.deb)"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://github.com/kasmtech/KasmVNC/releases/download/v${CAGE_KASMVNC_VERSION}/kasmvncserver_debian_trixie_${CAGE_KASMVNC_VERSION}_${ARCH}.deb" -o "$tmp_kasm"
printf '%s  %s\n' "$KASMVNC_SHA256" "$tmp_kasm" | sha256sum --check --status
apt-get install -y --no-install-recommends "$tmp_kasm"
rm -f "$tmp_kasm"

# mise pinned tarball -> /usr/local/bin/mise
tmp_mise="$(mktemp --suffix=.tar.gz)"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://github.com/jdx/mise/releases/download/v${CAGE_MISE_VERSION}/mise-v${CAGE_MISE_VERSION}-linux-${MISE_ARCH}.tar.gz" -o "$tmp_mise"
printf '%s  %s\n' "$MISE_SHA256" "$tmp_mise" | sha256sum --check --status
tar -xOzf "$tmp_mise" mise/bin/mise > /usr/local/bin/mise
chmod 0755 /usr/local/bin/mise
rm -f "$tmp_mise"

# Global Claude Code CLI pinned to reproducible release version
npm install --registry=https://registry.npmjs.org --prefix /usr/local --global "@anthropic-ai/claude-code@${CAGE_CLAUDE_CODE_VERSION}"
npm cache clean --force

# Pre-generate mainstream UTF-8 locales so region/timezone switches never block on locale-gen
for loc in "en_US.UTF-8 UTF-8" "en_GB.UTF-8 UTF-8" "ja_JP.UTF-8 UTF-8" "zh_CN.UTF-8 UTF-8" "zh_TW.UTF-8 UTF-8" "ko_KR.UTF-8 UTF-8" "de_DE.UTF-8 UTF-8" "fr_FR.UTF-8 UTF-8"; do
  if ! grep -qxF "$loc" /etc/locale.gen 2>/dev/null; then
    echo "$loc" >> /etc/locale.gen
  fi
done
locale-gen

# code-server pinned .deb + official Anthropic Claude Code VSIX cache
tmp_cs="$(mktemp --suffix=.deb)"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://github.com/coder/code-server/releases/download/v${CAGE_CODE_SERVER_VERSION}/code-server_${CAGE_CODE_SERVER_VERSION}_${ARCH}.deb" -o "$tmp_cs"
printf '%s  %s\n' "$CODE_SERVER_SHA256" "$tmp_cs" | sha256sum --check --status
apt-get install -y --no-install-recommends "$tmp_cs"
rm -f "$tmp_cs"

install -d -m 0755 /usr/local/share/workbench
tmp_vsix="$(mktemp --suffix=.vsix)"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "https://open-vsx.org/api/Anthropic/claude-code/linux-${VSIX_ARCH}/${CAGE_CLAUDE_EXT_VERSION}/file/Anthropic.claude-code-${CAGE_CLAUDE_EXT_VERSION}@linux-${VSIX_ARCH}.vsix" -o "$tmp_vsix"
printf '%s  %s\n' "$CLAUDE_EXT_SHA256" "$tmp_vsix" | sha256sum --check --status
mv -f "$tmp_vsix" /usr/local/share/workbench/anthropic.claude-code.vsix
chmod 0644 /usr/local/share/workbench/anthropic.claude-code.vsix

# Pre-seed offline schema/telemetry defaults for new user homes
install -d -m 0755 /etc/skel/.local/share/code-server/User
cat > /etc/skel/.local/share/code-server/User/settings.json <<'SKEL_IDE'
{
  "json.schemaDownload.enable": false,
  "telemetry.telemetryLevel": "off",
  "telemetry.feedback.enabled": false,
  "update.mode": "none",
  "extensions.autoCheckUpdates": false
}
SKEL_IDE
chmod 0644 /etc/skel/.local/share/code-server/User/settings.json

# Lazy-activate Docker CE via socket to avoid idling dockerd/containerd memory until invoked.
systemctl disable docker.service containerd.service 2>/dev/null || true
systemctl enable docker.socket 2>/dev/null || true

# Enable ws-sessiond (native AF_VSOCK RPC/dial/hostbridge/PTY daemon) on first boot
# before networking/SSH so host control attaches immediately without SSH bootstrap.
cat > /etc/systemd/system/ws-sessiond.service <<'UNIT'
[Unit]
Description=Native Vsock Control Daemon
After=local-fs.target
Before=network.target ssh.service

[Service]
Type=simple
EnvironmentFile=-/etc/workbench/environment
ExecStart=/usr/local/libexec/ws-sessiond --vsock-rpc 9001 --vsock-dial 9002 --vsock-hostbridge 18970 --vsock-pty 9003
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/ws-sessiond.service
install -d -m 0755 /etc/systemd/system/multi-user.target.wants
ln -sf /etc/systemd/system/ws-sessiond.service /etc/systemd/system/multi-user.target.wants/ws-sessiond.service
systemctl enable ws-sessiond.service 2>/dev/null || true

# Pre-enable periodic TRIM so sparse VM disks reclaim freed blocks automatically.
systemctl enable fstrim.timer 2>/dev/null || true
for fstrim_unit in /usr/lib/systemd/system/fstrim.timer /lib/systemd/system/fstrim.timer; do
  if [ -f "$fstrim_unit" ]; then
    install -d -m 0755 /etc/systemd/system/timers.target.wants
    ln -sf "$fstrim_unit" /etc/systemd/system/timers.target.wants/fstrim.timer
    break
  fi
done

# Pre-configure lightweight native kernel zram swap (25% RAM capped at 2 GiB, low
# priority, zstd/lz4) so memory balloon tightening does not OOM-kill Chromium,
# Claude Code, or code-server during transient spikes.
install -d -m 0755 /etc/sysctl.d /etc/modules-load.d /usr/local/sbin
cat > /etc/sysctl.d/99-ws-zram.conf <<'SYSCTL'
vm.swappiness = 60
vm.page-cluster = 0
SYSCTL
chmod 0644 /etc/sysctl.d/99-ws-zram.conf

cat > /etc/modules-load.d/ws-tuning.conf <<'MODS'
tcp_bbr
MODS
chmod 0644 /etc/modules-load.d/ws-tuning.conf

cat > /etc/sysctl.d/99-ws-tuning.conf <<'TUNING_SYSCTL'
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
TUNING_SYSCTL
chmod 0644 /etc/sysctl.d/99-ws-tuning.conf

for bg_unit in apt-daily.timer apt-daily-upgrade.timer man-db.timer e2scrub_all.timer systemd-networkd-wait-online.service; do
  systemctl disable --now "$bg_unit" 2>/dev/null || true
  systemctl mask "$bg_unit" 2>/dev/null || ln -sf /dev/null "/etc/systemd/system/$bg_unit"
done

cat > /usr/local/sbin/ws-zram-setup <<'ZRAM_SCRIPT'
#!/bin/sh
set -eu

if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; then
  exit 0
fi

[ -w /proc/sys/vm/swappiness ] && printf '60\n' > /proc/sys/vm/swappiness || true
[ -w /proc/sys/vm/page-cluster ] && printf '0\n' > /proc/sys/vm/page-cluster || true

if [ -w /proc/sys/net/ipv4/tcp_congestion_control ]; then
  modprobe tcp_bbr 2>/dev/null || true
  avail_cc="$(cat /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null || true)"
  case " $avail_cc " in
    *" bbr "*) printf 'bbr\n' > /proc/sys/net/ipv4/tcp_congestion_control 2>/dev/null || true ;;
    *) printf 'cubic\n' > /proc/sys/net/ipv4/tcp_congestion_control 2>/dev/null || true ;;
  esac
fi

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
chmod 0755 /usr/local/sbin/ws-zram-setup

cat > /etc/systemd/system/ws-zram.service <<'UNIT'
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
UNIT
chmod 0644 /etc/systemd/system/ws-zram.service
ln -sf /etc/systemd/system/ws-zram.service /etc/systemd/system/multi-user.target.wants/ws-zram.service
systemctl enable ws-zram.service 2>/dev/null || true

# Optimize ext4 root filesystem mount options (noatime,commit=30); never alter userdata mounts.
if [ -f /etc/fstab ]; then
  python3 - <<'PY_ROOT_FSTAB'
from pathlib import Path
p = Path("/etc/fstab")
raw = p.read_text(encoding="utf-8")
out = []
changed = False
for line in raw.splitlines(keepends=True):
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        out.append(line)
        continue
    parts = stripped.split()
    if len(parts) >= 4 and parts[1] == "/" and parts[2] == "ext4":
        opts = [o for o in parts[3].split(",") if o and o not in ("atime", "relatime", "strictatime")]
        if "noatime" not in opts:
            opts.append("noatime")
        if not any(o.startswith("commit=") for o in opts):
            opts.append("commit=30")
        new_opts = ",".join(opts)
        if new_opts != parts[3]:
            parts[3] = new_opts
            changed = True
            eol = "\n" if line.endswith("\n") else ""
            out.append(" ".join(parts) + eol)
            continue
    out.append(line)
if changed:
    p.write_text("".join(out), encoding="utf-8")
PY_ROOT_FSTAB
fi

# Allow virtiofs-shared host repositories whose host UID differs from the guest user.
git config --system --add safe.directory '*'

# Avoid shipping a uniform enterprise-managed /etc/claude-code/managed-settings.json
# fingerprint across every guest; per-account preferences stay under user config.
rm -rf /etc/claude-code

# Chromium symlinks expected by external CLI wrappers
mkdir -p /opt/google/chrome
for alias in /usr/bin/google-chrome /usr/bin/google-chrome-stable /opt/google/chrome/chrome; do
  if [ ! -e "$alias" ] && [ ! -L "$alias" ]; then
    ln -s /usr/bin/chromium "$alias"
  fi
done

# SSH host keys regenerate uniquely per cloned VM on first boot
install -d -m 0755 /etc/systemd/system/ssh.service.d
printf '[Service]\nExecStartPre=\nExecStartPre=/usr/bin/ssh-keygen -A\nExecStartPre=/usr/sbin/sshd -t\n' > /etc/systemd/system/ssh.service.d/10-hostkeys.conf
rm -f /etc/ssh/ssh_host_*

# VM-local build/dependency cache environment defaults
cat > /etc/profile.d/agent-vm-cache.sh <<'CACHE'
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
CACHE
chmod 0644 /etc/profile.d/agent-vm-cache.sh
if [ -f /etc/zsh/zshenv ] && ! grep -q '/etc/profile.d/agent-vm-cache.sh' /etc/zsh/zshenv; then
  echo '. /etc/profile.d/agent-vm-cache.sh' >> /etc/zsh/zshenv
fi
if [ -f /etc/bash.bashrc ] && ! grep -q '/etc/profile.d/agent-vm-cache.sh' /etc/bash.bashrc; then
  echo '. /etc/profile.d/agent-vm-cache.sh' >> /etc/bash.bashrc
fi

# Bake prebaked marker under root's 0700 home so non-root processes cannot even stat() its existence.
chmod 0700 /root
rm -f /etc/ladybox-image.json
cat > /root/.ws-image.json <<MARKER
{
  "distro": "debian-13",
  "version": "${RELEASE_TAG}",
  "base_build": "${BASE_BUILD}",
  "arch": "${ARCH}",
  "claude_code": "${CAGE_CLAUDE_CODE_VERSION}",
  "code_server": "${CAGE_CODE_SERVER_VERSION}",
  "claude_ext": "${CAGE_CLAUDE_EXT_VERSION}",
  "baked_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
MARKER
chmod 0600 /root/.ws-image.json

# Clean temporary/instance identity files
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /root/.npm /root/.cache
: > /etc/machine-id
if [ -e /var/lib/dbus/machine-id ] && [ ! -L /var/lib/dbus/machine-id ]; then
  rm -f /var/lib/dbus/machine-id
  ln -sf /etc/machine-id /var/lib/dbus/machine-id
fi
cloud-init clean --logs || true
CHROOT_SETUP

rm -f "${MNT_DIR}/usr/sbin/policy-rc.d"

# Export direct-boot Linux kernel, initrd, and verified boot.json alongside the
# golden qcow2 image so VZLinuxBootLoader can skip UEFI/GRUB on first boot.
KERNEL_OUT_DIR="${OUT_DIR}/kernel"
rm -rf "$KERNEL_OUT_DIR"
mkdir -p "$KERNEL_OUT_DIR"
VML_SRC=""
if [[ -L "${MNT_DIR}/boot/vmlinuz" || -f "${MNT_DIR}/boot/vmlinuz" ]]; then
  vml_target="$(readlink "${MNT_DIR}/boot/vmlinuz" 2>/dev/null || true)"
  if [[ -n "$vml_target" ]]; then
    vml_target="${vml_target#/}"
    if [[ -f "${MNT_DIR}/boot/${vml_target}" ]]; then
      VML_SRC="${MNT_DIR}/boot/${vml_target}"
    elif [[ -f "${MNT_DIR}/${vml_target}" ]]; then
      VML_SRC="${MNT_DIR}/${vml_target}"
    fi
  fi
fi
if [[ -z "$VML_SRC" ]]; then
  vml_candidates=()
  for f in "${MNT_DIR}"/boot/vmlinuz-*; do
    [[ -f "$f" && ! -L "$f" ]] || continue
    case "$f" in
      *.old) continue ;;
    esac
    vml_candidates+=("$f")
  done
  if [[ ${#vml_candidates[@]} -gt 0 ]]; then
    VML_SRC="$(printf '%s\n' "${vml_candidates[@]}" | sort -V | tail -n 1)"
  fi
fi
if [[ -z "$VML_SRC" || ! -f "$VML_SRC" ]]; then
  echo "Could not locate Linux kernel image under ${MNT_DIR}/boot/" >&2
  exit 1
fi
KVER="$(basename "$VML_SRC")"
KVER="${KVER#vmlinuz-}"
IRD_SRC="${MNT_DIR}/boot/initrd.img-${KVER}"
cp -L "$VML_SRC" "${KERNEL_OUT_DIR}/vmlinuz"
chmod 0644 "${KERNEL_OUT_DIR}/vmlinuz"
VML_SHA256="$(sha256sum "${KERNEL_OUT_DIR}/vmlinuz" | awk '{print $1}')"
IRD_SHA256=""
if [[ -f "$IRD_SRC" ]]; then
  cp -L "$IRD_SRC" "${KERNEL_OUT_DIR}/initrd.img"
  chmod 0644 "${KERNEL_OUT_DIR}/initrd.img"
  IRD_SHA256="$(sha256sum "${KERNEL_OUT_DIR}/initrd.img" | awk '{print $1}')"
fi
ROOT_PARTUUID="$(blkid -s PARTUUID -o value "$ROOT_PART" 2>/dev/null || true)"
ROOT_UUID="$(blkid -s UUID -o value "$ROOT_PART" 2>/dev/null || true)"
ROOT_ARG=""
CMDLINE=""
if [[ -n "$ROOT_PARTUUID" ]]; then
  ROOT_ARG="PARTUUID=${ROOT_PARTUUID}"
elif [[ -n "$ROOT_UUID" ]]; then
  ROOT_ARG="UUID=${ROOT_UUID}"
fi
if [[ -n "$ROOT_ARG" ]]; then
  CMDLINE="root=${ROOT_ARG} rw console=hvc0 quiet loglevel=3 systemd.show_status=auto rd.udev.log_level=3 audit=0 nowatchdog"
fi
cat > "${KERNEL_OUT_DIR}/boot.json" <<BOOT_JSON
{
  "kernel_version": "${KVER}",
  "root_device": "${ROOT_ARG}",
  "cmdline": "${CMDLINE}",
  "vmlinuz_sha256": "${VML_SHA256}",
  "initrd_sha256": "${IRD_SHA256}",
  "extracted_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
BOOT_JSON
chmod 0644 "${KERNEL_OUT_DIR}/boot.json"

fstrim -v "$MNT_DIR" || true

for mp in etc/resolv.conf run sys proc dev/pts dev; do
  umount -lf "${MNT_DIR}/${mp}" >/dev/null 2>&1 || true
done
umount "$MNT_DIR"
qemu-nbd -d "$NBD_DEV"
NBD_DEV=""

echo "Converting to compressed qcow2: ${OUT_IMAGE}..."
qemu-img convert -f raw -O qcow2 -c "$RAW_WORK" "${OUT_IMAGE}.tmp"
mv -f "${OUT_IMAGE}.tmp" "$OUT_IMAGE"

(
  cd "$OUT_DIR"
  sha256sum "$(basename "$OUT_IMAGE")" > "$(basename "$OUT_IMAGE").sha256"
  sha512sum "$(basename "$OUT_IMAGE")" > "$(basename "$OUT_IMAGE").sha512"
)

echo "Built pre-baked image: $OUT_IMAGE"
