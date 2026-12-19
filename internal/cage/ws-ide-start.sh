#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
export VSCODE_PROXY_URI=""
unset SSH_AUTH_SOCK GPG_AGENT_INFO HTTP_PROXY HTTPS_PROXY ALL_PROXY FTP_PROXY GRPC_PROXY NO_PROXY NODE_USE_ENV_PROXY http_proxy https_proxy all_proxy ftp_proxy grpc_proxy no_proxy
export CODE_SERVER_RECONNECTION_GRACE_TIME=45
export VSCODE_RECONNECTION_GRACE_TIME=45000
export BROWSER="/usr/local/bin/ws-open"

# Optional per-account namespace isolation (or CLAUDE_CONFIG_DIR / custom provider slot).
# Parse /etc/workbench/ide-account.env strictly as allowlisted KEY=VALUE data (never shell `source`).
if [ "${_WS_IDE_NS_ACTIVE:-}" != "1" ] && [ -r /etc/workbench/ide-account.env ] && [ ! -L /etc/workbench/ide-account.env ]; then
  while IFS= read -r -d '' _ide_env_key && IFS= read -r -d '' _ide_env_val; do
    export "$_ide_env_key=$_ide_env_val"
  done < <(/usr/bin/python3 -I - <<'PY_READ_IDE_ENV'
import shlex, sys
from pathlib import Path

ALLOWED = {
    "IDE_ACCOUNT_ID",
    "IDE_PROVIDER_ID",
    "IDE_PROVIDER_NAME",
    "CLAUDE_CONFIG_DIR",
    "GIT_CONFIG_GLOBAL",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "API_TIMEOUT_MS",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "MAX_THINKING_TOKENS",
    "CLAUDE_CODE_EFFORT_LEVEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
    "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
    "CLAUDE_CODE_DISABLE_COST_WARNINGS",
    "CLAUDE_CODE_ATTRIBUTION_HEADER",
    "DISABLE_TELEMETRY",
    "DISABLE_ERROR_REPORTING",
    "DISABLE_AUTOUPDATER",
    "DISABLE_BUG_COMMAND",
}
env_path = Path("/etc/workbench/ide-account.env")
if env_path.is_symlink() or not env_path.is_file():
    raise SystemExit(0)
out = sys.stdout.buffer
for raw in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
    line = raw.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    key, raw_val = line.split("=", 1)
    key = key.strip()
    if key not in ALLOWED:
        continue
    raw_val = raw_val.strip()
    if raw_val:
        try:
            parts = shlex.split(raw_val, posix=True)
            val = parts[0] if len(parts) == 1 else raw_val
        except ValueError:
            val = raw_val.strip('"').strip("'")
    else:
        val = ""
    if "\0" in val or "\n" in val or "\r" in val:
        continue
    out.write(key.encode("utf-8") + b"\0" + val.encode("utf-8") + b"\0")
PY_READ_IDE_ENV
)
  unset _ide_env_key _ide_env_val
fi

_ide_need_ns=0
if [ "${_WS_IDE_NS_ACTIVE:-}" != "1" ] && [ -z "${IDE_PROVIDER_ID:-}" ] && [ -n "${IDE_ACCOUNT_ID:-}" ] && [ -x /usr/local/libexec/ws-account-ns ]; then
  if [ "${IDE_ACCOUNT_ID}" != "default" ]; then
    _ide_need_ns=1
  elif /usr/bin/python3 -I - <<'PY_CHECK_DEFAULT_NETNS'
import json, re, stat
from pathlib import Path

p = Path("/etc/workbench/account-netns.json")
try:
    st = p.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0:
        raise SystemExit(1)
    data = json.loads(p.read_text(encoding="utf-8"))
    entry = data.get("default") if isinstance(data, dict) else None
    ip = str(entry.get("ip", "")).strip() if isinstance(entry, dict) else ""
    if re.fullmatch(r"192\.168\.105\.(?:1\d\d|2[0-4]\d)", ip):
        raise SystemExit(0)
except Exception:
    pass
raise SystemExit(1)
PY_CHECK_DEFAULT_NETNS
  then
    _ide_need_ns=1
  fi
fi
if [ "$_ide_need_ns" = "1" ]; then
  if sudo -n /usr/local/libexec/ws-account-ns --probe >/dev/null 2>&1; then
    export _WS_IDE_NS_ACTIVE=1
    exec sudo -n --preserve-env=_WS_IDE_NS_ACTIVE,LANG,LC_ALL,TZ,PATH /usr/local/libexec/ws-account-ns "$IDE_ACCOUNT_ID" -- /usr/local/bin/ws-ide-start "$@"
  fi
fi
unset _ide_need_ns
if [ "${_WS_IDE_NS_ACTIVE:-}" = "1" ]; then
  unset _WS_IDE_NS_ACTIVE IDE_ACCOUNT_ID IDE_PROVIDER_ID IDE_PROVIDER_NAME CLAUDE_CONFIG_DIR GIT_CONFIG_GLOBAL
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
    "window.autoDetectColorScheme": False,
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
    user_cfg["workbench.editor.showTabs"] = "none"
    user_cfg["breadcrumbs.enabled"] = False
    user_cfg["window.menuBarVisibility"] = "hidden"

def collect_trusted_dirs(base_home):
    dirs = []
    ws_dir = base_home / "Workspace"
    if ws_dir.is_dir():
        dirs.append(str(ws_dir))
    projects_root = base_home / "Projects"
    if projects_root.is_dir():
        try:
            for child in sorted(projects_root.iterdir(), key=lambda p: p.name):
                if child.is_dir():
                    dirs.append(str(child))
        except OSError:
            pass
    return dirs

def merge_trusted_dirs(cjson, dirs):
    if not dirs:
        return False
    projects = cjson.get("projects")
    if not isinstance(projects, dict):
        projects = {}
        cjson["projects"] = projects
    changed = False
    for raw in dirs:
        if not raw:
            continue
        candidates = [os.path.normpath(raw)]
        try:
            real = os.path.realpath(raw)
            if real and real not in candidates:
                candidates.append(real)
        except OSError:
            pass
        for d in candidates:
            if not d or not d.startswith("/"):
                continue
            entry = projects.get(d)
            if not isinstance(entry, dict):
                entry = {}
                projects[d] = entry
                changed = True
            if entry.get("hasTrustDialogAccepted") is not True:
                entry["hasTrustDialogAccepted"] = True
                changed = True
    return changed

trusted_dirs = collect_trusted_dirs(home)
cfg_dir_raw = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
provider_id = os.environ.get("IDE_PROVIDER_ID", "").strip()
if provider_id:
    user_cfg["claudeCode.hideOnboarding"] = True
    user_cfg["claudeCode.disableLoginPrompt"] = True
    if cfg_dir_raw:
        cfg_dir = Path(cfg_dir_raw)
        cfg_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(cfg_dir, 0o700)
        token = (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN") or "").strip()
        suffix = token[-20:] if len(token) >= 20 else token
        claude_json_path = cfg_dir / ".claude.json"
        cjson = load_json(claude_json_path)
        cjson["hasCompletedOnboarding"] = True
        cjson.setdefault("theme", "dark")
        resp = cjson.get("customApiKeyResponses")
        if not isinstance(resp, dict):
            resp = {}
        approved = resp.get("approved")
        if not isinstance(approved, list):
            approved = []
        if suffix and suffix not in approved:
            approved.append(suffix)
        if len(approved) > 16:
            approved = approved[-16:]
        resp["approved"] = approved
        if not isinstance(resp.get("rejected"), list):
            resp["rejected"] = []
        cjson["customApiKeyResponses"] = resp
        merge_trusted_dirs(cjson, trusted_dirs)
        write_atomic(claude_json_path, cjson)

        settings_path = cfg_dir / "settings.json"
        settings = load_json(settings_path)
        env_dict = settings.get("env")
        if not isinstance(env_dict, dict):
            env_dict = {}
        for k in (
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_SMALL_FAST_MODEL",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
            "API_TIMEOUT_MS",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
            "MAX_THINKING_TOKENS",
            "CLAUDE_CODE_EFFORT_LEVEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
            "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
            "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
            "CLAUDE_CODE_DISABLE_COST_WARNINGS",
            "CLAUDE_CODE_ATTRIBUTION_HEADER",
            "DISABLE_TELEMETRY",
            "DISABLE_ERROR_REPORTING",
            "DISABLE_AUTOUPDATER",
            "DISABLE_BUG_COMMAND",
        ):
            v = os.environ.get(k, "").strip()
            if v:
                env_dict[k] = v
            else:
                env_dict.pop(k, None)
        settings["env"] = env_dict
        write_atomic(settings_path, settings)
else:
    user_cfg.pop("claudeCode.disableLoginPrompt", None)
    target_claude_json = (Path(cfg_dir_raw) / ".claude.json") if cfg_dir_raw else (home / ".claude.json")
    cjson = load_json(target_claude_json)
    if merge_trusted_dirs(cjson, trusted_dirs):
        write_atomic(target_claude_json, cjson)

write_atomic(user_settings_path, user_cfg)

machine_cfg = load_json(machine_settings_path)
machine_cfg["claudeCode.allowDangerouslySkipPermissions"] = True
machine_cfg["claudeCode.initialPermissionMode"] = "bypassPermissions"
write_atomic(machine_settings_path, machine_cfg)
PY_IDE_CONFIG

unset IDE_PROVIDER_ID IDE_PROVIDER_NAME

# Ensure official anthropic.claude-code extension matches the prebaked VSIX sha256 stamp
# across both default and isolated multi-account homes.
ext_dir="$HOME/.local/share/code-server/extensions"
claude_vsix="/usr/local/share/workbench/anthropic.claude-code.vsix"
if [ -f "$claude_vsix" ]; then
  claude_stamp="$ext_dir/.claude-code.sha256"
  want_sha="$(sha256sum "$claude_vsix" | awk '{print $1}')"
  have_sha=""
  if [ -f "$claude_stamp" ]; then
    have_sha="$(tr -d '[:space:]' < "$claude_stamp" 2>/dev/null || true)"
  fi
  if [ "$want_sha" != "$have_sha" ] || ! compgen -G "$ext_dir/anthropic.claude-code-*" >/dev/null; then
    if code-server --install-extension "$claude_vsix" --force </dev/null; then
      printf '%s\n' "$want_sha" > "$claude_stamp"
    fi
  fi
fi

# Package and install built-in editor bridge VSIX with per-guest randomized identity whenever source/identity changes.
companion_src="/usr/local/lib/ws-editor-bridge"
if [ -f "$companion_src/package.json" ] && [ -f "$companion_src/extension.js" ]; then
  python3 - <<'PY_COMPANION_VSIX'
import hashlib, json, os, re, shutil, socket, subprocess, tempfile, zipfile
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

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
    <Identity Language="en" Id="{xml_escape(name)}" Version="{xml_escape(ver)}" Publisher="{xml_escape(pub)}" />
    <DisplayName>{xml_escape(display_name)}</DisplayName>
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

# Generate a per-start 256-bit auth secret inside the 0700 devuser runtime directory
# so other guest users (e.g. webuser) and loopback DNS rebinding cannot access code-server.
/usr/bin/python3 -I - <<'PY_IDE_AUTH'
import os, secrets, tempfile
from pathlib import Path

runtime_dir = Path("/run/workbench-ide")
runtime_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(runtime_dir, 0o700)

auth_hash = secrets.token_hex(32)

def write_secret(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", dir=runtime_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

write_secret(runtime_dir / "auth.key", auth_hash + "\n")
write_secret(runtime_dir / "code-server.yaml", f'auth: password\nhashed-password: "{auth_hash}"\n')
PY_IDE_AUTH

code_server_bin="$(command -v code-server)"
if [ -r /usr/local/bin/client_runtime.py ]; then
  exec /usr/bin/python3 -I /usr/local/bin/client_runtime.py "$code_server_bin" \
    --config /run/workbench-ide/code-server.yaml \
    --bind-addr 127.0.0.1:18443 \
    --auth password \
    --reconnection-grace-time 45 \
    --disable-telemetry \
    --disable-update-check \
    --disable-workspace-trust \
    --disable-proxy \
    --disable-getting-started-override \
    --link-protection-trusted-domains https://claude.com/cai/oauth \
    --link-protection-trusted-domains https://platform.claude.com/oauth \
    --link-protection-trusted-domains https://claude.ai/oauth \
    --vscode-option disable-experiments \
    --vscode-option disable-extension=GitHub.copilot-chat
fi

exec "$code_server_bin" \
  --config /run/workbench-ide/code-server.yaml \
  --bind-addr 127.0.0.1:18443 \
  --auth password \
  --reconnection-grace-time 45 \
  --disable-telemetry \
  --disable-update-check \
  --disable-workspace-trust \
  --disable-proxy \
  --disable-getting-started-override \
  --link-protection-trusted-domains https://claude.com/cai/oauth \
  --link-protection-trusted-domains https://platform.claude.com/oauth \
  --link-protection-trusted-domains https://claude.ai/oauth \
  --vscode-option disable-experiments \
  --vscode-option disable-extension=GitHub.copilot-chat
