#!/usr/bin/env bash
set -euo pipefail
if [[ ! -x /usr/bin/chromium ]]; then
  echo 'Missing chromium; run cage setup first.' >&2
  exit 1
fi
for app in Xkasmvnc openbox; do
  command -v "$app" >/dev/null || { echo "Missing $app; run cage setup first." >&2; exit 1; }
done
# Keep full multi-language desktop fonts available (never reject CJK fonts) so
# international and CJK pages render naturally without synthetic missing-glyph tells.
case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in
  zh*|*:zh*)
    sudo rm -f /etc/fonts/conf.d/71-reject-cjk-fonts.conf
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
  *)
    sudo rm -f /etc/fonts/conf.d/71-english-cjk-fallback.conf /etc/fonts/conf.d/71-reject-cjk-fonts.conf
    ;;
esac
# Enforce mDNS/LLMNR off on every boot even if cloud-init/Lima ran after setup.
if command -v resolvectl >/dev/null 2>&1; then
  for iface in $(resolvectl status 2>/dev/null | sed -n -E 's/^Link +[0-9]+ \(([^)]+)\)/\1/p'); do
    sudo resolvectl mdns "$iface" no 2>/dev/null || true
    sudo resolvectl llmnr "$iface" no 2>/dev/null || true
  done
fi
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
# Always protect shared project .git/hooks & .git/config with read-only bind masks
# against guest-to-host RCE, across both $HOME/Workspace and $HOME/Projects/*,
# regardless of whether $HOME itself is a mountpoint.
protect_git_paths() {
  local proj_dir="$1" git_priv
  [ -d "$proj_dir" ] || return 0
  for git_priv in "$proj_dir/.git/hooks" "$proj_dir/.git/config"; do
    if [ -e "$git_priv" ] && [ ! -L "$git_priv" ] && ! findmnt -n -o OPTIONS --target "$git_priv" 2>/dev/null | tr ',' '\n' | grep -qx ro; then
      if sudo mount --bind "$git_priv" "$git_priv"; then
        if ! sudo mount -o remount,ro,bind "$git_priv"; then
          printf 'Warning: failed to remount %s read-only; rolling back bind mount.\n' "$git_priv" >&2
          sudo umount "$git_priv" 2>/dev/null || sudo umount -l "$git_priv" 2>/dev/null || true
        fi
      else
        printf 'Warning: failed to bind-mount %s for read-only protection.\n' "$git_priv" >&2
      fi
    fi
  done
}
if [ -d "$HOME/Workspace" ]; then
  protect_git_paths "$HOME/Workspace"
fi
if [ -d "$HOME/Projects" ]; then
  for proj_dir in "$HOME/Projects"/*; do
    protect_git_paths "$proj_dir"
  done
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
# Configure display geometry and Openbox window decoration according to LockStandardResolution.
lock_std="${CAGE_LOCK_STANDARD_RESOLUTION:-0}"
sudo install -d -m 0755 /etc/workbench /etc/systemd/system/ws-display.service.d
if [ "$lock_std" = "1" ]; then
  ob_decor="yes"
  ob_max="no"
  sudo tee /etc/systemd/system/ws-display.service.d/10-standard-res.conf >/dev/null <<'DROPIN'
[Service]
ExecStart=
ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 1920x1080 -depth 24 -rfbport 15900 -noWebsocket -interface 127.0.0.1 -localhost -publicIP 127.0.0.1 -nolisten tcp -SecurityTypes VncAuth -PasswordFile /home/webuser/.vnc/passwd -AlwaysShared -FrameRate 60 -DynamicQualityMin 5 -DynamicQualityMax 9 -TreatLossless 9 -RectThreads 0
DROPIN
else
  ob_decor="no"
  ob_max="yes"
  sudo rm -f /etc/systemd/system/ws-display.service.d/10-standard-res.conf
fi
sudo systemctl daemon-reload 2>/dev/null || true
printf 'CAGE_LOCK_STANDARD_RESOLUTION=%s\n' "$lock_std" | sudo tee /etc/workbench/browser.env >/dev/null
sudo chmod 0644 /etc/workbench/browser.env
sudo tee /etc/workbench/openbox.xml >/dev/null <<OBXML
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>${ob_decor}</decor><maximized>${ob_max}</maximized></application></applications>
</openbox_config>
OBXML
# Publish per-VM control credentials for the browser process and SSH owner only.
sudo env CAGE_DISPLAY_SCALE="${CAGE_DISPLAY_SCALE:-2}" CAGE_LOCK_STANDARD_RESOLUTION="$lock_std" CAGE_WORKSPACE="$HOME/Workspace" CAGE_USER_HOME="$HOME" python3 - <<'PYCONTROL'
import json, os, secrets, grp
from pathlib import Path
p=Path('/etc/workbench/browser-control.json')
d=json.loads(p.read_text()) if p.exists() else {'token':secrets.token_hex(32)}
scale = 1.5 if os.environ['CAGE_DISPLAY_SCALE'] == '1.5' else 2
d['display_scale'] = scale
# With a settings manager each viewer chooses the density of its own screen.
d['dynamic_scale'] = os.path.exists('/usr/bin/xsettingsd')
d['lock_standard_resolution'] = os.environ.get('CAGE_LOCK_STANDARD_RESOLUTION') == '1'
scale_file = Path('/etc/workbench/display-scale')
scale_file.write_text(str(scale) + '\n')
scale_file.chmod(0o644)
d['workspace']=os.environ['CAGE_WORKSPACE']
p.write_text(json.dumps(d))
p.chmod(0o640)
os.chown(p,0,grp.getgrnam('webuser').gr_gid)
PYCONTROL
sudo -u webuser env WS_LANGUAGE="$WS_LANGUAGE" python3 - <<'PYCODE'
import json, os, re
from pathlib import Path
acct = "default"
acct_file = Path("/etc/workbench/browser-account")
if acct_file.exists():
    raw_acct = acct_file.read_text().strip()
    if raw_acct == "default" or re.fullmatch(r"[0-9a-f]{24}", raw_acct):
        acct = raw_acct
profile_base = Path.home() / "profiles" / acct
if acct == "default" and not profile_base.exists() and (Path.home() / "profile").exists():
    profile_base.parent.mkdir(parents=True, exist_ok=True)
    (Path.home() / "profile").rename(profile_base)
p = profile_base / "Default/Preferences"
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
sudo systemctl reset-failed ws-audio ws-display ws-window-manager ws-browser 2>/dev/null || true
sudo sed -i '/host\.lima\.internal/d' /etc/hosts 2>/dev/null || true
if [ -f /etc/systemd/system/ws-audio.service ]; then
  sudo systemctl start ws-audio 2>/dev/null || true
fi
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
