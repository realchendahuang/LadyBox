#!/usr/bin/python3 -I
"""Run a guest account process inside an isolated Mount + UTS Linux namespace."""
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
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
    "workstation",
    "linuxbox",
    "studio",
    "node",
    "desktop",
    "host",
    "office",
)

# Keep per-account .ssh, .config (git/gh), .cache, and .local/share/code-server
# isolated inside each account namespace instead of sharing them across accounts.
SHARED_HOME_DIRS = (
    "Workspace",
    "Projects",
    "Downloads",
    ".cargo",
    ".rustup",
    ".npm",
    ".nvm",
    ".bun",
    ".pnpm-store",
    ".vscode-server",
    ".local/bin",
    ".local/lib",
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


def refuse_symlink(path: Path) -> None:
    if path.is_symlink():
        raise RuntimeError(f"symlink refused: {path.name}")


def safe_fchown(path: Path, uid: int, gid: int, *, expect_dir: bool | None = None, mode: int | None = None) -> None:
    refuse_symlink(path)
    flags = os.O_RDONLY | os.O_NOFOLLOW
    if expect_dir is True:
        flags |= getattr(os, "O_DIRECTORY", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP or path.is_symlink():
            raise RuntimeError(f"symlink refused: {path.name}") from exc
        raise
    try:
        st = os.fstat(fd)
        if expect_dir is True and not stat.S_ISDIR(st.st_mode):
            raise RuntimeError(f"expected directory: {path.name}")
        if expect_dir is False and not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"expected regular file: {path.name}")
        if mode is not None:
            os.fchmod(fd, mode)
        os.fchown(fd, uid, gid)
    finally:
        os.close(fd)


def verify_no_symlink_ancestors(root: Path, target: Path) -> None:
    refuse_symlink(root)
    rel = target.relative_to(root)
    cur = root
    for part in rel.parts:
        cur = cur / part
        refuse_symlink(cur)


def ensure_dir_chain(root: Path, target: Path, uid: int, gid: int, mode: int = 0o700) -> None:
    refuse_symlink(root)
    rel = target.relative_to(root)
    cur = root
    for part in rel.parts:
        cur = cur / part
        refuse_symlink(cur)
        try:
            os.mkdir(cur, mode)
        except FileExistsError:
            pass
        safe_fchown(cur, uid, gid, expect_dir=True)


def safe_mkdir_owned(path: Path, uid: int, gid: int, mode: int = 0o700) -> None:
    refuse_symlink(path)
    try:
        os.mkdir(path, mode)
    except FileExistsError:
        pass
    safe_fchown(path, uid, gid, expect_dir=True)


def write_owned_atomic(path: Path, content: str, mode: int, uid: int, gid: int) -> None:
    refuse_symlink(path.parent)
    refuse_symlink(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    safe_fchown(path.parent, uid, gid, expect_dir=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
            os.fchmod(handle.fileno(), mode)
            os.fchown(handle.fileno(), uid, gid)
        refuse_symlink(path)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def ensure_account_identity_files(
    base: Path,
    account_id: str,
    uid: int,
    gid: int,
    *,
    root: Path | None = None,
) -> tuple[str, Path, Path, Path]:
    if root is not None:
        ensure_dir_chain(root, base, uid, gid, mode=0o700)
    else:
        refuse_symlink(base.parent)
        refuse_symlink(base)
        base.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        safe_fchown(base.parent, uid, gid, expect_dir=True)
        safe_mkdir_owned(base, uid, gid, mode=0o700)

    persona_path = base / "persona.json"
    refuse_symlink(persona_path)
    seed = ""
    if persona_path.is_file():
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
    refuse_symlink(machine_id_path)
    valid_mid = False
    if machine_id_path.is_file():
        try:
            existing_mid = machine_id_path.read_text(encoding="utf-8").strip()
            valid_mid = bool(re.fullmatch(r"[0-9a-f]{32}", existing_mid))
        except OSError:
            valid_mid = False
    if not valid_mid:
        write_owned_atomic(machine_id_path, derive_account_machine_id(seed, account_id) + "\n", 0o644, uid, gid)

    hostname_path = base / "hostname"
    refuse_symlink(hostname_path)
    acct_hostname = ""
    if hostname_path.is_file():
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
    refuse_symlink(hosts_path)
    hosts_content = (
        "127.0.0.1\tlocalhost\n"
        f"127.0.1.1\t{acct_hostname}\n"
        "::1\tlocalhost ip6-localhost ip6-loopback\n"
    )
    write_owned_atomic(hosts_path, hosts_content, 0o644, uid, gid)

    cfg_dir = base / "config"
    safe_mkdir_owned(cfg_dir, uid, gid, mode=0o700)

    gitcfg = base / "gitconfig"
    refuse_symlink(gitcfg)
    if not gitcfg.exists():
        write_owned_atomic(gitcfg, "", 0o600, uid, gid)

    home_overlay = base / "home"
    safe_mkdir_owned(home_overlay, uid, gid, mode=0o700)

    # Preserve existing .claude.json state across CLAUDE_CONFIG_DIR -> native $HOME migration
    # using an atomic owned copy instead of a fragile hardlink.
    old_claude_json = cfg_dir / ".claude.json"
    new_claude_json = home_overlay / ".claude.json"
    refuse_symlink(new_claude_json)
    if old_claude_json.is_file() and not old_claude_json.is_symlink() and not new_claude_json.exists():
        try:
            write_owned_atomic(
                new_claude_json,
                old_claude_json.read_text(encoding="utf-8", errors="replace"),
                0o600,
                uid,
                gid,
            )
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


def bind_mount(
    libc,
    src: Path,
    dst: Path,
    *,
    recursive: bool,
    uid: int,
    gid: int,
    dst_root: Path | None = None,
) -> None:
    if src.is_symlink():
        return
    if dst_root is not None:
        verify_no_symlink_ancestors(dst_root, dst)
    else:
        refuse_symlink(dst.parent)
        refuse_symlink(dst)
    if src.is_dir():
        if dst_root is not None:
            ensure_dir_chain(dst_root, dst, uid, gid, mode=0o700)
        else:
            dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            safe_mkdir_owned(dst, uid, gid, mode=0o700)
    elif src.is_file():
        if dst_root is not None:
            ensure_dir_chain(dst_root, dst.parent, uid, gid, mode=0o700)
        else:
            dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            safe_fchown(dst.parent, uid, gid, expect_dir=True)
        if not dst.exists():
            fd = os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            try:
                os.fchown(fd, uid, gid)
            finally:
                os.close(fd)
        else:
            safe_fchown(dst, uid, gid, expect_dir=False)
    else:
        return
    flags = MS_BIND | (MS_REC if recursive else 0)
    check_call(libc.mount(os.fsencode(src), os.fsencode(dst), None, flags, None), f"bind {dst.name}")


def preserved_tmp_dirs(tmp_root: Path, target_uid: int) -> list[tuple[Path, int, int, int]]:
    preserved: list[tuple[Path, int, int, int]] = []
    candidates = (
        (tmp_root / ".X11-unix", (0, target_uid)),
        (tmp_root / f"tmux-{target_uid}", (target_uid,)),
    )
    for path, allowed_uids in candidates:
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            continue
        if st.st_uid not in allowed_uids:
            continue
        preserved.append((path, st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)))
    return preserved


def mount_private_tmp(
    libc,
    target_uid: int,
    target_gid: int,
    *,
    tmp_root: Path = Path("/tmp"),
    stage_parent: Path = Path("/run"),
) -> None:
    """Give each account namespace an isolated tmpfs /tmp while preserving X11 and tmux sockets."""
    preserved = preserved_tmp_dirs(tmp_root, target_uid)
    stage_base = stage_parent if (stage_parent.is_dir() and not stage_parent.is_symlink()) else tmp_root
    tmp_stage = Path(tempfile.mkdtemp(prefix=".ws-tmp-", dir=str(stage_base)))
    mounted_stage = False
    try:
        check_call(libc.mount(b"tmpfs", os.fsencode(tmp_stage), b"tmpfs", 0, b"mode=1777,size=256m"), "stage-tmp")
        mounted_stage = True
        for src, owner_uid, owner_gid, mode in preserved:
            dst = tmp_stage / src.name
            safe_mkdir_owned(dst, owner_uid, owner_gid, mode=mode)
            check_call(libc.mount(os.fsencode(src), os.fsencode(dst), None, MS_BIND, None), f"preserve-tmp {src.name}")
        check_call(
            libc.mount(os.fsencode(tmp_stage), os.fsencode(tmp_root), None, MS_BIND | MS_REC, None),
            "private-tmp",
        )
    finally:
        if mounted_stage:
            libc.umount2(os.fsencode(tmp_stage), MNT_DETACH)
        try:
            tmp_stage.rmdir()
        except OSError:
            pass


def mount_home_isolation(
    libc,
    account_id: str,
    real_home: Path,
    base: Path,
    target_uid: int,
    target_gid: int,
    *,
    stage_parent: Path = Path("/tmp"),
) -> None:
    stage = Path(tempfile.mkdtemp(prefix=".ws-ns-", dir=str(stage_parent)))
    mounted_stage = False
    try:
        if account_id == "default":
            # Keep default's real $HOME intact so ~/.claude and atomic ~/.claude.json
            # renames never break hardlinks or desynchronize. Overlay only the accounts
            # registry directory so sibling accounts remain invisible in this namespace.
            real_claude_dir = real_home / ".claude"
            refuse_symlink(real_claude_dir)
            if not real_claude_dir.exists():
                safe_mkdir_owned(real_claude_dir, target_uid, target_gid, mode=0o700)
            real_claude_json = real_home / ".claude.json"
            legacy_stage_json = base / "home" / ".claude.json"
            if (
                not real_claude_json.exists()
                and not real_claude_json.is_symlink()
                and legacy_stage_json.is_file()
                and not legacy_stage_json.is_symlink()
            ):
                try:
                    write_owned_atomic(
                        real_claude_json,
                        legacy_stage_json.read_text(encoding="utf-8", errors="replace"),
                        0o600,
                        target_uid,
                        target_gid,
                    )
                except OSError:
                    pass

            accts_root = real_home / ".local/share/workbench/claude-accounts"
            verify_no_symlink_ancestors(real_home, accts_root)
            check_call(libc.mount(b"tmpfs", os.fsencode(stage), b"tmpfs", 0, b"mode=0700,size=1m"), "stage-accounts")
            mounted_stage = True
            safe_fchown(stage, target_uid, target_gid, expect_dir=True)
            bind_mount(libc, base, stage / "default", recursive=False, uid=target_uid, gid=target_gid, dst_root=stage)
            check_call(
                libc.mount(os.fsencode(stage), os.fsencode(accts_root), None, MS_BIND | MS_REC, None),
                "overlay-accounts",
            )
            return

        check_call(libc.mount(os.fsencode(base / "home"), os.fsencode(stage), None, MS_BIND, None), "stage-home")
        mounted_stage = True
        for rel in SHARED_HOME_DIRS:
            src = real_home / rel
            try:
                verify_no_symlink_ancestors(real_home, src)
            except RuntimeError:
                continue
            if src.is_dir():
                bind_mount(libc, src, stage / rel, recursive=True, uid=target_uid, gid=target_gid, dst_root=stage)
        for rel in SHARED_HOME_FILES:
            src = real_home / rel
            try:
                verify_no_symlink_ancestors(real_home, src)
            except RuntimeError:
                continue
            if src.is_file():
                bind_mount(libc, src, stage / rel, recursive=False, uid=target_uid, gid=target_gid, dst_root=stage)

        bind_mount(libc, base / "config", stage / ".claude", recursive=False, uid=target_uid, gid=target_gid, dst_root=stage)
        bind_mount(libc, base / "gitconfig", stage / ".gitconfig", recursive=False, uid=target_uid, gid=target_gid, dst_root=stage)

        acct_slot_parent = stage / ".local/share/workbench/claude-accounts"
        ensure_dir_chain(stage, acct_slot_parent, target_uid, target_gid, mode=0o700)
        # Non-recursive bind exposes only this account's metadata file slot (e.g. quota.json)
        # while hiding every other registered account directory from the mount namespace.
        bind_mount(libc, base, acct_slot_parent / account_id, recursive=False, uid=target_uid, gid=target_gid, dst_root=stage)

        check_call(libc.mount(os.fsencode(stage), os.fsencode(real_home), None, MS_BIND | MS_REC, None), "overlay-home")
    finally:
        if mounted_stage:
            libc.umount2(os.fsencode(stage), MNT_DETACH)
        try:
            stage.rmdir()
        except OSError:
            pass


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
    if (account_id != "default" and not re.fullmatch(r"[0-9a-f]{24}", account_id)) or not command:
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
        base, account_id, target_uid, target_gid, root=real_home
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

    mount_home_isolation(libc, account_id, real_home, base, target_uid, target_gid)

    try:
        mount_private_tmp(libc, target_uid, target_gid)
    except Exception as exc:
        print(format_sanitized_error(exc), file=sys.stderr)

    os.initgroups(pw.pw_name, target_gid)
    os.setresgid(target_gid, target_gid, target_gid)
    os.setresuid(target_uid, target_uid, target_uid)

    try:
        os.chdir(orig_cwd)
    except OSError:
        os.chdir(real_home)

    env = os.environ.copy()
    drops = ("SUDO_COMMAND", "SUDO_USER", "SUDO_UID", "SUDO_GID", "GIT_CONFIG_GLOBAL")
    if account_id != "default":
        drops = (*drops, "CLAUDE_CONFIG_DIR")
    for drop in drops:
        env.pop(drop, None)
    env["HOME"] = str(real_home)
    env["USER"] = pw.pw_name
    env["LOGNAME"] = pw.pw_name
    os.execvpe(command[0], command, env)
    return 1


def format_sanitized_error(exc: Exception) -> str:
    if isinstance(exc, OSError):
        detail = exc.strerror or str(exc)
    else:
        detail = str(exc)
    detail = re.sub(r"/(?:home|Users)/[^\s:/]+", "<home>", detail)
    detail = re.sub(r"[\r\n\t]+", " ", detail).strip()
    if len(detail) > 200:
        detail = detail[:197] + "..."
    return f"ws-account-ns: {type(exc).__name__}: {detail}" if detail else f"ws-account-ns: {type(exc).__name__}"


def main(argv: list[str]) -> int:
    if argv == ["--probe"]:
        return probe_namespace_support()
    if len(argv) < 3 or argv[1] != "--":
        print("usage: ws-account-ns <account_id> -- <command> [args...]", file=sys.stderr)
        return 2
    try:
        return run_in_namespace(argv[0], argv[2:])
    except Exception as exc:
        print(format_sanitized_error(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
