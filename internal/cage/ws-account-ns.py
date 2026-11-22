#!/usr/bin/python3 -I
"""Run a guest account process inside an isolated Mount + UTS Linux namespace."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import sys
import tempfile

CLONE_NEWNS = 0x00020000
CLONE_NEWUTS = 0x04000000
MS_BIND = 0x1000
MS_REC = 0x4000
MS_SLAVE = 0x80000
MNT_DETACH = 0x2

HOSTNAME_STEMS = (
    "debian",
    "ubuntu",
    "thinkpad",
    "workstation",
    "devbox",
    "linuxbox",
    "studio",
    "node",
)

SHARED_HOME_DIRS = (
    "Workspace",
    "Projects",
    "Downloads",
    ".cache",
    ".cargo",
    ".rustup",
    ".npm",
    ".nvm",
    ".bun",
    ".pnpm-store",
    ".ssh",
    ".config",
    ".vscode-server",
    ".local/bin",
    ".local/lib",
    ".local/share/code-server",
    ".local/share/mise",
    ".local/share/pnpm",
    ".local/share/uv",
)

SHARED_HOME_FILES = (
    ".bashrc",
    ".bash_profile",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".vimrc",
    ".tmux.conf",
)


def derive_account_machine_id(seed: str, account_id: str) -> str:
    raw = hashlib.sha256(f"ws-acct-machine-id-v1:{seed}:{account_id}".encode("utf-8")).hexdigest()[:32]
    variant = f"{(int(raw[16], 16) & 0x3) | 0x8:x}"
    return raw[:12] + "4" + raw[13:16] + variant + raw[17:]


def derive_account_hostname(seed: str, account_id: str) -> str:
    digest = hashlib.sha256(f"ws-acct-hostname-v1:{seed}:{account_id}".encode("utf-8")).digest()
    stem = HOSTNAME_STEMS[digest[0] % len(HOSTNAME_STEMS)]
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    max_suffix = min(5, 14 - len(stem))
    suffix_len = max(3, max_suffix)
    suffix = "".join(alphabet[digest[1 + i] % len(alphabet)] for i in range(suffix_len))
    return f"{stem}-{suffix}"


def write_owned_atomic(path: Path, content: str, mode: int, uid: int, gid: int) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(path.parent, uid, gid)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, mode)
        os.chown(tmp_name, uid, gid)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def ensure_account_identity_files(base: Path, account_id: str, uid: int, gid: int) -> tuple[str, Path, Path, Path]:
    if base.exists() and base.is_symlink():
        raise RuntimeError("symlinked account base refused")
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(base, uid, gid)
    os.chown(base.parent, uid, gid)

    persona_path = base / "persona.json"
    seed = ""
    if persona_path.is_file() and not persona_path.is_symlink():
        try:
            loaded = json.loads(persona_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("seed"), str):
                seed = loaded["seed"]
        except (OSError, ValueError):
            seed = ""
    if not re.fullmatch(r"[0-9a-f]{16,64}", seed):
        seed = hashlib.sha256(b"claude-account-persona-v1:" + account_id.encode("utf-8")).hexdigest()[:24]
        write_owned_atomic(persona_path, json.dumps({"version": 1, "seed": seed}, separators=(",", ":")), 0o600, uid, gid)

    machine_id_path = base / "machine-id"
    valid_mid = False
    if machine_id_path.is_file() and not machine_id_path.is_symlink():
        try:
            existing_mid = machine_id_path.read_text(encoding="utf-8").strip()
            valid_mid = bool(re.fullmatch(r"[0-9a-f]{32}", existing_mid))
        except OSError:
            valid_mid = False
    if not valid_mid:
        write_owned_atomic(machine_id_path, derive_account_machine_id(seed, account_id) + "\n", 0o644, uid, gid)

    hostname_path = base / "hostname"
    acct_hostname = ""
    if hostname_path.is_file() and not hostname_path.is_symlink():
        try:
            candidate = hostname_path.read_text(encoding="utf-8").strip()
            if re.fullmatch(r"[a-z][a-z0-9-]{1,13}[a-z0-9]", candidate):
                acct_hostname = candidate
        except OSError:
            acct_hostname = ""
    if not acct_hostname:
        acct_hostname = derive_account_hostname(seed, account_id)
        write_owned_atomic(hostname_path, acct_hostname + "\n", 0o644, uid, gid)

    hosts_path = base / "hosts"
    hosts_content = (
        "127.0.0.1\tlocalhost\n"
        f"127.0.1.1\t{acct_hostname}\n"
        "::1\tlocalhost ip6-localhost ip6-loopback\n"
    )
    write_owned_atomic(hosts_path, hosts_content, 0o644, uid, gid)

    cfg_dir = base / "config"
    cfg_dir.mkdir(mode=0o700, exist_ok=True)
    os.chown(cfg_dir, uid, gid)

    gitcfg = base / "gitconfig"
    if not gitcfg.exists():
        write_owned_atomic(gitcfg, "", 0o600, uid, gid)

    home_overlay = base / "home"
    home_overlay.mkdir(mode=0o700, exist_ok=True)
    os.chown(home_overlay, uid, gid)

    # Preserve existing .claude.json state across CLAUDE_CONFIG_DIR -> native $HOME migration.
    old_claude_json = cfg_dir / ".claude.json"
    new_claude_json = home_overlay / ".claude.json"
    if old_claude_json.is_file() and not old_claude_json.is_symlink() and not new_claude_json.exists():
        try:
            os.link(old_claude_json, new_claude_json)
        except OSError:
            pass

    return acct_hostname, machine_id_path, hostname_path, hosts_path


def load_libc():
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    libc.unshare.argtypes = [ctypes.c_int]
    libc.unshare.restype = ctypes.c_int
    libc.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_void_p]
    libc.mount.restype = ctypes.c_int
    libc.umount2.argtypes = [ctypes.c_char_p, ctypes.c_int]
    libc.umount2.restype = ctypes.c_int
    libc.sethostname.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
    libc.sethostname.restype = ctypes.c_int
    return libc


def check_call(rc: int, label: str) -> None:
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{label}: {os.strerror(err)}")


def bind_mount(libc, src: Path, dst: Path, *, recursive: bool, uid: int, gid: int) -> None:
    if src.is_symlink():
        return
    if src.is_dir():
        dst.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chown(dst, uid, gid)
        except OSError:
            pass
    elif src.is_file():
        dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not dst.exists():
            dst.touch(mode=0o600)
            try:
                os.chown(dst, uid, gid)
            except OSError:
                pass
    else:
        return
    flags = MS_BIND | (MS_REC if recursive else 0)
    check_call(libc.mount(os.fsencode(src), os.fsencode(dst), None, flags, None), f"bind {dst}")


def probe_namespace_support() -> int:
    if not sys.platform.startswith("linux") or os.geteuid() != 0:
        return 1
    try:
        libc = load_libc()
        check_call(libc.unshare(CLONE_NEWNS | CLONE_NEWUTS), "unshare")
        check_call(libc.mount(None, b"/", None, MS_REC | MS_SLAVE, None), "slave-root")
        return 0
    except Exception:
        return 1


def run_in_namespace(account_id: str, command: list[str]) -> int:
    if not re.fullmatch(r"[0-9a-f]{24}", account_id) or not command:
        raise ValueError("invalid arguments")
    if not sys.platform.startswith("linux") or os.geteuid() != 0:
        raise PermissionError("linux root required")

    sudo_uid_raw = os.environ.get("SUDO_UID", "").strip()
    if not sudo_uid_raw.isdigit():
        raise PermissionError("SUDO_UID required")
    target_uid = int(sudo_uid_raw)
    if target_uid <= 0:
        raise PermissionError("refusing root target")
    pw = pwd.getpwuid(target_uid)
    target_gid = pw.pw_gid
    real_home = Path(pw.pw_dir).resolve()
    if not real_home.is_dir() or real_home.stat().st_uid != target_uid:
        raise PermissionError("unexpected home ownership")

    orig_cwd = os.getcwd()
    base = real_home / ".local/share/workbench/claude-accounts" / account_id
    acct_hostname, machine_id_path, hostname_path, hosts_path = ensure_account_identity_files(
        base, account_id, target_uid, target_gid
    )

    libc = load_libc()
    check_call(libc.unshare(CLONE_NEWNS | CLONE_NEWUTS), "unshare")
    check_call(libc.mount(None, b"/", None, MS_REC | MS_SLAVE, None), "slave-root")
    host_bytes = acct_hostname.encode("ascii")
    check_call(libc.sethostname(host_bytes, len(host_bytes)), "sethostname")

    etc_machine_id = Path("/etc/machine-id")
    if etc_machine_id.is_file():
        check_call(libc.mount(os.fsencode(machine_id_path), b"/etc/machine-id", None, MS_BIND, None), "machine-id")
    dbus_mid = Path("/var/lib/dbus/machine-id")
    if dbus_mid.exists() and not dbus_mid.is_symlink() and dbus_mid.is_file():
        check_call(libc.mount(os.fsencode(machine_id_path), os.fsencode(dbus_mid), None, MS_BIND, None), "dbus-machine-id")
    if Path("/etc/hostname").is_file():
        check_call(libc.mount(os.fsencode(hostname_path), b"/etc/hostname", None, MS_BIND, None), "hostname")
    if Path("/etc/hosts").is_file():
        check_call(libc.mount(os.fsencode(hosts_path), b"/etc/hosts", None, MS_BIND, None), "hosts")

    stage = Path(tempfile.mkdtemp(prefix=".ws-ns-", dir="/tmp"))
    try:
        check_call(libc.mount(os.fsencode(base / "home"), os.fsencode(stage), None, MS_BIND, None), "stage-home")
        for rel in SHARED_HOME_DIRS:
            src = real_home / rel
            if src.is_dir() and not src.is_symlink():
                for parent_rel in reversed((stage / rel).parents):
                    if str(parent_rel).startswith(str(stage)) and parent_rel != stage:
                        parent_rel.mkdir(mode=0o700, exist_ok=True)
                        try:
                            os.chown(parent_rel, target_uid, target_gid)
                        except OSError:
                            pass
                bind_mount(libc, src, stage / rel, recursive=True, uid=target_uid, gid=target_gid)
        for rel in SHARED_HOME_FILES:
            src = real_home / rel
            if src.is_file() and not src.is_symlink():
                bind_mount(libc, src, stage / rel, recursive=False, uid=target_uid, gid=target_gid)

        bind_mount(libc, base / "config", stage / ".claude", recursive=False, uid=target_uid, gid=target_gid)
        bind_mount(libc, base / "gitconfig", stage / ".gitconfig", recursive=False, uid=target_uid, gid=target_gid)
        acct_slot_parent = stage / ".local/share/workbench/claude-accounts"
        for anc in (stage / ".local", stage / ".local/share", stage / ".local/share/workbench", acct_slot_parent):
            anc.mkdir(mode=0o700, exist_ok=True)
            os.chown(anc, target_uid, target_gid)
        # Non-recursive bind exposes only this account's metadata file slot (e.g. quota.json)
        # while hiding every other registered account directory from the mount namespace.
        bind_mount(libc, base, acct_slot_parent / account_id, recursive=False, uid=target_uid, gid=target_gid)

        check_call(libc.mount(os.fsencode(stage), os.fsencode(real_home), None, MS_BIND | MS_REC, None), "overlay-home")
        libc.umount2(os.fsencode(stage), MNT_DETACH)
    finally:
        try:
            stage.rmdir()
        except OSError:
            pass

    os.initgroups(pw.pw_name, target_gid)
    os.setresgid(target_gid, target_gid, target_gid)
    os.setresuid(target_uid, target_uid, target_uid)

    try:
        os.chdir(orig_cwd)
    except OSError:
        os.chdir(real_home)

    env = os.environ.copy()
    for drop in ("SUDO_COMMAND", "SUDO_USER", "SUDO_UID", "SUDO_GID", "CLAUDE_CONFIG_DIR", "GIT_CONFIG_GLOBAL"):
        env.pop(drop, None)
    env["HOME"] = str(real_home)
    env["USER"] = pw.pw_name
    env["LOGNAME"] = pw.pw_name
    os.execvpe(command[0], command, env)
    return 1


def main(argv: list[str]) -> int:
    if argv == ["--probe"]:
        return probe_namespace_support()
    if len(argv) < 3 or argv[1] != "--":
        print("usage: ws-account-ns <account_id> -- <command> [args...]", file=sys.stderr)
        return 2
    try:
        return run_in_namespace(argv[0], argv[2:])
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
