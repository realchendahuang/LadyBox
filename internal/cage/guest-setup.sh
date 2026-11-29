#!/usr/bin/env bash
set -euo pipefail
cage_required_pkgs=(locales tzdata openbox xdg-utils x11-xserver-utils xdotool libgtk-3-0 python3-gi gir1.2-gtk-3.0 fonts-noto-cjk fonts-noto-color-emoji fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea xsettingsd)
cage_missing=0
for pkg in "${cage_required_pkgs[@]}"; do
  if [ "$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)" != "install ok installed" ]; then
    cage_missing=1
    break
  fi
done
if [ "$cage_missing" = 1 ]; then
  if ! find /var/lib/apt/lists -maxdepth 1 -type f -name '*_Packages*' -size +0c -print -quit 2>/dev/null | grep -q .; then
    sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
      -o 'APT::Update::Pre-Invoke::=find /var/lib/apt/lists -maxdepth 1 -type f -name "*_Packages*" -empty -delete' \
      -o APT::Update::Error-Mode=any update </dev/null
  fi
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends "${cage_required_pkgs[@]}" </dev/null
fi
if ! id webuser >/dev/null 2>&1; then
  sudo useradd --create-home --shell /bin/bash webuser
fi
if [ -x /usr/local/sbin/ws-bind-userdata ]; then
  sudo /usr/local/sbin/ws-bind-userdata
fi
python3 - <<'CAGE_BROWSER_ACCOUNT'
import os, pwd
account = pwd.getpwnam('webuser')
if account.pw_uid < 1000 or account.pw_uid == os.getuid() or account.pw_dir != '/home/webuser':
    raise SystemExit('The browser requires its own ordinary account and home directory.')
CAGE_BROWSER_ACCOUNT
