#!/usr/bin/python3 -I
"""Run a guest account process inside an isolated Mount + UTS Linux namespace."""
import contextlib
import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import subprocess
import sys
import tempfile

CLONE_NEWNS = 0x00020000
CLONE_NEWUTS = 0x04000000
CLONE_NEWNET = 0x40000000
ACCOUNT_NETNS_MAP_PATH = Path("/etc/workbench/account-netns.json")
DEFAULT_ZONEINFO_ROOT = Path("/usr/share/zoneinfo")
MS_RDONLY = 0x1
MS_REMOUNT = 0x20
MS_BIND = 0x1000
MS_REC = 0x4000
MS_SLAVE = 0x80000
MNT_DETACH = 0x2

DEFAULT_STAGE_PARENT = Path("/run/ws-account-ns")

_IANA_TZ_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_+-]{0,31}$")
_LOCALE_RE = re.compile(r"^[a-z]{2,3}_[A-Z]{2}\.UTF-8$")
_IPV4_RE = re.compile(r"^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$")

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


@contextlib.contextmanager
def as_effective_user(uid: int, gid: int):
    """Temporarily drop root euid/egid/supplementary groups while touching user-controlled paths."""
    orig_euid = os.geteuid()
    orig_egid = os.getegid()
    dropped = orig_euid == 0 and (uid != 0 or gid != 0)
    if not dropped:
        yield
        return

    has_groups = hasattr(os, "getgroups") and hasattr(os, "setgroups")
    orig_groups = os.getgroups() if has_groups else None
    changed_egid = False
    changed_groups = False
    changed_euid = False
    try:
        os.setegid(gid)
        changed_egid = True
        if orig_groups is not None:
            os.setgroups([])
            changed_groups = True
        os.seteuid(uid)
        changed_euid = True
        yield
    finally:
        restore_err: Exception | None = None
        if changed_euid:
            try:
                os.seteuid(orig_euid)
            except Exception as exc:
                restore_err = exc
        if changed_groups and orig_groups is not None:
            try:
                os.setgroups(orig_groups)
            except Exception as exc:
                if restore_err is None:
                    restore_err = exc
        if changed_egid:
            try:
                os.setegid(orig_egid)
            except Exception as exc:
                if restore_err is None:
                    restore_err = exc
        if restore_err is not None:
            raise restore_err


def _open_nofollow_dir(path: Path, *, dir_fd: int | None = None) -> int:
    flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
    try:
        fd = os.open(path if dir_fd is None else str(path), flags, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            name = path.name if isinstance(path, Path) else str(path)
            raise RuntimeError(f"symlink refused: {name}") from exc
        raise
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode):
        os.close(fd)
        name = path.name if isinstance(path, Path) else str(path)
        raise RuntimeError(f"expected directory: {name}")
    return fd


def _open_dir_chain_fd(
    root: Path,
    target: Path,
    uid: int,
    gid: int,
    *,
    create: bool,
    mode: int = 0o700,
    root_fd: int | None = None,
) -> int:
    """Walk from root to target strictly via per-component openat(..., O_NOFOLLOW|O_DIRECTORY)."""
    rel = target.relative_to(root)
    if root_fd is not None:
        cur_fd = os.dup(root_fd)
    else:
        refuse_symlink(root)
        cur_fd = _open_nofollow_dir(root)
    try:
        for part in rel.parts:
            if not part or part in (".", "..") or "/" in part:
                raise RuntimeError(f"invalid path component: {part}")
            try:
                st = os.lstat(part, dir_fd=cur_fd)
                if stat.S_ISLNK(st.st_mode):
                    raise RuntimeError(f"symlink refused: {part}")
                if not stat.S_ISDIR(st.st_mode):
                    raise RuntimeError(f"expected directory: {part}")
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, mode, dir_fd=cur_fd)
                except FileExistsError:
                    pass
            next_fd = _open_nofollow_dir(Path(part), dir_fd=cur_fd)
            try:
                if create:
                    st = os.fstat(next_fd)
                    if os.geteuid() == 0 and (st.st_uid != uid or st.st_gid != gid):
                        os.fchown(next_fd, uid, gid)
            except Exception:
                os.close(next_fd)
                raise
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise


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
        if os.geteuid() == 0 and (st.st_uid != uid or st.st_gid != gid):
            os.fchown(fd, uid, gid)
    finally:
        os.close(fd)


def verify_no_symlink_ancestors(root: Path, target: Path, *, root_fd: int | None = None) -> None:
    rel = target.relative_to(root)
    if root_fd is not None:
        cur_fd = os.dup(root_fd)
    else:
        refuse_symlink(root)
        cur_fd = _open_nofollow_dir(root)
    try:
        parts = rel.parts
        for idx, part in enumerate(parts):
            try:
                st = os.lstat(part, dir_fd=cur_fd)
            except FileNotFoundError:
                return
            if stat.S_ISLNK(st.st_mode):
                raise RuntimeError(f"symlink refused: {part}")
            if idx < len(parts) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    return
                next_fd = _open_nofollow_dir(Path(part), dir_fd=cur_fd)
                os.close(cur_fd)
                cur_fd = next_fd
    finally:
        os.close(cur_fd)


def ensure_dir_chain(
    root: Path,
    target: Path,
    uid: int,
    gid: int,
    mode: int = 0o700,
    *,
    root_fd: int | None = None,
) -> None:
    fd = _open_dir_chain_fd(root, target, uid, gid, create=True, mode=mode, root_fd=root_fd)
    os.close(fd)


def safe_mkdir_owned(path: Path, uid: int, gid: int, mode: int = 0o700, *, dir_fd: int | None = None) -> None:
    if dir_fd is not None:
        name = path.name
        try:
            st = os.lstat(name, dir_fd=dir_fd)
            if stat.S_ISLNK(st.st_mode):
                raise RuntimeError(f"symlink refused: {name}")
            if not stat.S_ISDIR(st.st_mode):
                raise RuntimeError(f"expected directory: {name}")
        except FileNotFoundError:
            try:
                os.mkdir(name, mode, dir_fd=dir_fd)
            except FileExistsError:
                pass
        fd = _open_nofollow_dir(Path(name), dir_fd=dir_fd)
        try:
            st = os.fstat(fd)
            if os.geteuid() == 0 and (st.st_uid != uid or st.st_gid != gid):
                os.fchown(fd, uid, gid)
        finally:
            os.close(fd)
        return
    refuse_symlink(path)
    try:
        os.mkdir(path, mode)
    except FileExistsError:
        pass
    safe_fchown(path, uid, gid, expect_dir=True)


def write_owned_bytes_atomic_at(dir_fd: int, name: str, data: bytes, mode: int, uid: int, gid: int) -> None:
    try:
        st = os.lstat(name, dir_fd=dir_fd)
        if stat.S_ISLNK(st.st_mode):
            raise RuntimeError(f"symlink refused: {name}")
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"expected regular file: {name}")
    except FileNotFoundError:
        pass
    tmp_name = f".{name}-{secrets.token_hex(6)}"
    fd = os.open(tmp_name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode, dir_fd=dir_fd)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            os.fchmod(handle.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(handle.fileno(), uid, gid)
        try:
            st = os.lstat(name, dir_fd=dir_fd)
            if stat.S_ISLNK(st.st_mode):
                raise RuntimeError(f"symlink refused: {name}")
        except FileNotFoundError:
            pass
        os.replace(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except Exception:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except OSError:
            pass
        raise


def write_owned_atomic_at(dir_fd: int, name: str, content: str, mode: int, uid: int, gid: int) -> None:
    write_owned_bytes_atomic_at(dir_fd, name, content.encode("utf-8"), mode, uid, gid)


MAX_DOTFILE_COPY_BYTES = 2 * 1024 * 1024


def seed_account_dotfiles(real_home: Path, base: Path, uid: int, gid: int) -> None:
    """Copy shell dotfiles once into an account's private base/home so each account is writable and isolated."""
    with as_effective_user(uid, gid):
        base_fd = _open_dir_chain_fd(real_home, base, uid, gid, create=True, mode=0o700)
        try:
            try:
                marker_st = os.lstat(".dotfiles-seeded", dir_fd=base_fd)
                if stat.S_ISLNK(marker_st.st_mode):
                    raise RuntimeError("symlink refused: .dotfiles-seeded")
                return
            except FileNotFoundError:
                pass

            safe_mkdir_owned(Path("home"), uid, gid, mode=0o700, dir_fd=base_fd)
            home_fd = _open_nofollow_dir(Path("home"), dir_fd=base_fd)
            real_home_fd = _open_nofollow_dir(real_home)
            try:
                for rel in SHARED_HOME_FILES:
                    try:
                        src_fd = os.open(rel, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=real_home_fd)
                    except OSError:
                        continue
                    try:
                        src_st = os.fstat(src_fd)
                        if not stat.S_ISREG(src_st.st_mode) or src_st.st_size > MAX_DOTFILE_COPY_BYTES:
                            continue
                        with os.fdopen(src_fd, "rb") as handle:
                            src_fd = -1
                            raw = handle.read(MAX_DOTFILE_COPY_BYTES + 1)
                        if len(raw) > MAX_DOTFILE_COPY_BYTES:
                            continue
                    finally:
                        if src_fd >= 0:
                            os.close(src_fd)

                    try:
                        dst_st = os.lstat(rel, dir_fd=home_fd)
                        if stat.S_ISLNK(dst_st.st_mode):
                            raise RuntimeError(f"symlink refused: {rel}")
                        if not stat.S_ISREG(dst_st.st_mode):
                            continue
                        # Preserve any existing non-empty user dotfile; replace only 0-byte placeholders
                        # left behind by previous read-only bind-mount versions.
                        if dst_st.st_size > 0:
                            continue
                    except FileNotFoundError:
                        pass

                    dst_mode = (stat.S_IMODE(src_st.st_mode) & 0o644) | 0o600
                    write_owned_bytes_atomic_at(home_fd, rel, raw, dst_mode, uid, gid)
            finally:
                os.close(real_home_fd)
                os.close(home_fd)

            write_owned_atomic_at(base_fd, ".dotfiles-seeded", "1\n", 0o600, uid, gid)
        finally:
            os.close(base_fd)


def read_regular_text_at(dir_fd: int, name: str) -> str | None:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise RuntimeError(f"symlink refused: {name}") from exc
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"expected regular file: {name}")
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as handle:
            fd = -1
            return handle.read()
    finally:
        if fd >= 0:
            os.close(fd)


def write_owned_atomic(path: Path, content: str, mode: int, uid: int, gid: int) -> None:
    refuse_symlink(path.parent)
    refuse_symlink(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent_fd = _open_nofollow_dir(path.parent)
    try:
        if os.geteuid() == 0:
            st = os.fstat(parent_fd)
            if st.st_uid != uid or st.st_gid != gid:
                os.fchown(parent_fd, uid, gid)
        write_owned_atomic_at(parent_fd, path.name, content, mode, uid, gid)
    finally:
        os.close(parent_fd)


def ensure_root_stage_parent(stage_parent: Path) -> Path:
    """Create and verify a private 0700 staging directory (owned by root when privileged)."""
    refuse_symlink(stage_parent)
    if not stage_parent.exists():
        stage_parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = _open_nofollow_dir(stage_parent)
    try:
        os.fchmod(fd, 0o700)
        st = os.fstat(fd)
        if os.geteuid() == 0:
            if st.st_uid != 0 or st.st_gid != 0:
                os.fchown(fd, 0, 0)
            st = os.fstat(fd)
            if st.st_uid != 0 or (stat.S_IMODE(st.st_mode) & 0o077) != 0:
                raise PermissionError("unsafe staging directory permissions")
    finally:
        os.close(fd)
    return stage_parent


def ensure_account_identity_files(
    base: Path,
    account_id: str,
    uid: int,
    gid: int,
    *,
    root: Path | None = None,
) -> tuple[str, Path, Path, Path]:
    with as_effective_user(uid, gid):
        if root is not None:
            base_fd = _open_dir_chain_fd(root, base, uid, gid, create=True, mode=0o700)
        else:
            refuse_symlink(base.parent)
            refuse_symlink(base)
            base.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            safe_fchown(base.parent, uid, gid, expect_dir=True)
            safe_mkdir_owned(base, uid, gid, mode=0o700)
            base_fd = _open_nofollow_dir(base)

        try:
            seed = ""
            persona_raw = read_regular_text_at(base_fd, "persona.json")
            if persona_raw is not None:
                try:
                    loaded = json.loads(persona_raw)
                    if isinstance(loaded, dict) and isinstance(loaded.get("seed"), str):
                        seed = loaded["seed"]
                except ValueError:
                    seed = ""
            if not re.fullmatch(r"[0-9a-f]{16,64}", seed):
                seed = hashlib.sha256(b"claude-account-persona-v1:" + account_id.encode("utf-8")).hexdigest()[:24]
                write_owned_atomic_at(
                    base_fd,
                    "persona.json",
                    json.dumps({"version": 1, "seed": seed}, separators=(",", ":")),
                    0o600,
                    uid,
                    gid,
                )

            machine_id_path = base / "machine-id"
            existing_mid = read_regular_text_at(base_fd, "machine-id")
            valid_mid = bool(existing_mid and re.fullmatch(r"[0-9a-f]{32}", existing_mid.strip()))
            if not valid_mid:
                write_owned_atomic_at(base_fd, "machine-id", derive_account_machine_id(seed, account_id) + "\n", 0o644, uid, gid)

            hostname_path = base / "hostname"
            acct_hostname = ""
            existing_host = read_regular_text_at(base_fd, "hostname")
            if existing_host is not None:
                candidate = existing_host.strip()
                if re.fullmatch(r"[a-z][a-z0-9-]{1,13}[a-z0-9]", candidate):
                    acct_hostname = candidate
            if not acct_hostname:
                acct_hostname = derive_account_hostname(seed, account_id)
                write_owned_atomic_at(base_fd, "hostname", acct_hostname + "\n", 0o644, uid, gid)

            hosts_path = base / "hosts"
            hosts_content = (
                "127.0.0.1\tlocalhost\n"
                f"127.0.1.1\t{acct_hostname}\n"
                "::1\tlocalhost ip6-localhost ip6-loopback\n"
            )
            write_owned_atomic_at(base_fd, "hosts", hosts_content, 0o644, uid, gid)

            safe_mkdir_owned(Path("config"), uid, gid, mode=0o700, dir_fd=base_fd)

            existing_gitcfg = read_regular_text_at(base_fd, "gitconfig")
            if existing_gitcfg is None:
                write_owned_atomic_at(base_fd, "gitconfig", "", 0o600, uid, gid)

            safe_mkdir_owned(Path("home"), uid, gid, mode=0o700, dir_fd=base_fd)

            # Preserve existing .claude.json state across CLAUDE_CONFIG_DIR -> native $HOME migration
            # using an atomic owned copy instead of a fragile hardlink.
            cfg_fd = _open_nofollow_dir(Path("config"), dir_fd=base_fd)
            try:
                old_claude_content = read_regular_text_at(cfg_fd, ".claude.json")
            except RuntimeError:
                old_claude_content = None
            finally:
                os.close(cfg_fd)

            home_fd = _open_nofollow_dir(Path("home"), dir_fd=base_fd)
            try:
                existing_new = read_regular_text_at(home_fd, ".claude.json")
                if old_claude_content is not None and existing_new is None:
                    try:
                        write_owned_atomic_at(home_fd, ".claude.json", old_claude_content, 0o600, uid, gid)
                    except OSError:
                        pass
            finally:
                os.close(home_fd)

            return acct_hostname, machine_id_path, hostname_path, hosts_path
        finally:
            os.close(base_fd)


def load_libc():
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    libc.unshare.argtypes = [ctypes.c_int]
    libc.unshare.restype = ctypes.c_int
    libc.setns.argtypes = [ctypes.c_int, ctypes.c_int]
    libc.setns.restype = ctypes.c_int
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
    dst_root_fd: int | None = None,
    readonly: bool = False,
) -> None:
    if src.is_symlink():
        return
    if dst_root is not None:
        verify_no_symlink_ancestors(dst_root, dst, root_fd=dst_root_fd)
    else:
        refuse_symlink(dst.parent)
        refuse_symlink(dst)
    if src.is_dir():
        with as_effective_user(uid, gid):
            if dst_root is not None:
                ensure_dir_chain(dst_root, dst, uid, gid, mode=0o700, root_fd=dst_root_fd)
            else:
                dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                safe_mkdir_owned(dst, uid, gid, mode=0o700)
    elif src.is_file():
        with as_effective_user(uid, gid):
            if dst_root is not None:
                parent_fd = _open_dir_chain_fd(dst_root, dst.parent, uid, gid, create=True, mode=0o700, root_fd=dst_root_fd)
            else:
                dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                parent_fd = _open_nofollow_dir(dst.parent)
            try:
                try:
                    st = os.lstat(dst.name, dir_fd=parent_fd)
                    if stat.S_ISLNK(st.st_mode):
                        raise RuntimeError(f"symlink refused: {dst.name}")
                    if not stat.S_ISREG(st.st_mode):
                        raise RuntimeError(f"expected regular file: {dst.name}")
                except FileNotFoundError:
                    fd = os.open(dst.name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent_fd)
                    try:
                        if os.geteuid() == 0:
                            os.fchown(fd, uid, gid)
                    finally:
                        os.close(fd)
            finally:
                os.close(parent_fd)
    else:
        return
    flags = MS_BIND | (MS_REC if recursive else 0)
    check_call(libc.mount(os.fsencode(src), os.fsencode(dst), None, flags, None), f"bind {dst.name}")
    if readonly:
        ro_flags = MS_BIND | MS_REMOUNT | MS_RDONLY | (MS_REC if recursive else 0)
        check_call(libc.mount(None, os.fsencode(dst), None, ro_flags, None), f"ro-bind {dst.name}")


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
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> None:
    """Give each account namespace an isolated tmpfs /tmp while preserving X11 and tmux sockets."""
    preserved = preserved_tmp_dirs(tmp_root, target_uid)
    stage_base = ensure_root_stage_parent(stage_parent)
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
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> None:
    stage_base = ensure_root_stage_parent(stage_parent)
    stage = Path(tempfile.mkdtemp(prefix=".ws-ns-", dir=str(stage_base)))
    mounted_stage = False
    stage_fd: int | None = None
    try:
        if account_id == "default":
            # Keep default's real $HOME intact so ~/.claude and atomic ~/.claude.json
            # renames never break hardlinks or desynchronize. Overlay only the accounts
            # registry directory so sibling accounts remain invisible in this namespace.
            with as_effective_user(target_uid, target_gid):
                home_fd = _open_nofollow_dir(real_home)
                try:
                    safe_mkdir_owned(Path(".claude"), target_uid, target_gid, mode=0o700, dir_fd=home_fd)
                    existing_real_json = read_regular_text_at(home_fd, ".claude.json")
                    if existing_real_json is None:
                        base_home = base / "home"
                        if base_home.is_dir() and not base_home.is_symlink():
                            legacy_fd = _open_nofollow_dir(base_home)
                            try:
                                legacy_content = read_regular_text_at(legacy_fd, ".claude.json")
                            except RuntimeError:
                                legacy_content = None
                            finally:
                                os.close(legacy_fd)
                            if legacy_content is not None:
                                try:
                                    write_owned_atomic_at(home_fd, ".claude.json", legacy_content, 0o600, target_uid, target_gid)
                                except OSError:
                                    pass
                finally:
                    os.close(home_fd)

            accts_root = real_home / ".local/share/workbench/claude-accounts"
            verify_no_symlink_ancestors(real_home, accts_root)
            tmpfs_opts = f"mode=0700,size=1m,uid={target_uid},gid={target_gid}".encode("ascii")
            check_call(libc.mount(b"tmpfs", os.fsencode(stage), b"tmpfs", 0, tmpfs_opts), "stage-accounts")
            mounted_stage = True
            # Open stage_fd as root AFTER mounting so dropped-privilege calls traverse
            # exclusively via dir_fd without crossing 0700 root:root /run/ws-account-ns.
            stage_fd = _open_nofollow_dir(stage)
            bind_mount(
                libc,
                base,
                stage / "default",
                recursive=False,
                uid=target_uid,
                gid=target_gid,
                dst_root=stage,
                dst_root_fd=stage_fd,
            )
            check_call(
                libc.mount(os.fsencode(stage), os.fsencode(accts_root), None, MS_BIND | MS_REC, None),
                "overlay-accounts",
            )
            return

        # Seed private writable copies of shell dotfiles once into base/home instead of
        # read-only bind-mounting them (which breaks nvm/uv/bun/rustup/vim with EROFS/EBUSY).
        seed_account_dotfiles(real_home, base, target_uid, target_gid)

        verify_no_symlink_ancestors(real_home, base / "home")
        check_call(libc.mount(os.fsencode(base / "home"), os.fsencode(stage), None, MS_BIND, None), "stage-home")
        mounted_stage = True
        stage_fd = _open_nofollow_dir(stage)
        for rel in SHARED_HOME_DIRS:
            src = real_home / rel
            try:
                verify_no_symlink_ancestors(real_home, src)
            except RuntimeError:
                continue
            if src.is_dir() and not src.is_symlink():
                bind_mount(
                    libc,
                    src,
                    stage / rel,
                    recursive=True,
                    uid=target_uid,
                    gid=target_gid,
                    dst_root=stage,
                    dst_root_fd=stage_fd,
                )

        bind_mount(
            libc,
            base / "config",
            stage / ".claude",
            recursive=False,
            uid=target_uid,
            gid=target_gid,
            dst_root=stage,
            dst_root_fd=stage_fd,
        )
        bind_mount(
            libc,
            base / "gitconfig",
            stage / ".gitconfig",
            recursive=False,
            uid=target_uid,
            gid=target_gid,
            dst_root=stage,
            dst_root_fd=stage_fd,
        )

        acct_slot_parent = stage / ".local/share/workbench/claude-accounts"
        with as_effective_user(target_uid, target_gid):
            ensure_dir_chain(stage, acct_slot_parent, target_uid, target_gid, mode=0o700, root_fd=stage_fd)
        # Non-recursive bind exposes only this account's metadata file slot (e.g. quota.json)
        # while hiding every other registered account directory from the mount namespace.
        bind_mount(
            libc,
            base,
            acct_slot_parent / account_id,
            recursive=False,
            uid=target_uid,
            gid=target_gid,
            dst_root=stage,
            dst_root_fd=stage_fd,
        )

        check_call(libc.mount(os.fsencode(stage), os.fsencode(real_home), None, MS_BIND | MS_REC, None), "overlay-home")
    finally:
        if stage_fd is not None:
            os.close(stage_fd)
        if mounted_stage:
            libc.umount2(os.fsencode(stage), MNT_DETACH)
        try:
            stage.rmdir()
        except OSError:
            pass


def sanitize_iana_timezone(raw: object) -> str:
    """Validate an IANA timezone name strictly against whitelist characters (no path traversal)."""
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
    """Validate a POSIX UTF-8 locale identifier (e.g. en_US.UTF-8, ja_JP.UTF-8)."""
    if not isinstance(raw, str):
        return ""
    loc = raw.strip()
    if not loc or len(loc) > 32:
        return ""
    if loc == "C.UTF-8" or _LOCALE_RE.fullmatch(loc):
        return loc
    return ""


def load_account_netns_entry(
    account_id: str,
    *,
    map_path: Path = ACCOUNT_NETNS_MAP_PATH,
    require_root_owner: bool = True,
) -> dict | None:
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
        if not re.fullmatch(r"192\.168\.105\.(?:1\d\d|2[0-4]\d)", ip):
            return None
        if not re.fullmatch(r"192\.168\.105\.\d{1,3}", gw):
            return None
        tz = sanitize_iana_timezone(entry.get("timezone", ""))
        loc = sanitize_locale(entry.get("locale", ""))
        return {"ip": ip, "gateway": gw, "timezone": tz, "locale": loc}
    except Exception:
        return None


def apply_account_locale_env(env: dict[str, str], entry: dict | None) -> None:
    """Inject per-account TZ, LANG, and LC_ALL into env when configured in account-netns.json."""
    if not isinstance(entry, dict):
        return
    tz = sanitize_iana_timezone(entry.get("timezone", ""))
    if tz:
        env["TZ"] = tz
    loc = sanitize_locale(entry.get("locale", ""))
    if loc:
        env["LANG"] = loc
        env["LC_ALL"] = loc


def mount_timezone_isolation(
    libc,
    timezone: str,
    *,
    zoneinfo_root: Path = DEFAULT_ZONEINFO_ROOT,
    etc_localtime: Path = Path("/etc/localtime"),
    etc_timezone: Path = Path("/etc/timezone"),
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    """Bind-mount per-account /etc/localtime (read-only from zoneinfo) and /etc/timezone
    strictly inside the calling process's private mount namespace.

    Degrades gracefully without raising if timezone is invalid, zoneinfo is absent,
    mount privileges are unavailable, or target files are missing/unsafe. Never modifies
    or unlinks host /etc/localtime or /etc/timezone on disk.
    """
    tz = sanitize_iana_timezone(timezone)
    if not tz or libc is None:
        return False
    try:
        if not zoneinfo_root.is_dir():
            return False
        zoneinfo_root_real = zoneinfo_root.resolve(strict=True)
        zone_file = (zoneinfo_root / tz).resolve(strict=True)
        if not zone_file.is_relative_to(zoneinfo_root_real) or not zone_file.is_file():
            return False
    except OSError:
        return False

    mounted_any = False

    # 1. Read-only bind-mount /usr/share/zoneinfo/<tz> over /etc/localtime ONLY when
    # /etc/localtime is a regular file (never a symlink). Linux mount(2) dereferences
    # target symlinks, so bind-mounting over a symlinked /etc/localtime -> /usr/share/zoneinfo/UTC
    # would overmount /usr/share/zoneinfo/UTC inside this namespace and corrupt explicit
    # TZ=UTC / ZoneInfo("UTC") lookups. When /etc/localtime is a symlink, we still isolate
    # /etc/timezone via read-only bind-mount and inject TZ/LANG/LC_ALL in the environment.
    localtime_ok = False
    try:
        lt_st = etc_localtime.lstat()
        localtime_ok = stat.S_ISREG(lt_st.st_mode)
    except OSError:
        localtime_ok = False

    if localtime_ok:
        try:
            check_call(
                libc.mount(os.fsencode(zone_file), os.fsencode(etc_localtime), None, MS_BIND, None),
                "bind localtime",
            )
            mounted_any = True
            check_call(
                libc.mount(None, os.fsencode(etc_localtime), None, MS_BIND | MS_REMOUNT | MS_RDONLY, None),
                "ro-bind localtime",
            )
        except OSError:
            pass

    # 2. Materialize <tz>\n in a private staging tmpfs and read-only bind-mount over /etc/timezone.
    timezone_target_ok = False
    try:
        timezone_target_ok = etc_timezone.exists() and not etc_timezone.is_symlink() and etc_timezone.is_file()
    except OSError:
        timezone_target_ok = False

    if timezone_target_ok:
        tz_stage: Path | None = None
        mounted_stage = False
        try:
            stage_base = ensure_root_stage_parent(stage_parent)
            tz_stage = Path(tempfile.mkdtemp(prefix=".ws-tz-", dir=str(stage_base)))
            check_call(
                libc.mount(b"tmpfs", os.fsencode(tz_stage), b"tmpfs", 0, b"mode=0755,size=64k"),
                "stage-tz",
            )
            mounted_stage = True
            stage_fd = _open_nofollow_dir(tz_stage)
            try:
                write_owned_atomic_at(stage_fd, "timezone", tz + "\n", 0o644, 0, 0)
            finally:
                os.close(stage_fd)
            tz_src = tz_stage / "timezone"
            check_call(
                libc.mount(os.fsencode(tz_src), os.fsencode(etc_timezone), None, MS_BIND, None),
                "bind timezone",
            )
            mounted_any = True
            check_call(
                libc.mount(None, os.fsencode(etc_timezone), None, MS_BIND | MS_REMOUNT | MS_RDONLY, None),
                "ro-bind timezone",
            )
        except (OSError, RuntimeError):
            pass
        finally:
            if mounted_stage and tz_stage is not None:
                libc.umount2(os.fsencode(tz_stage), MNT_DETACH)
            if tz_stage is not None:
                try:
                    tz_stage.rmdir()
                except OSError:
                    pass

    return mounted_any


def mount_resolv_isolation(
    libc,
    gateway: str = "192.168.105.1",
    *,
    etc_resolv: Path = Path("/etc/resolv.conf"),
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    """Materialize a private resolv.conf pointing at the account gateway (with EDNS0)
    on tmpfs and read-only bind-mount it inside the calling process's private mount
    namespace so processes in an isolated CLONE_NEWNET namespace do not hit the
    unreachable 127.0.0.53 stub on their empty loopback interface.
    """
    if libc is None:
        return False
    gw = str(gateway).strip() if gateway is not None else ""
    if not gw:
        gw = "192.168.105.1"
    if not _IPV4_RE.fullmatch(gw):
        return False

    bind_target: Path | None = None
    try:
        resolved = etc_resolv.resolve(strict=True)
        if not resolved.is_file():
            return False
        bind_target = resolved
    except FileNotFoundError:
        try:
            target_path = etc_resolv.resolve(strict=False) if etc_resolv.is_symlink() else etc_resolv
            if not target_path.is_symlink() and target_path.is_dir():
                return False
            target_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                fd = os.open(
                    os.fsencode(target_path),
                    os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0),
                    0o644,
                )
                os.close(fd)
            except FileExistsError:
                pass
            resolved_target = target_path.resolve(strict=True)
            if not resolved_target.is_file():
                return False
            bind_target = resolved_target
        except OSError:
            return False
    except OSError:
        return False

    resolv_stage: Path | None = None
    mounted_stage = False
    try:
        stage_base = ensure_root_stage_parent(stage_parent)
        resolv_stage = Path(tempfile.mkdtemp(prefix=".ws-dns-", dir=str(stage_base)))
        check_call(
            libc.mount(b"tmpfs", os.fsencode(resolv_stage), b"tmpfs", 0, b"mode=0755,size=64k"),
            "stage-dns",
        )
        mounted_stage = True
        stage_fd = _open_nofollow_dir(resolv_stage)
        try:
            write_owned_atomic_at(
                stage_fd,
                "resolv.conf",
                f"nameserver {gw}\noptions edns0\n",
                0o644,
                0,
                0,
            )
        finally:
            os.close(stage_fd)
        resolv_src = resolv_stage / "resolv.conf"
        check_call(
            libc.mount(os.fsencode(resolv_src), os.fsencode(bind_target), None, MS_BIND, None),
            "bind resolv.conf",
        )
        check_call(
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


def detect_default_uplink_iface() -> str:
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


_ACCOUNT_NETNS_IP_RE = re.compile(r"^192\.168\.105\.(?:1\d\d|2[0-4]\d)$")
_ACCOUNT_NETNS_GW_RE = re.compile(r"^192\.168\.105\.\d{1,3}$")


@contextlib.contextmanager
def _account_netns_lock(stage_parent: Path = DEFAULT_STAGE_PARENT):
    """Serialize account network namespace creation and reconciliation with an exclusive flock."""
    lock_dir = ensure_root_stage_parent(stage_parent)
    lock_path = lock_dir / ".netns.lock"
    refuse_symlink(lock_path)
    lock_file = open(lock_path, "a+b")
    try:
        fd = lock_file.fileno()
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError("unsafe netns lock file")
        if os.geteuid() == 0 and st.st_uid != 0:
            raise PermissionError("unsafe netns lock file ownership")
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        lock_file.close()


def _parse_ipv4_cidrs(ip_addr_output: str) -> list[str]:
    cidrs: list[str] = []
    for line in (ip_addr_output or "").splitlines():
        parts = line.split()
        for idx, tok in enumerate(parts):
            if tok == "inet" and idx + 1 < len(parts):
                cidrs.append(parts[idx + 1])
    return cidrs


def _default_route_matches(route_output: str, gateway: str, dev_name: str) -> bool:
    lines = [line.strip() for line in (route_output or "").splitlines() if line.strip()]
    if len(lines) != 1:
        return False
    parts = lines[0].split()
    if not parts or parts[0] != "default":
        return False
    via_ok = "via" in parts and parts.index("via") + 1 < len(parts) and parts[parts.index("via") + 1] == gateway
    dev_ok = "dev" in parts and parts.index("dev") + 1 < len(parts) and parts[parts.index("dev") + 1] == dev_name
    return via_ok and dev_ok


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


def _reconcile_account_netns(ns_name: str, dev_name: str, ip_addr: str, gateway: str, parent: str) -> None:
    """Idempotently verify and reconcile ipvlan device, IPv4 CIDR, link state, and default route."""
    desired_cidr = f"{ip_addr}/24"
    addr_res = subprocess.run(
        ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "-o", "addr", "show", "dev", dev_name],
        capture_output=True,
        text=True,
        timeout=5,
    )
    if addr_res.returncode != 0:
        # Existing netns is missing its ipvlan link (e.g. broken leftover): clean any stale root link and attach.
        subprocess.run(["/usr/sbin/ip", "link", "del", dev_name], check=False, capture_output=True, timeout=5)
        _create_and_attach_ipvlan(ns_name, dev_name, parent)
        current_cidrs: list[str] = []
    else:
        current_cidrs = _parse_ipv4_cidrs(addr_res.stdout)

    subprocess.run(
        ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", "lo", "up"],
        check=True,
        capture_output=True,
        timeout=5,
    )

    route_needs_update = False
    if current_cidrs != [desired_cidr]:
        if current_cidrs:
            subprocess.run(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "addr", "flush", "dev", dev_name],
                check=True,
                capture_output=True,
                timeout=5,
            )
        subprocess.run(
            ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "addr", "add", desired_cidr, "dev", dev_name],
            check=True,
            capture_output=True,
            timeout=5,
        )
        route_needs_update = True

    subprocess.run(
        ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", dev_name, "up"],
        check=True,
        capture_output=True,
        timeout=5,
    )

    if not route_needs_update:
        route_res = subprocess.run(
            ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "route", "show", "default"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        route_needs_update = route_res.returncode != 0 or not _default_route_matches(route_res.stdout, gateway, dev_name)

    if route_needs_update:
        subprocess.run(
            ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", gateway, "dev", dev_name],
            check=True,
            capture_output=True,
            timeout=5,
        )


def enter_account_netns(
    libc,
    account_id: str,
    entry: dict | None = None,
    *,
    netns_dir: Path = Path("/run/netns"),
    stage_parent: Path = DEFAULT_STAGE_PARENT,
) -> bool:
    """Optionally attach the account process to a dedicated L2 ipvlan network
    namespace so its source IP routes to its dedicated host proxy port.

    Acquires an exclusive advisory lock, creates or idempotently reconciles the
    ipvlan IP/gateway against account-netns.json on every entry, and rolls back
    partially created netns/link state on any setup failure.
    """
    if entry is None:
        entry = load_account_netns_entry(account_id)
    if not entry:
        return False
    ip_addr = str(entry.get("ip", "")).strip()
    gateway = str(entry.get("gateway", "")).strip()
    if not _ACCOUNT_NETNS_IP_RE.fullmatch(ip_addr) or not _ACCOUNT_NETNS_GW_RE.fullmatch(gateway):
        raise ValueError("invalid account netns ip or gateway")

    short = hashlib.sha256(account_id.encode("ascii")).hexdigest()[:10]
    ns_name = f"ws-{short}"
    ns_path = netns_dir / ns_name
    dev_name = f"ipv-{short[:8]}"
    parent = detect_default_uplink_iface()

    with _account_netns_lock(stage_parent=stage_parent):
        if not ns_path.exists():
            created_ns = False
            try:
                subprocess.run(["/usr/sbin/ip", "netns", "add", ns_name], check=True, capture_output=True, timeout=5)
                created_ns = True
                _create_and_attach_ipvlan(ns_name, dev_name, parent)
                subprocess.run(["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", "lo", "up"], check=True, capture_output=True, timeout=5)
                subprocess.run(["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "addr", "add", f"{ip_addr}/24", "dev", dev_name], check=True, capture_output=True, timeout=5)
                subprocess.run(["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "link", "set", dev_name, "up"], check=True, capture_output=True, timeout=5)
                subprocess.run(["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", gateway, "dev", dev_name], check=True, capture_output=True, timeout=5)
            except Exception:
                if created_ns:
                    subprocess.run(["/usr/sbin/ip", "netns", "del", ns_name], check=False, capture_output=True, timeout=5)
                raise
        else:
            _reconcile_account_netns(ns_name, dev_name, ip_addr, gateway, parent)

        ns_fd = os.open(os.fsencode(ns_path), os.O_RDONLY | os.O_CLOEXEC)

    try:
        check_call(libc.setns(ns_fd, CLONE_NEWNET), "setns-net")
    finally:
        os.close(ns_fd)
    return True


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

    # Fail closed if private /tmp isolation cannot be established.
    mount_private_tmp(libc, target_uid, target_gid)

    # Load per-account netns / timezone / locale mapping from root-owned config.
    netns_entry = load_account_netns_entry(account_id)

    # Isolate system /etc/localtime and /etc/timezone inside this private mount namespace.
    if netns_entry and netns_entry.get("timezone"):
        mount_timezone_isolation(libc, netns_entry["timezone"])

    # Enter per-account dedicated network namespace when configured for concurrent multi-exit,
    # and isolate /etc/resolv.conf inside this private mount namespace so DNS queries target
    # the host gateway instead of the root namespace's 127.0.0.53 stub.
    if enter_account_netns(libc, account_id, entry=netns_entry) and netns_entry:
        mount_resolv_isolation(libc, netns_entry.get("gateway", "192.168.105.1"))

    os.initgroups(pw.pw_name, target_gid)
    os.setresgid(target_gid, target_gid, target_gid)
    os.setresuid(target_uid, target_uid, target_uid)

    try:
        os.chdir(orig_cwd)
    except OSError:
        os.chdir(real_home)

    env = sanitize_namespace_env(os.environ, account_id, pw.pw_name, real_home, netns_entry)
    os.execvpe(command[0], command, env)
    return 1


_STRIPPED_NS_ENV_KEYS = frozenset({
    "SUDO_COMMAND",
    "SUDO_USER",
    "SUDO_UID",
    "SUDO_GID",
    "GIT_CONFIG_GLOBAL",
    "SSH_AUTH_SOCK",
    "GPG_AGENT_INFO",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
    "GRPC_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
})


def sanitize_namespace_env(
    raw_env: dict[str, str] | os._Environ[str],
    account_id: str,
    pw_name: str,
    real_home: Path,
    netns_entry: dict | None,
) -> dict[str, str]:
    """Return a clean child environment for an isolated account namespace.

    Strips sudo metadata, host agent sockets (SSH_AUTH_SOCK, GPG_AGENT_INFO),
    and uncontrolled proxy-bypass variables (case-insensitively) so guest
    processes cannot sidestep transparent netns/egress enforcement.
    """
    env = {
        k: v
        for k, v in raw_env.items()
        if k.upper() not in _STRIPPED_NS_ENV_KEYS
    }
    if account_id != "default":
        env.pop("CLAUDE_CONFIG_DIR", None)
    env["HOME"] = str(real_home)
    env["USER"] = pw_name
    env["LOGNAME"] = pw_name
    apply_account_locale_env(env, netns_entry)
    return env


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
