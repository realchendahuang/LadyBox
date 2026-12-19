#!/usr/bin/python3 -I
"""Privileged controller for the clean, zero-CDP in-VM Firefox Secure Login Pod.

Exposed to the guest SSH login user strictly via root-owned sudoers for subcommands:
  status | ensure-installed | open | resize | close | cleanup-account
"""

import argparse
import contextlib
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse

CLONE_NEWNS = 0x00020000
CLONE_NEWNET = 0x40000000
MS_RDONLY = 0x1
MS_REMOUNT = 0x20
MS_BIND = 0x1000
MS_REC = 0x4000
MS_SLAVE = 0x80000
MNT_DETACH = 0x2

ACCOUNT_NETNS_MAP_PATH = Path("/etc/workbench/account-netns.json")
WORKBENCH_ENV_PATH = Path("/etc/workbench/environment")
OPENBOX_CONFIG_PATH = Path("/etc/workbench/openbox.xml")
HOST_BROWSER_MODE_PATH = Path("/etc/workbench/host-browser-mode")
DEFAULT_ZONEINFO_ROOT = Path("/usr/share/zoneinfo")
DEFAULT_STAGE_PARENT = Path("/run/ws-account-ns")
DEFAULT_NETNS_DIR = Path("/run/netns")
STATE_DIR = Path("/run/ws-secure-browser")
STATE_FILE = STATE_DIR / "state.json"
INSTALL_HELPER_PATH = Path("/usr/local/lib/ws-install-secure-browser.sh")
VNC_PASSWD_SCRIPT = Path("/usr/local/lib/ws-vnc-passwd.py")

FIREFOX_CANDIDATES = (
    (Path("/opt/firefox/firefox"), "firefox"),
    (Path("/usr/bin/firefox"), "firefox"),
    (Path("/usr/bin/firefox-esr"), "firefox-esr"),
)

DISPLAY_NAME = ":77"
X11_SOCKET_PATH = Path("/tmp/.X11-unix/X77")
VNC_HOST = "127.0.0.1"
VNC_PORT = 15900

FORBIDDEN_FIREFOX_FLAGS = (
    "--marionette",
    "-marionette",
    "--remote-debugging-port",
    "--remote-debugging-pipe",
    "--start-debugger-server",
)

_ACCOUNT_ID_HEX_RE = re.compile(r"^[0-9a-f]{24}$")
_IANA_TZ_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_+-]{0,31}$")
_LOCALE_RE = re.compile(r"^[a-z]{2,3}_[A-Z]{2}\.UTF-8$")
_LANG_TAG_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$")
_ACCOUNT_NETNS_IP_RE = re.compile(r"^192\.168\.105\.(?:1\d\d|2[0-4]\d)$")
_ACCOUNT_NETNS_GW_RE = re.compile(r"^192\.168\.105\.\d{1,3}$")
_IPV4_RE = re.compile(
    r"^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$"
)

_OPENBOX_MAXIMIZED_XML = """<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
<focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
<desktops><number>1</number></desktops>
<keyboard></keyboard><mouse></mouse>
<applications><application type="normal"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>
"""

_PROXY_ENV_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "ftp_proxy",
    "no_proxy",
    "CAGE_INSTALL_PROXY",
    "CAGE_APT_CONFIG",
    "SUDO_COMMAND",
    "SUDO_USER",
    "SUDO_UID",
    "SUDO_GID",
)


def is_valid_account_id(raw: object, *, allow_default: bool = True) -> bool:
    if not isinstance(raw, str):
        return False
    val = raw.strip()
    if allow_default and val == "default":
        return True
    return bool(_ACCOUNT_ID_HEX_RE.fullmatch(val))


def sanitize_iana_timezone(raw: object) -> str:
    if not isinstance(raw, str):
        return ""
    tz = raw.strip()
    if not tz or len(tz) > 64 or tz == "Local":
        return ""
    if "\\" in tz or "\x00" in tz or tz.startswith("/") or tz.endswith("/"):
        return ""
    parts = tz.split("/")
    if not (1 <= len(parts) <= 3):
        return ""
    if parts[0] in ("posix", "right"):
        return ""
    for part in parts:
        if part in (".", "..") or not _IANA_TZ_SEGMENT_RE.fullmatch(part):
            return ""
    return tz


def sanitize_locale(raw: object) -> str:
    if not isinstance(raw, str):
        return ""
    loc = raw.strip()
    if not loc or len(loc) > 32:
        return ""
    if loc == "C.UTF-8" or _LOCALE_RE.fullmatch(loc):
        return loc
    return ""


def sanitize_url(raw: object) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise ValueError("url must be a string")
    trimmed = raw.strip()
    if not trimmed:
        return ""
    if len(trimmed) > 8192 or any(ch in trimmed for ch in ("\r", "\n", "\t", "\x00")):
        raise ValueError("invalid url")
    if trimmed == "about:blank":
        return trimmed
    parsed = urlparse(trimmed)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("only http/https/about:blank URLs are allowed")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("credentials in URL are not allowed")
    if not parsed.hostname:
        raise ValueError("URL host is required")
    return trimmed


def locale_to_bcp47(locale_str: str) -> str:
    loc = sanitize_locale(locale_str)
    if not loc or loc == "C.UTF-8":
        return ""
    base = loc.split(".", 1)[0]
    if "_" in base:
        lang, region = base.split("_", 1)
        return f"{lang.lower()}-{region.upper()}"
    return ""


def bcp47_to_locale(lang_raw: str) -> str:
    if not isinstance(lang_raw, str):
        return ""
    primary = lang_raw.split(",", 1)[0].split(";", 1)[0].strip()
    if "-" in primary:
        lang, region = primary.split("-", 1)
        if re.fullmatch(r"[A-Za-z]{2,3}", lang) and re.fullmatch(r"[A-Za-z]{2}", region):
            return f"{lang.lower()}_{region.upper()}.UTF-8"
    return ""


def expand_accept_languages(raw: str) -> tuple[str, str]:
    """Return (primary_tag, comma_separated_accept_languages)."""
    tags: list[str] = []
    if isinstance(raw, str):
        for part in raw.split(","):
            tok = part.split(";", 1)[0].strip().replace("_", "-")
            if tok and _LANG_TAG_RE.fullmatch(tok):
                tags.append(tok)
    if not tags:
        tags = ["en-US"]
    chain: list[str] = []

    def push(item: str) -> None:
        if item and not any(x.lower() == item.lower() for x in chain):
            chain.append(item)

    for tag in tags:
        push(tag)
    primary = tags[0]
    base = primary.split("-", 1)[0].lower()
    if "-" in primary:
        push(base)
    if base != "en":
        push("en-US")
        push("en")
    return primary, ",".join(chain)


def detect_firefox_binary(
    candidates: tuple[tuple[Path, str], ...] = FIREFOX_CANDIDATES,
) -> tuple[str, str]:
    """Return (binary_path, engine) or ('', '')."""
    for path, engine in candidates:
        try:
            if path.is_file() and os.access(path, os.X_OK):
                return str(path), engine
        except OSError:
            continue
    return "", ""


def display_deps_installed() -> bool:
    return all(shutil.which(cmd) is not None for cmd in ("Xkasmvnc", "openbox", "xrandr"))


def read_workbench_environment(env_path: Path = WORKBENCH_ENV_PATH) -> dict[str, str]:
    out: dict[str, str] = {}
    try:
        if not env_path.is_file():
            return out
        for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, val = stripped.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key:
                out[key] = val
    except OSError:
        pass
    return out


def load_account_netns_entry(
    account_id: str,
    *,
    map_path: Path = ACCOUNT_NETNS_MAP_PATH,
    require_root_owner: bool = True,
) -> dict[str, str] | None:
    if not is_valid_account_id(account_id, allow_default=True):
        return None
    try:
        st = map_path.lstat()
        if not stat.S_ISREG(st.st_mode):
            return None
        if require_root_owner and st.st_uid != 0:
            return None
        data = json.loads(map_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None
        entry = data.get(account_id)
        if not isinstance(entry, dict):
            return None
        ip = str(entry.get("ip", "")).strip()
        gw = str(entry.get("gateway", "192.168.105.1")).strip()
        if not _ACCOUNT_NETNS_IP_RE.fullmatch(ip):
            return None
        if not _ACCOUNT_NETNS_GW_RE.fullmatch(gw):
            return None
        tz = sanitize_iana_timezone(entry.get("timezone", ""))
        loc = sanitize_locale(entry.get("locale", ""))
        return {"ip": ip, "gateway": gw, "timezone": tz, "locale": loc}
    except Exception:
        return None


def resolve_effective_locale_settings(
    account_id: str,
    *,
    netns_entry: dict[str, str] | None = None,
    requested_timezone: str = "",
    requested_language: str = "",
    workbench_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Resolve authoritative timezone, POSIX locale, primary BCP47 language, and Accept-Languages."""
    wb_env = workbench_env if workbench_env is not None else read_workbench_environment()
    entry = netns_entry or {}

    tz = (
        sanitize_iana_timezone(entry.get("timezone", ""))
        or sanitize_iana_timezone(requested_timezone)
        or sanitize_iana_timezone(wb_env.get("TZ", ""))
        or "UTC"
    )

    entry_loc = sanitize_locale(entry.get("locale", ""))
    entry_lang = locale_to_bcp47(entry_loc) if entry_loc else ""
    req_lang = requested_language.strip() if isinstance(requested_language, str) else ""
    wb_lang = wb_env.get("WS_LANGUAGE", "").strip()
    wb_loc = sanitize_locale(wb_env.get("LANG", "") or wb_env.get("LC_ALL", ""))

    raw_lang = entry_lang or req_lang or wb_lang or locale_to_bcp47(wb_loc) or "en-US"
    primary_lang, accept_languages = expand_accept_languages(raw_lang)

    posix_locale = (
        entry_loc
        or sanitize_locale(bcp47_to_locale(primary_lang))
        or wb_loc
        or "en_US.UTF-8"
    )
    return {
        "timezone": tz,
        "locale": posix_locale,
        "language": primary_lang,
        "accept_languages": accept_languages,
    }


def render_firefox_user_js(primary_lang: str, accept_languages: str) -> str:
    """Build clean, zero-proxy-fingerprint, anti-leak Firefox user.js.

    Key invariants:
    - network.proxy.type = 0 (kernel/netns handles transparent egress; zero proxy config tell)
    - network.trr.mode = 5 (disable built-in DoH; route DNS via VM/account tunnel)
    - network.http.http3.enable = false (disable UDP/QUIC blocked by EgressGate)
    - WebRTC ICE host/default address restricted
    - intl.regional_prefs.use_os_locales = false
    - privacy.resistFingerprinting MUST remain false (avoid UTC/canvas tells on Google/CF)
    """
    primary, expanded = expand_accept_languages(accept_languages or primary_lang)
    prefs: list[tuple[str, object]] = [
        # Transparent kernel/netns network stack (no browser-level proxy config tell).
        ("network.proxy.type", 0),
        ("network.trr.mode", 5),
        ("network.http.http3.enable", False),
        # WebRTC anti-leak without breaking standard browser APIs.
        ("media.peerconnection.ice.default_address_only", True),
        ("media.peerconnection.ice.no_host", True),
        ("media.peerconnection.ice.proxy_only_if_behind_proxy", True),
        # Strict per-account language alignment; never fall back to OS regional prefs.
        ("intl.accept_languages", expanded),
        ("intl.locale.requested", primary),
        ("intl.regional_prefs.use_os_locales", False),
        # Explicitly keep resistFingerprinting OFF to avoid UTC override and anti-bot tells.
        ("privacy.resistFingerprinting", False),
        # Allow http://localhost:<port>/callback for in-VM Claude OAuth loopback completion.
        ("dom.security.https_only_mode", False),
        # Disable first-run welcome, default browser nag, telemetry, password manager, and clutter.
        ("browser.shell.checkDefaultBrowser", False),
        ("browser.aboutwelcome.enabled", False),
        ("trailhead.firstrun.didSeeAboutWelcome", True),
        ("browser.startup.homepage_override.mstone", "ignore"),
        ("browser.startup.page", 1),
        ("browser.startup.homepage", "about:blank"),
        ("browser.newtabpage.enabled", False),
        ("browser.tabs.warnOnClose", False),
        ("browser.sessionstore.resume_from_crash", False),
        ("datareporting.healthreport.uploadEnabled", False),
        ("datareporting.policy.dataSubmissionEnabled", False),
        ("toolkit.telemetry.enabled", False),
        ("toolkit.telemetry.unified", False),
        ("toolkit.telemetry.archive.enabled", False),
        ("browser.ping-centre.telemetry", False),
        ("app.normandy.enabled", False),
        ("extensions.pocket.enabled", False),
        ("signon.rememberSignons", False),
        ("signon.autofillForms", False),
    ]
    lines = [
        "// Managed by ws-secure-browser (clean zero-CDP Secure Login Pod).",
    ]
    for key, val in prefs:
        lines.append(f"user_pref({json.dumps(key)}, {json.dumps(val)});")
    return "\n".join(lines) + "\n"


def build_firefox_command(binary: str, profile_dir: Path, url: str = "") -> list[str]:
    """Build clean Firefox argv with strict zero-CDP / zero-Marionette guarantees."""
    cmd = [
        binary,
        "--new-instance",
        "--no-remote",
        "--profile",
        str(profile_dir),
    ]
    clean_url = sanitize_url(url)
    if clean_url:
        cmd.append(clean_url)
    for flag in cmd:
        lower = flag.lower()
        for forbidden in FORBIDDEN_FIREFOX_FLAGS:
            if lower == forbidden or lower.startswith(forbidden + "="):
                raise RuntimeError(f"forbidden automation flag refused: {flag}")
    return cmd


def build_firefox_env(
    *,
    webuser_home: Path,
    account_id: str,
    timezone: str,
    locale_str: str,
    primary_lang: str,
    runtime_dir: Path,
    webuser_name: str = "webuser",
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build clean child environment for Firefox running as the browser user."""
    env = dict(base_env if base_env is not None else os.environ)
    for key in _PROXY_ENV_KEYS:
        env.pop(key, None)
    acct_root = webuser_home / "secure-profiles" / account_id
    env["HOME"] = str(webuser_home)
    env["USER"] = webuser_name
    env["LOGNAME"] = webuser_name
    env["DISPLAY"] = DISPLAY_NAME
    env["MOZ_NO_REMOTE"] = "1"
    env["MOZ_DISABLE_AUTO_SAFE_MODE"] = "1"
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    env["XDG_CONFIG_HOME"] = str(acct_root / "config")
    env["XDG_CACHE_HOME"] = str(acct_root / "cache")
    env["TZ"] = timezone or "UTC"
    env["LANG"] = locale_str or "en_US.UTF-8"
    env["LC_ALL"] = locale_str or "en_US.UTF-8"
    env["LANGUAGE"] = primary_lang or "en-US"
    env["PATH"] = "/usr/local/bin:/usr/bin:/bin"
    return env


def refuse_symlink(path: Path) -> None:
    if path.is_symlink():
        raise RuntimeError(f"symlink refused: {path.name}")


def _ensure_dir(path: Path, uid: int, gid: int, mode: int = 0o700) -> None:
    refuse_symlink(path)
    try:
        os.mkdir(path, mode)
    except FileExistsError:
        st = path.lstat()
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise RuntimeError(f"expected directory: {path}")
    os.chmod(path, mode)
    if os.geteuid() == 0:
        os.chown(path, uid, gid)


def _atomic_write(path: Path, data: bytes, uid: int, gid: int, mode: int) -> None:
    refuse_symlink(path)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            os.fchmod(handle.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(handle.fileno(), uid, gid)
        refuse_symlink(path)
        os.replace(tmp_name, str(path))
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def prepare_secure_profile(
    webuser_home: Path,
    account_id: str,
    primary_lang: str,
    accept_languages: str,
    *,
    uid: int,
    gid: int,
) -> Path:
    """Create 0700 per-account Firefox profile directory and atomically write user.js."""
    if not is_valid_account_id(account_id, allow_default=True):
        raise ValueError(f"invalid account_id: {account_id!r}")
    refuse_symlink(webuser_home)
    profiles_root = webuser_home / "secure-profiles"
    acct_root = profiles_root / account_id
    firefox_dir = acct_root / "firefox"
    config_dir = acct_root / "config"
    cache_dir = acct_root / "cache"
    for d in (profiles_root, acct_root, firefox_dir, config_dir, cache_dir):
        _ensure_dir(d, uid, gid, mode=0o700)
    user_js = render_firefox_user_js(primary_lang, accept_languages)
    _atomic_write(firefox_dir / "user.js", user_js.encode("utf-8"), uid, gid, 0o600)
    return firefox_dir


def _lookup_passwd(user: str) -> pwd.struct_passwd:
    return pwd.getpwnam(user)


def _lookup_webuser() -> tuple[str, int, int, Path]:
    pw = _lookup_passwd("webuser")
    return pw.pw_name, pw.pw_uid, pw.pw_gid, Path(pw.pw_dir)


def _lookup_devuser() -> tuple[str, int, int, Path]:
    for cand in (os.environ.get("SUDO_USER", "").strip(), "devuser"):
        if not cand or cand == "root":
            continue
        try:
            pw = _lookup_passwd(cand)
            if pw.pw_uid > 0:
                return pw.pw_name, pw.pw_uid, pw.pw_gid, Path(pw.pw_dir)
        except KeyError:
            continue
    raise RuntimeError("unable to locate guest login user")


def ensure_vnc_password_synced(
    *,
    dev_home: Path,
    dev_uid: int,
    dev_gid: int,
    web_home: Path,
    web_uid: int,
    web_gid: int,
    vnc_passwd_script: Path = VNC_PASSWD_SCRIPT,
) -> bool:
    """Idempotently ensure devuser browser-password exists and /home/webuser/.vnc/passwd is synced."""
    wb_cfg_dir = dev_home / ".config" / "workbench"
    pw_file = wb_cfg_dir / "browser-password"
    refuse_symlink(dev_home)
    _ensure_dir(dev_home / ".config", dev_uid, dev_gid, mode=0o700)
    _ensure_dir(wb_cfg_dir, dev_uid, dev_gid, mode=0o700)

    password = ""
    if pw_file.exists():
        refuse_symlink(pw_file)
        try:
            password = pw_file.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            password = ""
    if not password:
        password = secrets.token_hex(4)
        _atomic_write(pw_file, (password + "\n").encode("ascii"), dev_uid, dev_gid, 0o600)

    vnc_dir = web_home / ".vnc"
    _ensure_dir(vnc_dir, web_uid, web_gid, mode=0o700)
    passwd_dst = vnc_dir / "passwd"

    res = subprocess.run(
        ["/usr/bin/python3", str(vnc_passwd_script)],
        input=(password + "\n").encode("ascii"),
        capture_output=True,
        check=True,
        timeout=5,
    )
    if len(res.stdout) != 8:
        raise RuntimeError(f"unexpected VNC password length: {len(res.stdout)}")
    _atomic_write(passwd_dst, res.stdout, web_uid, web_gid, 0o600)
    return True


def ensure_openbox_config(path: Path = OPENBOX_CONFIG_PATH) -> None:
    if path.is_file() and not path.is_symlink():
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
            if "<maximized>yes</maximized>" in content and "<decor>no</decor>" in content:
                return
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write(path, _OPENBOX_MAXIMIZED_XML.encode("utf-8"), 0, 0, 0o644)


def load_libc():
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    libc.unshare.argtypes = [ctypes.c_int]
    libc.unshare.restype = ctypes.c_int
    libc.setns.argtypes = [ctypes.c_int, ctypes.c_int]
    libc.setns.restype = ctypes.c_int
    libc.mount.argtypes = [
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.c_ulong,
        ctypes.c_void_p,
    ]
    libc.mount.restype = ctypes.c_int
    libc.umount2.argtypes = [ctypes.c_char_p, ctypes.c_int]
    libc.umount2.restype = ctypes.c_int
    return libc


def _check_call(rc: int, label: str) -> None:
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{label}: {os.strerror(err)}")


def _ensure_root_stage_parent(stage_parent: Path = DEFAULT_STAGE_PARENT) -> Path:
    refuse_symlink(stage_parent)
    try:
        os.mkdir(stage_parent, 0o700)
    except FileExistsError:
        pass
    st = stage_parent.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"invalid stage dir: {stage_parent}")
    if os.geteuid() == 0:
        os.chown(stage_parent, 0, 0)
    os.chmod(stage_parent, 0o700)
    return stage_parent


def mount_timezone_isolation(
    libc,
    timezone: str,
    *,
    zoneinfo_root: Path = DEFAULT_ZONEINFO_ROOT,
    etc_localtime: Path = Path("/etc/localtime"),
    etc_timezone: Path = Path("/etc/timezone"),
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    """Bind-mount per-account /etc/localtime (regular file) and /etc/timezone inside private mount ns."""
    tz = sanitize_iana_timezone(timezone)
    if not tz or libc is None:
        return False
    try:
        if not zoneinfo_root.is_dir():
            return False
        root_real = zoneinfo_root.resolve(strict=True)
        zone_file = (zoneinfo_root / tz).resolve(strict=True)
        if not zone_file.is_relative_to(root_real) or not zone_file.is_file():
            return False
    except OSError:
        return False

    mounted_any = False
    try:
        lt_st = etc_localtime.lstat()
        if stat.S_ISREG(lt_st.st_mode):
            _check_call(
                libc.mount(os.fsencode(zone_file), os.fsencode(etc_localtime), None, MS_BIND, None),
                "bind localtime",
            )
            mounted_any = True
            _check_call(
                libc.mount(None, os.fsencode(etc_localtime), None, MS_BIND | MS_REMOUNT | MS_RDONLY, None),
                "ro-bind localtime",
            )
    except OSError:
        pass

    try:
        if etc_timezone.exists() and not etc_timezone.is_symlink() and etc_timezone.is_file():
            stage_base = _ensure_root_stage_parent(stage_parent)
            tz_stage = Path(tempfile.mkdtemp(prefix=".ws-sb-tz-", dir=str(stage_base)))
            mounted_stage = False
            try:
                _check_call(
                    libc.mount(b"tmpfs", os.fsencode(tz_stage), b"tmpfs", 0, b"mode=0755,size=64k"),
                    "stage-tz",
                )
                mounted_stage = True
                tz_src = tz_stage / "timezone"
                _atomic_write(tz_src, (tz + "\n").encode("ascii"), 0, 0, 0o644)
                _check_call(
                    libc.mount(os.fsencode(tz_src), os.fsencode(etc_timezone), None, MS_BIND, None),
                    "bind timezone",
                )
                mounted_any = True
                _check_call(
                    libc.mount(None, os.fsencode(etc_timezone), None, MS_BIND | MS_REMOUNT | MS_RDONLY, None),
                    "ro-bind timezone",
                )
            finally:
                if mounted_stage:
                    libc.umount2(os.fsencode(tz_stage), MNT_DETACH)
                try:
                    tz_stage.rmdir()
                except OSError:
                    pass
    except (OSError, RuntimeError):
        pass

    return mounted_any


def mount_resolv_isolation(
    libc,
    gateway: str = "192.168.105.1",
    *,
    etc_resolv: Path = Path("/etc/resolv.conf"),
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    if libc is None:
        return False
    gw = str(gateway or "192.168.105.1").strip()
    if not _IPV4_RE.fullmatch(gw):
        return False
    try:
        bind_target = etc_resolv.resolve(strict=True)
        if not bind_target.is_file():
            return False
    except OSError:
        return False

    resolv_stage: Path | None = None
    mounted_stage = False
    try:
        stage_base = _ensure_root_stage_parent(stage_parent)
        resolv_stage = Path(tempfile.mkdtemp(prefix=".ws-sb-dns-", dir=str(stage_base)))
        _check_call(
            libc.mount(b"tmpfs", os.fsencode(resolv_stage), b"tmpfs", 0, b"mode=0755,size=64k"),
            "stage-dns",
        )
        mounted_stage = True
        resolv_src = resolv_stage / "resolv.conf"
        _atomic_write(resolv_src, f"nameserver {gw}\noptions edns0\n".encode("ascii"), 0, 0, 0o644)
        _check_call(
            libc.mount(os.fsencode(resolv_src), os.fsencode(bind_target), None, MS_BIND, None),
            "bind resolv.conf",
        )
        _check_call(
            libc.mount(None, os.fsencode(bind_target), None, MS_BIND | MS_REMOUNT | MS_RDONLY, None),
            "ro-bind resolv.conf",
        )
        return True
    except (OSError, RuntimeError):
        return False
    finally:
        if mounted_stage and resolv_stage is not None:
            libc.umount2(os.fsencode(resolv_stage), MNT_DETACH)
        if resolv_stage is not None:
            try:
                resolv_stage.rmdir()
            except OSError:
                pass


def _detect_default_uplink_iface() -> str:
    res = subprocess.run(
        ["/usr/sbin/ip", "-4", "route", "show", "default"],
        capture_output=True,
        text=True,
        timeout=5,
    )
    if res.returncode == 0:
        for line in res.stdout.splitlines():
            parts = line.split()
            if "dev" in parts:
                idx = parts.index("dev")
                if idx + 1 < len(parts):
                    return parts[idx + 1]
    return "eth0"


@contextlib.contextmanager
def _account_netns_lock(stage_parent: Path = DEFAULT_STAGE_PARENT):
    lock_dir = _ensure_root_stage_parent(stage_parent)
    lock_path = lock_dir / ".netns.lock"
    refuse_symlink(lock_path)
    lock_file = open(lock_path, "a+b")
    try:
        fd = lock_file.fileno()
        os.fchmod(fd, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        lock_file.close()


def _create_and_attach_ipvlan(ns_name: str, dev_name: str, parent: str) -> None:
    created_in_root = False
    try:
        subprocess.run(
            ["/usr/sbin/ip", "link", "add", dev_name, "link", parent, "type", "ipvlan", "mode", "l2"],
            check=True,
            capture_output=True,
            timeout=5,
        )
        created_in_root = True
        subprocess.run(
            ["/usr/sbin/ip", "link", "set", dev_name, "netns", ns_name],
            check=True,
            capture_output=True,
            timeout=5,
        )
        created_in_root = False
    except Exception:
        if created_in_root:
            subprocess.run(["/usr/sbin/ip", "link", "del", dev_name], check=False, capture_output=True, timeout=5)
        raise


def derive_account_netns_name(account_id: str) -> tuple[str, str]:
    short = hashlib.sha256(account_id.encode("ascii")).hexdigest()[:10]
    return f"ws-{short}", f"ipv-{short[:8]}"


def enter_account_netns(
    libc,
    account_id: str,
    entry: dict[str, str] | None,
    *,
    netns_dir: Path = DEFAULT_NETNS_DIR,
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    """Attach the calling child process to the account's dedicated L2 ipvlan netns."""
    if not entry:
        return False
    ip_addr = str(entry.get("ip", "")).strip()
    gateway = str(entry.get("gateway", "")).strip()
    if not _ACCOUNT_NETNS_IP_RE.fullmatch(ip_addr) or not _ACCOUNT_NETNS_GW_RE.fullmatch(gateway):
        raise ValueError("invalid account netns ip or gateway")

    ns_name, dev_name = derive_account_netns_name(account_id)
    ns_path = netns_dir / ns_name
    parent = _detect_default_uplink_iface()

    with _account_netns_lock(stage_parent=stage_parent):
        if not ns_path.exists():
            created_ns = False
            try:
                subprocess.run(["/usr/sbin/ip", "netns", "add", ns_name], check=True, capture_output=True, timeout=5)
                created_ns = True
                _create_and_attach_ipvlan(ns_name, dev_name, parent)
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", "lo", "up"],
                    check=True,
                    capture_output=True,
                    timeout=5,
                )
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "addr", "add", f"{ip_addr}/24", "dev", dev_name],
                    check=True,
                    capture_output=True,
                    timeout=5,
                )
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", dev_name, "up"],
                    check=True,
                    capture_output=True,
                    timeout=5,
                )
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", gateway, "dev", dev_name],
                    check=True,
                    capture_output=True,
                    timeout=5,
                )
            except Exception:
                if created_ns:
                    subprocess.run(["/usr/sbin/ip", "netns", "del", ns_name], check=False, capture_output=True, timeout=5)
                raise
        else:
            # Ensure lo and route are live in the existing account netns.
            addr_res = subprocess.run(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "-o", "addr", "show", "dev", dev_name],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if addr_res.returncode != 0:
                subprocess.run(["/usr/sbin/ip", "link", "del", dev_name], check=False, capture_output=True, timeout=5)
                _create_and_attach_ipvlan(ns_name, dev_name, parent)
            subprocess.run(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", "lo", "up"],
                check=True,
                capture_output=True,
                timeout=5,
            )
            desired_cidr = f"{ip_addr}/24"
            if desired_cidr not in (addr_res.stdout or ""):
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "addr", "flush", "dev", dev_name],
                    check=False,
                    capture_output=True,
                    timeout=5,
                )
                subprocess.run(
                    ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "addr", "add", desired_cidr, "dev", dev_name],
                    check=True,
                    capture_output=True,
                    timeout=5,
                )
            subprocess.run(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", dev_name, "up"],
                check=True,
                capture_output=True,
                timeout=5,
            )
            subprocess.run(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", gateway, "dev", dev_name],
                check=True,
                capture_output=True,
                timeout=5,
            )

        ns_fd = os.open(os.fsencode(ns_path), os.O_RDONLY | os.O_CLOEXEC)

    try:
        _check_call(libc.setns(ns_fd, CLONE_NEWNET), "setns-net")
    finally:
        os.close(ns_fd)
    return True


def _pid_is_firefox(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    cmdline_path = Path(f"/proc/{pid}/cmdline")
    try:
        if cmdline_path.is_file():
            raw = cmdline_path.read_bytes().decode("utf-8", errors="ignore").lower()
            return "firefox" in raw
    except OSError:
        return False
    return True


def _read_state(state_file: Path = STATE_FILE) -> dict:
    try:
        if not state_file.is_file() or state_file.is_symlink():
            return {}
        loaded = json.loads(state_file.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(state: dict, state_file: Path = STATE_FILE) -> None:
    _ensure_dir(state_file.parent, 0, 0, mode=0o755)
    _atomic_write(state_file, (json.dumps(state) + "\n").encode("utf-8"), 0, 0, 0o644)


def _remove_state(state_file: Path = STATE_FILE) -> None:
    try:
        state_file.unlink()
    except FileNotFoundError:
        pass


def _is_service_active(unit: str) -> bool:
    res = subprocess.run(
        ["/usr/bin/systemctl", "is-active", "--quiet", unit],
        capture_output=True,
        timeout=5,
    )
    return res.returncode == 0


def _wait_for_display(timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if X11_SOCKET_PATH.exists():
            try:
                with socket.create_connection((VNC_HOST, VNC_PORT), timeout=0.5):
                    return
            except OSError:
                pass
        time.sleep(0.1)
    raise RuntimeError("timed out waiting for ws-display (:77 / 127.0.0.1:15900)")


def _ensure_display_running() -> None:
    ensure_openbox_config()
    # Stop legacy Chromium ws-browser if active so :77 renders exclusively the secure login Firefox.
    subprocess.run(["/usr/bin/systemctl", "stop", "ws-browser"], check=False, capture_output=True, timeout=10)
    subprocess.run(["/usr/bin/systemctl", "reset-failed", "ws-display", "ws-window-manager"], check=False, capture_output=True, timeout=5)
    subprocess.run(["/usr/bin/systemctl", "start", "ws-display", "ws-window-manager"], check=True, capture_output=True, timeout=15)
    _wait_for_display(10.0)


def _stop_firefox_process(state_file: Path = STATE_FILE) -> bool:
    state = _read_state(state_file)
    pid = int(state.get("pid", 0) or 0)
    stopped = False
    if pid > 1 and _pid_is_firefox(pid):
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            if not _pid_is_firefox(pid):
                stopped = True
                break
            time.sleep(0.1)
        if not stopped and _pid_is_firefox(pid):
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            stopped = True
    _remove_state(state_file)
    return stopped


def find_connected_xrandr_output(query_stdout: str) -> str:
    for line in query_stdout.splitlines():
        m = re.match(r"^(\S+)\s+connected\b", line)
        if m:
            return m.group(1)
    raise RuntimeError("no connected X11 output found on :77")


def resize_display(width: int, height: int) -> dict[str, object]:
    if not (320 <= width <= 7680 and 240 <= height <= 4320):
        raise ValueError("invalid display dimensions")
    # Keep even framebuffer dimensions for clean RFB encoding.
    width = max(320, width - (width % 2))
    height = max(240, height - (height % 2))

    web_name, web_uid, web_gid, web_home = _lookup_webuser()
    env = {
        "HOME": str(web_home),
        "USER": web_name,
        "DISPLAY": DISPLAY_NAME,
        "PATH": "/usr/local/bin:/usr/bin:/bin",
    }

    def run_xrandr(args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/usr/bin/xrandr", *args],
            env=env,
            user=web_uid,
            group=web_gid,
            capture_output=True,
            text=True,
            check=check,
            timeout=5,
        )

    query = run_xrandr(["--query"])
    output = find_connected_xrandr_output(query.stdout)
    mode_name = f"mode-{width}x{height}"
    mode_re = re.compile(rf"^\s*{re.escape(mode_name)}(?:\s|$)", re.MULTILINE)
    if not mode_re.search(query.stdout):
        rate = f"{((width + 32) * (height + 8) * 60) / 1000000:.3f}"
        run_xrandr(
            [
                "--newmode",
                mode_name,
                rate,
                str(width),
                str(width + 8),
                str(width + 16),
                str(width + 32),
                str(height),
                str(height + 1),
                str(height + 2),
                str(height + 8),
                "+HSync",
                "-VSync",
            ]
        )
        run_xrandr(["--addmode", output, mode_name])
    run_xrandr(["--output", output, "--mode", mode_name])

    for match in re.finditer(r"^\s+((?:mode|ws)-\d+x\d+)", query.stdout, re.MULTILINE):
        old_mode = match.group(1)
        if old_mode != mode_name:
            run_xrandr(["--delmode", output, old_mode], check=False)
            run_xrandr(["--rmmode", old_mode], check=False)

    return {"ok": True, "width": width, "height": height, "output": output}


def firefox_log_path(runtime_dir: Path) -> Path:
    """Return the browser-user-writable Firefox log path inside runtime_dir."""
    return runtime_dir / "firefox.log"


def launch_firefox_isolated(
    *,
    binary: str,
    account_id: str,
    profile_dir: Path,
    url: str,
    locale_settings: dict[str, str],
    netns_entry: dict[str, str] | None,
    web_name: str,
    web_uid: int,
    web_gid: int,
    web_home: Path,
) -> int:
    """Spawn Firefox detached inside the account's isolated netns/mount-ns as the browser user."""
    cmd = build_firefox_command(binary, profile_dir, url)
    _ensure_dir(STATE_DIR, 0, 0, mode=0o755)
    runtime_dir = STATE_DIR / "runtime"
    _ensure_dir(runtime_dir, web_uid, web_gid, mode=0o700)
    log_path = firefox_log_path(runtime_dir)

    child_env = build_firefox_env(
        webuser_home=web_home,
        account_id=account_id,
        timezone=locale_settings["timezone"],
        locale_str=locale_settings["locale"],
        primary_lang=locale_settings["language"],
        runtime_dir=runtime_dir,
        webuser_name=web_name,
    )

    err_r, err_w = os.pipe()
    os.set_inheritable(err_r, False)
    os.set_inheritable(err_w, True)

    pid = os.fork()
    if pid == 0:
        os.close(err_r)
        try:
            os.setsid()
            if sys.platform.startswith("linux") and os.geteuid() == 0:
                need_mount_ns = bool(netns_entry) or bool(locale_settings.get("timezone"))
                if need_mount_ns:
                    libc = load_libc()
                    # Private mount namespace ONLY (keep /tmp/.X11-unix/X77 accessible).
                    _check_call(libc.unshare(CLONE_NEWNS), "unshare-mnt")
                    _check_call(libc.mount(None, b"/", None, MS_REC | MS_SLAVE, None), "slave-root")
                    if locale_settings.get("timezone"):
                        mount_timezone_isolation(libc, locale_settings["timezone"])
                    if netns_entry:
                        if enter_account_netns(libc, account_id, netns_entry):
                            mount_resolv_isolation(libc, netns_entry.get("gateway", "192.168.105.1"))

            os.initgroups(web_name, web_gid)
            os.setresgid(web_gid, web_gid, web_gid)
            os.setresuid(web_uid, web_uid, web_uid)
            os.chdir(str(web_home))

            devnull_fd = os.open(os.devnull, os.O_RDONLY)
            log_fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.dup2(devnull_fd, 0)
            os.dup2(log_fd, 1)
            os.dup2(log_fd, 2)
            os.close(devnull_fd)
            os.close(log_fd)
            # Mark pipe close-on-exec so parent observes EOF once execvpe succeeds.
            fcntl.fcntl(err_w, fcntl.F_SETFD, fcntl.FD_CLOEXEC)
            os.execvpe(cmd[0], cmd, child_env)
        except BaseException as exc:
            try:
                os.write(err_w, f"{type(exc).__name__}: {exc}".encode("utf-8", errors="replace")[:512])
            except OSError:
                pass
            os._exit(127)

    os.close(err_w)
    try:
        err_bytes = b""
        while True:
            chunk = os.read(err_r, 1024)
            if not chunk:
                break
            err_bytes += chunk
    finally:
        os.close(err_r)

    if err_bytes:
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
        raise RuntimeError(f"failed to launch Firefox: {err_bytes.decode('utf-8', errors='replace')}")

    # Brief liveness probe to catch immediate startup crash (e.g. missing shared lib).
    time.sleep(0.25)
    try:
        exited_pid, status = os.waitpid(pid, os.WNOHANG)
        if exited_pid == pid:
            raise RuntimeError(f"Firefox exited immediately (status={status})")
    except ChildProcessError:
        pass
    return pid


def cmd_status() -> dict[str, object]:
    binary, engine = detect_firefox_binary()
    disp_installed = display_deps_installed()
    state = _read_state()
    pid = int(state.get("pid", 0) or 0)
    running = pid > 1 and _pid_is_firefox(pid)
    if not running and state:
        _remove_state()
    return {
        "installed": bool(binary),
        "display_installed": disp_installed,
        "engine": engine,
        "binary": binary,
        "running": running,
        "pid": pid if running else 0,
        "account_id": str(state.get("account_id", "")) if running else "",
        "display_active": _is_service_active("ws-display"),
    }


def cmd_ensure_installed() -> dict[str, object]:
    binary, engine = detect_firefox_binary()
    if binary and display_deps_installed():
        return {
            "ok": True,
            "installed": True,
            "display_installed": True,
            "engine": engine,
            "binary": binary,
        }

    if INSTALL_HELPER_PATH.is_file() and os.access(INSTALL_HELPER_PATH, os.X_OK):
        subprocess.run(
            ["/usr/bin/env", "bash", str(INSTALL_HELPER_PATH)],
            check=True,
            timeout=600,
        )
    else:
        # Fallback pure-APT install of signed Debian 13 packages if helper script is absent.
        env = os.environ.copy()
        env["DEBIAN_FRONTEND"] = "noninteractive"
        apt_cfg = env.get("CAGE_APT_CONFIG", "/dev/null")
        env["APT_CONFIG"] = apt_cfg
        subprocess.run(["/usr/bin/apt-get", "update"], env=env, check=True, timeout=180)
        pkgs = []
        if not binary:
            pkgs.append("firefox-esr")
        if shutil.which("openbox") is None:
            pkgs.append("openbox")
        if shutil.which("xrandr") is None:
            pkgs.append("x11-xserver-utils")
        if pkgs:
            subprocess.run(
                ["/usr/bin/apt-get", "-o", "Acquire::Retries=3", "install", "-y", "--no-install-recommends", *pkgs],
                env=env,
                check=True,
                timeout=600,
            )

    binary, engine = detect_firefox_binary()
    disp_ok = display_deps_installed()
    if not binary or not disp_ok:
        raise RuntimeError(
            f"secure browser prerequisites incomplete after install (firefox={bool(binary)}, display={disp_ok})"
        )
    return {
        "ok": True,
        "installed": True,
        "display_installed": True,
        "engine": engine,
        "binary": binary,
    }


def cmd_open(args: argparse.Namespace) -> dict[str, object]:
    account_id = (args.account or "default").strip()
    if not is_valid_account_id(account_id, allow_default=True):
        raise ValueError("invalid account_id")
    raw_url = args.url or ""
    if getattr(args, "url_stdin", False):
        raw_url = sys.stdin.read(16384).strip()
    url = sanitize_url(raw_url)

    binary, engine = detect_firefox_binary()
    if not binary or not display_deps_installed():
        raise RuntimeError("secure browser is not installed; run ensure-installed first")

    web_name, web_uid, web_gid, web_home = _lookup_webuser()
    _, dev_uid, dev_gid, dev_home = _lookup_devuser()

    # Stop any prior secure-login Firefox instance so accounts/profiles never collide.
    _stop_firefox_process()

    # Ensure VNC password is materialized for KasmVNC in headless VM mode.
    ensure_vnc_password_synced(
        dev_home=dev_home,
        dev_uid=dev_uid,
        dev_gid=dev_gid,
        web_home=web_home,
        web_uid=web_uid,
        web_gid=web_gid,
    )
    _ensure_display_running()

    if args.width and args.height:
        try:
            resize_display(int(args.width), int(args.height))
        except Exception:
            pass

    netns_entry = load_account_netns_entry(account_id)
    locale_settings = resolve_effective_locale_settings(
        account_id,
        netns_entry=netns_entry,
        requested_timezone=args.timezone or "",
        requested_language=args.language or "",
    )
    profile_dir = prepare_secure_profile(
        web_home,
        account_id,
        locale_settings["language"],
        locale_settings["accept_languages"],
        uid=web_uid,
        gid=web_gid,
    )

    pid = launch_firefox_isolated(
        binary=binary,
        account_id=account_id,
        profile_dir=profile_dir,
        url=url,
        locale_settings=locale_settings,
        netns_entry=netns_entry,
        web_name=web_name,
        web_uid=web_uid,
        web_gid=web_gid,
        web_home=web_home,
    )

    state = {
        "pid": pid,
        "account_id": account_id,
        "engine": engine,
        "binary": binary,
        "timezone": locale_settings["timezone"],
        "language": locale_settings["language"],
        "netns": bool(netns_entry),
        "started_at": int(time.time()),
    }
    _write_state(state)
    return {
        "ok": True,
        "running": True,
        "pid": pid,
        "account_id": account_id,
        "engine": engine,
        "timezone": locale_settings["timezone"],
        "language": locale_settings["language"],
        "netns": bool(netns_entry),
        "display_active": True,
    }


def cmd_close(args: argparse.Namespace) -> dict[str, object]:
    _stop_firefox_process()
    display_stopped = False
    if args.stop_display:
        # Only stop ws-display/ws-window-manager when legacy ws-browser is not active.
        if HOST_BROWSER_MODE_PATH.exists() or not _is_service_active("ws-browser"):
            subprocess.run(
                ["/usr/bin/systemctl", "stop", "ws-window-manager", "ws-display"],
                check=False,
                capture_output=True,
                timeout=15,
            )
            display_stopped = True
    return {
        "ok": True,
        "running": False,
        "display_stopped": display_stopped,
    }


def cleanup_account_profile(web_home: Path, account_id: str) -> bool:
    if not is_valid_account_id(account_id, allow_default=False):
        raise ValueError("cleanup-account requires a valid 24-hex account_id")
    refuse_symlink(web_home)
    profiles_root = web_home / "secure-profiles"
    if not profiles_root.exists():
        return False
    refuse_symlink(profiles_root)
    target = profiles_root / account_id
    if not target.exists() and not target.is_symlink():
        return False
    refuse_symlink(target)
    shutil.rmtree(target)
    return True


def cmd_cleanup_account(args: argparse.Namespace) -> dict[str, object]:
    account_id = (args.account_id or "").strip()
    if not is_valid_account_id(account_id, allow_default=False):
        raise ValueError("cleanup-account requires a valid 24-hex account_id")
    state = _read_state()
    if state.get("account_id") == account_id:
        _stop_firefox_process()
    _, _, _, web_home = _lookup_webuser()
    removed = cleanup_account_profile(web_home, account_id)
    return {"ok": True, "account_id": account_id, "removed": removed}


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ws-secure-browser")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status")
    sub.add_parser("ensure-installed")

    p_open = sub.add_parser("open")
    p_open.add_argument("--account", default="default")
    p_open.add_argument("--url", default="")
    p_open.add_argument("--url-stdin", action="store_true", default=False)
    p_open.add_argument("--timezone", default="")
    p_open.add_argument("--language", default="")
    p_open.add_argument("--width", type=int, default=0)
    p_open.add_argument("--height", type=int, default=0)

    p_resize = sub.add_parser("resize")
    p_resize.add_argument("width", type=int)
    p_resize.add_argument("height", type=int)

    p_close = sub.add_parser("close")
    close_group = p_close.add_mutually_exclusive_group()
    close_group.add_argument("--stop-display", dest="stop_display", action="store_true", default=True)
    close_group.add_argument("--keep-display", dest="stop_display", action="store_false")

    p_clean = sub.add_parser("cleanup-account")
    p_clean.add_argument("account_id")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    try:
        args = parser.parse_args(argv)
        if args.command == "status":
            result = cmd_status()
        elif args.command == "ensure-installed":
            result = cmd_ensure_installed()
        elif args.command == "open":
            result = cmd_open(args)
        elif args.command == "resize":
            result = resize_display(args.width, args.height)
        elif args.command == "close":
            result = cmd_close(args)
        elif args.command == "cleanup-account":
            result = cmd_cleanup_account(args)
        else:
            raise ValueError(f"unknown subcommand: {args.command}")
        print(json.dumps(result))
        return 0
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
