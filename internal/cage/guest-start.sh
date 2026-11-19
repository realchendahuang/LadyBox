#!/usr/bin/env bash
set -euo pipefail
# Ubuntu installs or migrates its workbench launcher in the service setup.
if ! cage_is_ubuntu && [[ ! -x /usr/bin/chromium ]]; then
  echo 'Missing chromium; run cage setup first.' >&2
  exit 1
fi
for app in code-server Xtigervnc openbox websockify; do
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
    sudo rm -f /etc/fonts/conf.d/71-english-cjk-fallback.conf
    ;;
esac
mkdir -p "$HOME/.config/workbench" "$HOME/Workspace"
chmod 700 "$HOME/.config/workbench"
if [ "$PWD" != "$HOME/Workspace" ] && ! mountpoint -q "$HOME/Workspace" 2>/dev/null; then
  sudo mount --bind "$PWD" "$HOME/Workspace" 2>/dev/null || true
fi
if [ ! -s "$HOME/.config/workbench/code-server.yaml" ]; then
  (umask 077; printf 'auth: password\npassword: %s\ncert: false\n' "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" > "$HOME/.config/workbench/code-server.yaml")
fi
if [ ! -s "$HOME/.config/workbench/browser-password" ]; then
  (umask 077; od -An -N4 -tx1 /dev/urandom | tr -d ' \n' > "$HOME/.config/workbench/browser-password")
fi
sudo install -d -o webuser -g webuser -m 0700 /home/webuser/.vnc
cat "$HOME/.config/workbench/browser-password" | sudo -u webuser sh -c 'umask 077; tigervncpasswd -f > "$HOME/.vnc/passwd"'
sudo systemctl stop ws-browser || true
# Existing images may predate the explicit locale dependency. The scoped
# maintenance channel can install it while business networking stays closed.
if ! cage_is_ubuntu && ! dpkg-query -W -f='${Status}' chromium-l10n 2>/dev/null | grep -qx 'install ok installed'; then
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
yaml=Path(os.environ['CAGE_USER_HOME']) / '.config/workbench/code-server.yaml'
d['editorPassword']=next(line.split(':',1)[1].strip() for line in yaml.read_text().splitlines() if line.startswith('password:'))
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
sudo systemctl reset-failed ws-display ws-window-manager ws-browser ws-webvnc 2>/dev/null || true
sudo systemctl reset-failed ws-display-governor 2>/dev/null || true
sudo sed -i '/host\.lima\.internal/d' /etc/hosts 2>/dev/null || true
sudo systemctl restart ws-display ws-window-manager ws-browser ws-webvnc
# Seed only appearance settings for a new editor profile. Existing preferences stay intact.
python3 - <<'PYEDITOR'
import shutil
from pathlib import Path
p = Path.home() / '.local/share/code-server/User/settings.json'
if not p.exists():
    p.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile('/etc/workbench/editor-theme.json', p)
PYEDITOR
# Systemd owns the editor independently of the SSH session and restarts crashes.
(umask 077; printf '%s' "$PWD" > "$HOME/.config/workbench/editor-workspace")
if ! systemctl is-active --quiet ws-editor.service; then
  sudo /usr/local/bin/ws-editor-migrate
  sudo systemctl start ws-editor.service
fi
sudo python3 /usr/local/lib/ws-wait-services.py
printf 'Services ready. Timezone=%s Locale=%s Browser=%s\n' "$CAGE_TZ" "$CAGE_LOCALE" "$WS_LANGUAGE"
