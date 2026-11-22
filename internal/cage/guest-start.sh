#!/usr/bin/env bash
set -euo pipefail
if [[ ! -x /usr/bin/chromium ]]; then
  echo 'Missing chromium; run cage setup first.' >&2
  exit 1
fi
for app in Xkasmvnc openbox; do
  command -v "$app" >/dev/null || { echo "Missing $app; run cage setup first." >&2; exit 1; }
done
# Only apply Simplified Chinese fallback for Chinese locales/languages.
# Non-Chinese exit regions must not expose CJK SC glyph metrics on English text.
case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in
  zh*|*:zh*)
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
    sudo rm -f /etc/fonts/conf.d/71-reject-cjk-fonts.conf
    sudo tee /etc/fonts/conf.d/71-english-cjk-fallback.conf >/dev/null <<FONTCONFIG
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
    ;;
  ja*|ko*|*:ja*|*:ko*)
    sudo rm -f /etc/fonts/conf.d/71-english-cjk-fallback.conf /etc/fonts/conf.d/71-reject-cjk-fonts.conf
    ;;
  *)
    sudo rm -f /etc/fonts/conf.d/71-english-cjk-fallback.conf
    # Reject CJK font files for non-CJK locales so Canvas/CSS font enumeration
    # does not expose Simplified Chinese fonts on Western exit regions.
    sudo tee /etc/fonts/conf.d/71-reject-cjk-fonts.conf >/dev/null <<'FONTREJECT'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <selectfont>
    <rejectfont>
      <glob>/usr/share/fonts/opentype/noto/*CJK*</glob>
      <glob>/usr/share/fonts/truetype/noto/*CJK*</glob>
      <glob>/usr/share/fonts/*/*Noto*CJK*</glob>
    </rejectfont>
  </selectfont>
</fontconfig>
FONTREJECT
    ;;
esac
if sudo test -f /root/.ws-image.json 2>/dev/null; then
  sudo chmod 0700 /root 2>/dev/null || true
  sudo chmod 0600 /root/.ws-image.json 2>/dev/null || true
fi
mkdir -p "$HOME/.config/workbench" "$HOME/Workspace"
chmod 700 "$HOME/.config/workbench"
if [ "$PWD" != "$HOME/Workspace" ] && ! mountpoint -q "$HOME/Workspace" 2>/dev/null; then
  sudo mount --bind "$PWD" "$HOME/Workspace" 2>/dev/null || true
fi
# Re-attach fstab virtiofs project submounts when shadowed by the userdata home bind-mount.
if [ -r /etc/fstab ] && mountpoint -q "$HOME" 2>/dev/null; then
  home_dev="$(stat -c %d "$HOME" 2>/dev/null || true)"
  while read -r fstab_src fstab_tgt fstab_type _fstab_rest; do
    case "$fstab_src" in
      ''|\#*) continue ;;
    esac
    [ "$fstab_type" = virtiofs ] || continue
    case "$fstab_tgt" in
      *'\040'*) fstab_tgt="$(printf '%b' "$fstab_tgt")" ;;
    esac
    case "$fstab_tgt" in
      "$HOME"/*)
        tgt_dev="$(stat -c %d "$fstab_tgt" 2>/dev/null || true)"
        if [ -n "$home_dev" ] && { [ -z "$tgt_dev" ] || [ "$tgt_dev" = "$home_dev" ]; }; then
          sudo mkdir -p "$fstab_tgt"
          if [ "$(dirname "$fstab_tgt")" = "$HOME/Projects" ]; then
            sudo chown "$(id -u):$(id -g)" "$HOME/Projects" 2>/dev/null || true
          fi
          sudo chown "$(id -u):$(id -g)" "$fstab_tgt" 2>/dev/null || true
          sudo mount -t virtiofs -o rw,relatime "$fstab_src" "$fstab_tgt" 2>/dev/null || true
        fi
        ;;
    esac
  done < /etc/fstab
fi
if [ ! -s "$HOME/.config/workbench/browser-password" ]; then
  (umask 077; od -An -N4 -tx1 /dev/urandom | tr -d ' \n' > "$HOME/.config/workbench/browser-password")
fi
sudo install -d -o webuser -g webuser -m 0700 /home/webuser/.vnc
cat "$HOME/.config/workbench/browser-password" | sudo -u webuser sh -c 'umask 077; /usr/bin/python3 /usr/local/lib/ws-vnc-passwd.py > "$HOME/.vnc/passwd"'
sudo systemctl stop ws-browser || true
# Existing images may predate the explicit locale dependency. The scoped
# maintenance channel can install it while business networking stays closed.
if ! dpkg-query -W -f='${Status}' chromium-l10n 2>/dev/null | grep -qx 'install ok installed'; then
  # APT can reuse an empty Packages file after an InRelease cache hit. Clear
  # empty package indexes under APT's lists lock so they are fetched again.
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
    -o 'APT::Update::Pre-Invoke::=find /var/lib/apt/lists -maxdepth 1 -type f -name "*_Packages*" -empty -delete' \
    -o APT::Update::Error-Mode=any update </dev/null
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get install -y --no-install-recommends --no-remove chromium-l10n </dev/null
fi
# Publish per-VM control credentials for the browser process and SSH owner only.
sudo env CAGE_DISPLAY_SCALE="${CAGE_DISPLAY_SCALE:-2}" CAGE_WORKSPACE="$PWD" CAGE_USER_HOME="$HOME" python3 - <<'PYCONTROL'
import json, os, secrets, grp
from pathlib import Path
p=Path('/etc/workbench/browser-control.json')
d=json.loads(p.read_text()) if p.exists() else {'token':secrets.token_hex(32)}
scale = 1.5 if os.environ['CAGE_DISPLAY_SCALE'] == '1.5' else 2
d['display_scale'] = scale
# With a settings manager each viewer chooses the density of its own screen.
d['dynamic_scale'] = os.path.exists('/usr/bin/xsettingsd')
scale_file = Path('/etc/workbench/display-scale')
scale_file.write_text(str(scale) + '\n')
scale_file.chmod(0o644)
d['workspace']=os.environ['CAGE_WORKSPACE']
p.write_text(json.dumps(d))
p.chmod(0o640)
os.chown(p,0,grp.getgrnam('webuser').gr_gid)
PYCONTROL
sudo -u webuser env WS_LANGUAGE="$WS_LANGUAGE" python3 - <<'PYCODE'
import json, os
from pathlib import Path
p = Path.home() / "profile/Default/Preferences"
p.parent.mkdir(parents=True, exist_ok=True)
d = json.loads(p.read_text()) if p.exists() else {}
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
d.setdefault("intl", {})["accept_languages"] = expanded
d["intl"]["selected_languages"] = expanded
d.setdefault("translate", {})["enabled"] = False
d["credentials_enable_service"] = False
d.setdefault("profile", {})["password_manager_enabled"] = False
p.write_text(json.dumps(d))
PYCODE
sudo systemctl reset-failed ws-display ws-window-manager ws-browser 2>/dev/null || true
sudo sed -i '/host\.lima\.internal/d' /etc/hosts 2>/dev/null || true
sudo systemctl restart ws-display ws-window-manager ws-browser
sudo python3 /usr/local/lib/ws-wait-services.py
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
