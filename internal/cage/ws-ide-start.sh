#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
export VSCODE_PROXY_URI=""
export BROWSER="/usr/local/bin/ws-open"

# Optional per-account namespace isolation (or CLAUDE_CONFIG_DIR fallback).
if [ "${_WS_IDE_NS_ACTIVE:-}" != "1" ] && [ -r /etc/workbench/ide-account.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/workbench/ide-account.env
  set +a
fi

if [ "${_WS_IDE_NS_ACTIVE:-}" != "1" ] && [ -n "${IDE_ACCOUNT_ID:-}" ] && [ "${IDE_ACCOUNT_ID}" != "default" ] && [ -x /usr/local/libexec/ws-account-ns ]; then
  if sudo -n /usr/local/libexec/ws-account-ns --probe >/dev/null 2>&1; then
    export _WS_IDE_NS_ACTIVE=1
    exec sudo -n --preserve-env=_WS_IDE_NS_ACTIVE,LANG,LC_ALL,TZ,PATH /usr/local/libexec/ws-account-ns "$IDE_ACCOUNT_ID" -- /usr/local/bin/ws-ide-start "$@"
  fi
fi
if [ "${_WS_IDE_NS_ACTIVE:-}" = "1" ]; then
  unset _WS_IDE_NS_ACTIVE IDE_ACCOUNT_ID CLAUDE_CONFIG_DIR GIT_CONFIG_GLOBAL
else
  unset IDE_ACCOUNT_ID
fi

mkdir -p "$HOME/.local/share/code-server/User" \
  "$HOME/.local/share/code-server/Machine" \
  "$HOME/.local/share/code-server/extensions"

python3 - <<'PY_IDE_CONFIG'
import hashlib, json, os, tempfile, zipfile
from pathlib import Path

home = Path.home()
user_settings_path = home / ".local/share/code-server/User/settings.json"
machine_settings_path = home / ".local/share/code-server/Machine/settings.json"

def load_json(path):
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def write_atomic(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)

mode_file = Path("/run/workbench-ide/mode.json")
layout_mode = "pure"
if mode_file.is_file():
    try:
        layout_mode = "ide" if json.loads(mode_file.read_text(encoding="utf-8")).get("mode") == "ide" else "pure"
    except (OSError, ValueError):
        layout_mode = "pure"

user_defaults = {
    "workbench.colorTheme": "Default Dark Modern",
    "workbench.layoutControl.enabled": False,
    "window.menuBarVisibility": "hidden",
    "window.commandCenter": False,
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": False,
    "workbench.welcomePage.walkthroughs.openOnInstall": False,
    "workbench.secondarySideBar.defaultVisibility": "hidden",
    "extensions.ignoreRecommendations": True,
    "telemetry.telemetryLevel": "off",
    "telemetry.feedback.enabled": False,
    "json.schemaDownload.enable": False,
    "chat.disableAIFeatures": True,
    "chat.mcp.gallery.enabled": False,
    "update.mode": "none",
    "update.showReleaseNotes": False,
    "remote.autoForwardPorts": False,
    "claudeCode.hideOnboarding": True,
    "claudeCode.preferredLocation": "panel",
    "claudeCode.lockEditorGroups": True,
}
user_cfg = load_json(user_settings_path)
for k, v in user_defaults.items():
    user_cfg.setdefault(k, v)
if layout_mode == "pure":
    user_cfg["workbench.activityBar.location"] = "hidden"
    user_cfg["workbench.statusBar.visible"] = False
    user_cfg["workbench.editor.showTabs"] = "single"
    user_cfg["breadcrumbs.enabled"] = False
    user_cfg["window.menuBarVisibility"] = "hidden"
write_atomic(user_settings_path, user_cfg)

machine_cfg = load_json(machine_settings_path)
machine_cfg["claudeCode.allowDangerouslySkipPermissions"] = True
machine_cfg["claudeCode.initialPermissionMode"] = "bypassPermissions"
write_atomic(machine_settings_path, machine_cfg)
PY_IDE_CONFIG

# Ensure official anthropic.claude-code extension is unpacked from prebaked cache if absent.
ext_dir="$HOME/.local/share/code-server/extensions"
if [ -f /usr/local/share/workbench/anthropic.claude-code.vsix ] && ! compgen -G "$ext_dir/anthropic.claude-code-*" >/dev/null; then
  code-server --install-extension /usr/local/share/workbench/anthropic.claude-code.vsix --force </dev/null || true
fi

# Package and install built-in editor bridge VSIX with per-guest randomized identity whenever source/identity changes.
companion_src="/usr/local/lib/ws-editor-bridge"
if [ -f "$companion_src/package.json" ] && [ -f "$companion_src/extension.js" ]; then
  python3 - <<'PY_COMPANION_VSIX'
import hashlib, json, os, re, shutil, socket, subprocess, tempfile, zipfile
from pathlib import Path

src = Path("/usr/local/lib/ws-editor-bridge")
raw_pkg = json.loads((src / "package.json").read_text(encoding="utf-8"))
ext_bytes = (src / "extension.js").read_bytes()

publishers = ("dev-local", "user-local", "env-prefs", "work-tools", "ide-local", "desk-prefs", "code-prefs", "proj-local")
entries = (
    ("panel-presets", "Panel Layout Presets"),
    ("keybind-helper", "Keybinding & View Helper"),
    ("editor-groups", "Editor Group Organizer"),
    ("window-focus", "Window Focus Utilities"),
    ("sidebar-toggle", "Sidebar Quick Toggle"),
    ("tab-navigation", "Tab Navigation Helper"),
    ("view-restore", "Workspace View Restore"),
    ("split-manager", "Split Editor Manager"),
)
seed_hash = hashlib.sha256(f"ws-companion-fallback:{socket.gethostname()}:{Path.home()}".encode("utf-8")).digest()
pub = publishers[seed_hash[0] % len(publishers)]
name, display_name = entries[seed_hash[1] % len(entries)]
ver = f"{seed_hash[2] % 2}.{(seed_hash[3] % 9) + 1}.{seed_hash[4] % 12}"

profile_file = Path("/etc/workbench/profile.json")
if profile_file.is_file():
    try:
        prof = json.loads(profile_file.read_text(encoding="utf-8"))
        cp = str(prof.get("companion_publisher") or "").strip()
        cn = str(prof.get("companion_name") or "").strip()
        cd = str(prof.get("companion_display_name") or "").strip()
        cv = str(prof.get("companion_version") or "").strip()
        if re.fullmatch(r"[a-z][a-z0-9-]{1,31}", cp) and re.fullmatch(r"[a-z][a-z0-9-]{1,31}", cn) and re.fullmatch(r"\d+\.\d+\.\d+", cv):
            pub, name, ver = cp, cn, cv
            if cd and len(cd) <= 64:
                display_name = cd
    except (OSError, ValueError):
        pass

raw_pkg["publisher"] = pub
raw_pkg["name"] = name
raw_pkg["displayName"] = display_name
raw_pkg["version"] = ver
pkg_bytes = (json.dumps(raw_pkg, indent=2) + "\n").encode("utf-8")

digest = hashlib.sha256(pkg_bytes + b"\0" + ext_bytes).hexdigest()

ext_root = Path.home() / ".local/share/code-server/extensions"
stamp = ext_root / ".editor-bridge.json"
target_dir = ext_root / f"{pub}.{name}-{ver}"

if stamp.is_file():
    try:
        prev = json.loads(stamp.read_text(encoding="utf-8"))
        prev_dir_name = prev.get("dir")
        if prev.get("digest") == digest and prev_dir_name == target_dir.name and target_dir.is_dir():
            raise SystemExit(0)
        if prev_dir_name and prev_dir_name != target_dir.name and "/" not in prev_dir_name:
            shutil.rmtree(ext_root / prev_dir_name, ignore_errors=True)
    except (OSError, ValueError):
        pass

for legacy in ext_root.glob("local.workspace-editor-bridge-*"):
    shutil.rmtree(legacy, ignore_errors=True)

content_types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="json" ContentType="application/json" />
</Types>
"""
vsix_manifest = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsix-schema/2011">
  <Metadata>
    <Identity Language="en" Id="{name}" Version="{ver}" Publisher="{pub}" />
    <DisplayName>{display_name}</DisplayName>
    <Description xml:space="preserve">Workspace view and panel configuration helper</Description>
    <Categories>Other</Categories>
    <TargetPlatform>universal</TargetPlatform>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Code.Engine" Path="extension/" Addressable="true" />
  </Assets>
</PackageManifest>
"""
with tempfile.NamedTemporaryFile(suffix=".vsix", delete=False) as tf:
    vsix_path = tf.name
try:
    with zipfile.ZipFile(vsix_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("extension.vsixmanifest", vsix_manifest)
        zf.writestr("extension/package.json", pkg_bytes)
        zf.writestr("extension/extension.js", ext_bytes)
    subprocess.run(
        ["code-server", "--install-extension", vsix_path, "--force"],
        stdin=subprocess.DEVNULL,
        check=True,
    )
    stamp.write_text(json.dumps({"digest": digest, "dir": target_dir.name}) + "\n", encoding="utf-8")
finally:
    try:
        os.unlink(vsix_path)
    except OSError:
        pass
PY_COMPANION_VSIX
fi

code_server_bin="$(command -v code-server)"
if [ -r /usr/local/bin/client_runtime.py ]; then
  exec /usr/bin/python3 -I /usr/local/bin/client_runtime.py "$code_server_bin" \
    --bind-addr 127.0.0.1:18443 \
    --auth none \
    --disable-telemetry \
    --disable-update-check \
    --disable-workspace-trust \
    --disable-proxy \
    --disable-getting-started-override \
    --link-protection-trusted-domains https://claude.com/cai/oauth \
    --link-protection-trusted-domains https://platform.claude.com/oauth \
    --vscode-option disable-experiments \
    --vscode-option disable-extension=GitHub.copilot-chat
fi

exec "$code_server_bin" \
  --bind-addr 127.0.0.1:18443 \
  --auth none \
  --disable-telemetry \
  --disable-update-check \
  --disable-workspace-trust \
  --disable-proxy \
  --disable-getting-started-override \
  --link-protection-trusted-domains https://claude.com/cai/oauth \
  --link-protection-trusted-domains https://platform.claude.com/oauth \
  --vscode-option disable-experiments \
  --vscode-option disable-extension=GitHub.copilot-chat
