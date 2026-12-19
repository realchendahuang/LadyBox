#!/usr/bin/env python3
import contextlib
import errno
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent


def load_ns_module():
    spec = importlib.util.spec_from_file_location("ws_account_ns", HERE / "ws-account-ns.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeLibc:
    def __init__(self, stage_parent: Path):
        self.stage_parent = stage_parent.resolve()
        self.mounts = []
        self.umounts = []

    def mount(self, src, dst, fstype, flags, data):
        self.mounts.append((src, dst, fstype, flags, data))
        return 0

    def umount2(self, target, flags):
        self.umounts.append((target, flags))
        # Simulate detaching the overlaid mount so the underlying staging dir is empty again.
        p = Path(os.fsdecode(target)).resolve()
        if p.parent == self.stage_parent and p.is_dir():
            for child in list(p.iterdir()):
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child)
                else:
                    child.unlink()
        return 0


class AccountNamespaceUnitTests(unittest.TestCase):
    def test_machine_id_and_hostname_are_deterministic_and_distinct_per_account(self):
        ns = load_ns_module()
        acct_a = "a" * 24
        acct_b = "b" * 24
        seed_a = "11223344556677889900aabb"
        seed_b = "ffeeddccbbaa009988776655"

        mid_a1 = ns.derive_account_machine_id(seed_a, acct_a)
        mid_a2 = ns.derive_account_machine_id(seed_a, acct_a)
        mid_b = ns.derive_account_machine_id(seed_b, acct_b)

        self.assertEqual(mid_a1, mid_a2)
        self.assertNotEqual(mid_a1, mid_b)
        self.assertRegex(mid_a1, r"^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$")
        self.assertRegex(mid_b, r"^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$")

        host_a1 = ns.derive_account_hostname(seed_a, acct_a)
        host_a2 = ns.derive_account_hostname(seed_a, acct_a)
        host_b = ns.derive_account_hostname(seed_b, acct_b)

        self.assertEqual(host_a1, host_a2)
        self.assertNotEqual(host_a1, host_b)
        self.assertLessEqual(len(host_a1), 15)
        self.assertLessEqual(len(host_b), 15)
        self.assertRegex(host_a1, r"^[a-z][a-z0-9-]{1,13}[a-z0-9]$")

    def test_ensure_identity_files_migrates_claude_json(self):
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()
        acct = "c" * 24
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "claude-accounts" / acct
            (base / "config").mkdir(parents=True)
            (base / "config/.claude.json").write_text('{"userID":"acct-c-device"}', encoding="utf-8")

            hostname, mid_path, host_path, hosts_path = ns.ensure_account_identity_files(base, acct, uid, gid)
            self.assertTrue(re.fullmatch(r"[a-z][a-z0-9-]{1,13}[a-z0-9]", hostname))
            self.assertEqual(len(mid_path.read_text(encoding="utf-8").strip()), 32)
            self.assertEqual(host_path.read_text(encoding="utf-8").strip(), hostname)
            self.assertIn(hostname, hosts_path.read_text(encoding="utf-8"))
            migrated = base / "home/.claude.json"
            self.assertEqual(migrated.read_text(encoding="utf-8"), '{"userID":"acct-c-device"}')
            # Must be an independent owned copy rather than a fragile hardlink.
            self.assertNotEqual(migrated.stat().st_ino, (base / "config/.claude.json").stat().st_ino)

    def test_claude_account_omits_config_dir_env_when_inside_namespace(self):
        acct = "d" * 24
        with tempfile.TemporaryDirectory() as tmp_home:
            home = Path(tmp_home)
            base = home / ".local/share/workbench/claude-accounts" / acct
            cfg = base / "config"
            cfg.mkdir(parents=True)
            # Simulate bind-mount inside namespace via symlink (samefile == True).
            (home / ".claude").symlink_to(cfg, target_is_directory=True)

            old_home = os.environ.get("HOME")
            os.environ["HOME"] = str(home)
            os.environ["CLAUDE_CONFIG_DIR"] = "/should/be/removed"
            os.environ["GIT_CONFIG_GLOBAL"] = "/should/also/be/removed"
            try:
                helper = runpy.run_path(str(HERE / "claude-account.py"))
                self.assertTrue(helper["in_account_namespace"](base))
                self.assertEqual(helper["config_directory"](base), home / ".claude")
                env = helper["cli_environment"](base)
                self.assertNotIn("CLAUDE_CONFIG_DIR", env)
                self.assertNotIn("GIT_CONFIG_GLOBAL", env)
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home
                os.environ.pop("CLAUDE_CONFIG_DIR", None)
                os.environ.pop("GIT_CONFIG_GLOBAL", None)

    def test_refuses_symlinks_across_base_ancestors_and_children(self):
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()
        acct = "e" * 24

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            outside_dir = root / "outside-dir"
            outside_dir.mkdir()
            outside_file = root / "outside-file"
            outside_file.write_text("untouched", encoding="utf-8")

            # Dangling symlink at base must be refused (exists() is False, is_symlink() is True).
            dangling_home = root / "case-dangling"
            dangling_base = dangling_home / ".local/share/workbench/claude-accounts" / acct
            dangling_base.parent.mkdir(parents=True)
            dangling_base.symlink_to(root / "nonexistent-target")
            with self.assertRaises(RuntimeError):
                ns.ensure_account_identity_files(dangling_base, acct, uid, gid, root=dangling_home)

            # Symlinked ancestor under root must be refused.
            anc_home = root / "case-ancestor"
            anc_home.mkdir()
            (anc_home / ".local").symlink_to(outside_dir)
            anc_base = anc_home / ".local/share/workbench/claude-accounts" / acct
            with self.assertRaises(RuntimeError):
                ns.ensure_account_identity_files(anc_base, acct, uid, gid, root=anc_home)
            self.assertFalse((outside_dir / "share").exists())

            # Symlinked children inside base must all be refused without touching target.
            for child, target in (
                ("config", outside_dir),
                ("home", outside_dir),
                ("persona.json", outside_file),
                ("machine-id", outside_file),
                ("hostname", outside_file),
                ("hosts", outside_file),
                ("gitconfig", outside_file),
            ):
                with self.subTest(child=child):
                    case_home = root / f"case-child-{child}"
                    case_base = case_home / ".local/share/workbench/claude-accounts" / acct
                    case_base.mkdir(parents=True)
                    (case_base / child).symlink_to(target)
                    with self.assertRaises(RuntimeError):
                        ns.ensure_account_identity_files(case_base, acct, uid, gid, root=case_home)
                    self.assertEqual(outside_file.read_text(encoding="utf-8"), "untouched")

    def test_default_account_keeps_real_home_without_claude_json_hardlink(self):
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            real_home = root / "home"
            stage_parent = root / "stage-parent"
            real_home.mkdir()
            stage_parent.mkdir()

            accts_root = real_home / ".local/share/workbench/claude-accounts"
            base = accts_root / "default"
            sibling = accts_root / ("f" * 24)
            sibling.mkdir(parents=True)
            ns.ensure_account_identity_files(base, "default", uid, gid, root=real_home)

            real_claude_json = real_home / ".claude.json"
            real_claude_json.write_text('{"state":"live"}', encoding="utf-8")

            libc = FakeLibc(stage_parent)
            ns.mount_home_isolation(libc, "default", real_home, base, uid, gid, stage_parent=stage_parent)

            # Real home must NOT be overlaid with base/home, and .claude.json must remain unlinked (nlink == 1).
            self.assertEqual(real_claude_json.stat().st_nlink, 1)
            self.assertFalse((base / "home" / ".claude.json").exists())
            mount_dsts = [os.fsdecode(dst) for _, dst, _, _, _ in libc.mounts]
            self.assertNotIn(str(real_home), mount_dsts)
            self.assertIn(str(accts_root), mount_dsts)

            # Only the accounts registry is overlaid with a tmpfs containing exclusively the default slot.
            self.assertEqual(libc.mounts[0][2], b"tmpfs")
            self.assertEqual(os.fsdecode(libc.mounts[1][0]), str(base))
            self.assertTrue(os.fsdecode(libc.mounts[1][1]).endswith("/default"))
            self.assertEqual(os.fsdecode(libc.mounts[2][1]), str(accts_root))
            self.assertEqual(libc.mounts[2][3], ns.MS_BIND | ns.MS_REC)
            self.assertEqual(len(libc.umounts), 1)
            self.assertEqual(list(stage_parent.iterdir()), [])

    def test_non_default_account_skips_symlinked_shared_home_ancestors(self):
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()
        acct = "1" * 24

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            real_home = root / "home"
            stage_parent = root / "stage-parent"
            outside = root / "outside"
            real_home.mkdir()
            stage_parent.mkdir()
            (outside / "bin").mkdir(parents=True)

            base = real_home / ".local/share/workbench/claude-accounts" / acct
            ns.ensure_account_identity_files(base, acct, uid, gid, root=real_home)
            (real_home / "Workspace").mkdir()
            (real_home / ".local/bin").symlink_to(outside / "bin")

            libc = FakeLibc(stage_parent)
            ns.mount_home_isolation(libc, acct, real_home, base, uid, gid, stage_parent=stage_parent)

            bound_srcs = [os.fsdecode(src) for src, _, fstype, _, _ in libc.mounts if src is not None and fstype is None]
            self.assertIn(str(real_home / "Workspace"), bound_srcs)
            self.assertNotIn(str(real_home / ".local/bin"), bound_srcs)
            self.assertEqual(os.fsdecode(libc.mounts[-1][1]), str(real_home))
            self.assertEqual(len(libc.umounts), 1)
            self.assertEqual(list(stage_parent.iterdir()), [])

    def test_mount_private_tmp_preserves_x11_and_user_tmux_only(self):
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_tmp = root / "tmp"
            stage_parent = root / "run"
            fake_tmp.mkdir()
            stage_parent.mkdir()

            x11 = fake_tmp / ".X11-unix"
            tmux_self = fake_tmp / f"tmux-{uid}"
            tmux_other = fake_tmp / f"tmux-{uid + 1}"
            other_acct = fake_tmp / "other-account-dir"
            for d in (x11, tmux_self, tmux_other, other_acct):
                d.mkdir()
            (fake_tmp / "stale.sock").write_text("x", encoding="utf-8")

            libc = FakeLibc(stage_parent)
            ns.mount_private_tmp(libc, uid, gid, tmp_root=fake_tmp, stage_parent=stage_parent)

            self.assertEqual(libc.mounts[0][2], b"tmpfs")
            preserved_srcs = [os.fsdecode(src) for src, _, fstype, flags, _ in libc.mounts[1:-1] if flags == ns.MS_BIND]
            self.assertEqual(preserved_srcs, [str(x11), str(tmux_self)])
            self.assertEqual(os.fsdecode(libc.mounts[-1][1]), str(fake_tmp))
            self.assertEqual(libc.mounts[-1][3], ns.MS_BIND | ns.MS_REC)
            self.assertEqual(len(libc.umounts), 1)
            self.assertEqual(list(stage_parent.iterdir()), [])

            # Symlinked .X11-unix must be ignored instead of bind-mounted.
            x11.rmdir()
            x11.symlink_to(other_acct)
            libc2 = FakeLibc(stage_parent)
            ns.mount_private_tmp(libc2, uid, gid, tmp_root=fake_tmp, stage_parent=stage_parent)
            preserved_srcs2 = [os.fsdecode(src) for src, _, fstype, flags, _ in libc2.mounts[1:-1] if flags == ns.MS_BIND]
            self.assertEqual(preserved_srcs2, [str(tmux_self)])

    def test_main_prints_sanitized_error_to_stderr_on_failure(self):
        ns = load_ns_module()
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc = ns.main(["bad..account", "--", "/bin/true"])
        self.assertEqual(rc, 1)
        out = stderr.getvalue()
        self.assertTrue(out.startswith("ws-account-ns: ValueError:"), out)

        sanitized = ns.format_sanitized_error(RuntimeError("boom at /home/alice/secret\nextra\tline"))
        self.assertNotIn("/home/alice", sanitized)
        self.assertIn("<home>", sanitized)
        self.assertNotIn("\n", sanitized)

    def test_hardened_stage_parent_copy_on_init_dotfiles_and_fail_closed_tmp(self):
        ns = load_ns_module()
        self.assertEqual(ns.DEFAULT_STAGE_PARENT, Path("/run/ws-account-ns"))

        uid = os.getuid()
        gid = os.getgid()
        acct = "2" * 24

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            real_home = root / "home"
            stage_parent = root / "stage-parent"
            real_home.mkdir()
            stage_parent.mkdir()

            base = real_home / ".local/share/workbench/claude-accounts" / acct
            ns.ensure_account_identity_files(base, acct, uid, gid, root=real_home)
            (real_home / ".bashrc").write_text("# bashrc\n", encoding="utf-8")
            (real_home / ".zshrc").write_text("# zshrc\n", encoding="utf-8")
            (real_home / ".profile").write_text("# profile\n", encoding="utf-8")
            outside = root / "outside-vimrc"
            outside.write_text("set number\n", encoding="utf-8")
            (real_home / ".vimrc").symlink_to(outside)

            # Simulate legacy 0-byte placeholder left behind by older RO bind-mount versions.
            (base / "home" / ".bashrc").write_text("", encoding="utf-8")

            libc = FakeLibc(stage_parent)
            ns.mount_home_isolation(libc, acct, real_home, base, uid, gid, stage_parent=stage_parent)

            # Dotfiles must NOT be read-only bind-mounted; they must be writable copy-on-init copies in base/home.
            ro_dsts = [
                os.fsdecode(dst)
                for src, dst, fstype, flags, _ in libc.mounts
                if src is None and fstype is None and (flags & ns.MS_RDONLY) != 0
            ]
            self.assertEqual(ro_dsts, [])
            bound_srcs = [os.fsdecode(src) for src, _, fstype, _, _ in libc.mounts if src is not None and fstype is None]
            self.assertNotIn(str(real_home / ".bashrc"), bound_srcs)
            self.assertNotIn(str(real_home / ".zshrc"), bound_srcs)

            acct_bashrc = base / "home" / ".bashrc"
            acct_zshrc = base / "home" / ".zshrc"
            acct_profile = base / "home" / ".profile"
            self.assertEqual(acct_bashrc.read_text(encoding="utf-8"), "# bashrc\n")
            self.assertEqual(acct_zshrc.read_text(encoding="utf-8"), "# zshrc\n")
            self.assertEqual(acct_profile.read_text(encoding="utf-8"), "# profile\n")
            # Symlinked dotfiles in real_home must be skipped.
            self.assertFalse((base / "home" / ".vimrc").exists())
            # Copies must be independent inodes and owner-writable (supporting nvm/uv/vim edits).
            self.assertNotEqual(acct_bashrc.stat().st_ino, (real_home / ".bashrc").stat().st_ino)
            self.assertTrue(bool(stat.S_IMODE(acct_bashrc.stat().st_mode) & 0o200))

            # Modifying the account copy must not affect real_home and must persist across subsequent mounts.
            acct_bashrc.write_text("# acct custom PATH\n", encoding="utf-8")
            acct_profile.unlink()
            (real_home / ".bashrc").write_text("# changed in real_home\n", encoding="utf-8")
            libc2 = FakeLibc(stage_parent)
            ns.mount_home_isolation(libc2, acct, real_home, base, uid, gid, stage_parent=stage_parent)
            self.assertEqual(acct_bashrc.read_text(encoding="utf-8"), "# acct custom PATH\n")
            self.assertFalse(acct_profile.exists())

            # Default account tmpfs carries uid/gid in mount options (no pre-mount chown).
            default_base = real_home / ".local/share/workbench/claude-accounts/default"
            ns.ensure_account_identity_files(default_base, "default", uid, gid, root=real_home)
            libc_def = FakeLibc(stage_parent)
            ns.mount_home_isolation(libc_def, "default", real_home, default_base, uid, gid, stage_parent=stage_parent)
            self.assertIn(f"uid={uid},gid={gid}".encode("ascii"), libc_def.mounts[0][4])

            # mount_private_tmp must fail closed when stage_parent is a symlink (never fall back to /tmp).
            symlink_stage = root / "bad-stage"
            symlink_stage.symlink_to(stage_parent)
            with self.assertRaises(RuntimeError):
                ns.mount_private_tmp(libc, uid, gid, tmp_root=root / "tmp", stage_parent=symlink_stage)

    def test_as_effective_user_clears_groups_and_rolls_back_on_partial_failure(self):
        ns = load_ns_module()

        # 1. Happy path: setegid -> setgroups([]) -> seteuid -> body -> seteuid(0) -> setgroups(orig) -> setegid(0)
        events: list[tuple] = []
        with (
            mock.patch.object(ns.os, "geteuid", return_value=0),
            mock.patch.object(ns.os, "getegid", return_value=0),
            mock.patch.object(ns.os, "getgroups", return_value=[0, 27, 999]),
            mock.patch.object(ns.os, "setegid", side_effect=lambda g: events.append(("setegid", g))),
            mock.patch.object(ns.os, "setgroups", side_effect=lambda gs: events.append(("setgroups", list(gs)))),
            mock.patch.object(ns.os, "seteuid", side_effect=lambda u: events.append(("seteuid", u))),
        ):
            with ns.as_effective_user(1000, 1000):
                events.append(("body",))
        self.assertEqual(
            events,
            [
                ("setegid", 1000),
                ("setgroups", []),
                ("seteuid", 1000),
                ("body",),
                ("seteuid", 0),
                ("setgroups", [0, 27, 999]),
                ("setegid", 0),
            ],
        )

        # 2. If seteuid fails after setegid + setgroups, both setgroups and setegid must roll back cleanly.
        events.clear()
        def fail_drop_uid(u):
            events.append(("seteuid", u))
            if u == 1000:
                raise PermissionError(errno.EPERM, "seteuid failed")

        with (
            mock.patch.object(ns.os, "geteuid", return_value=0),
            mock.patch.object(ns.os, "getegid", return_value=0),
            mock.patch.object(ns.os, "getgroups", return_value=[0, 42]),
            mock.patch.object(ns.os, "setegid", side_effect=lambda g: events.append(("setegid", g))),
            mock.patch.object(ns.os, "setgroups", side_effect=lambda gs: events.append(("setgroups", list(gs)))),
            mock.patch.object(ns.os, "seteuid", side_effect=fail_drop_uid),
        ):
            with self.assertRaises(PermissionError):
                with ns.as_effective_user(1000, 1000):
                    events.append(("unreachable",))
        self.assertEqual(
            events,
            [
                ("setegid", 1000),
                ("setgroups", []),
                ("seteuid", 1000),
                ("setgroups", [0, 42]),
                ("setegid", 0),
            ],
        )

        # 3. If setgroups fails after setegid, egid must still roll back to 0.
        events.clear()
        with (
            mock.patch.object(ns.os, "geteuid", return_value=0),
            mock.patch.object(ns.os, "getegid", return_value=0),
            mock.patch.object(ns.os, "getgroups", return_value=[0]),
            mock.patch.object(ns.os, "setegid", side_effect=lambda g: events.append(("setegid", g))),
            mock.patch.object(ns.os, "setgroups", side_effect=PermissionError(errno.EPERM, "setgroups failed")),
            mock.patch.object(ns.os, "seteuid", side_effect=lambda u: events.append(("seteuid", u))),
        ):
            with self.assertRaises(PermissionError):
                with ns.as_effective_user(1000, 1000):
                    events.append(("unreachable",))
        self.assertEqual(events, [("setegid", 1000), ("setegid", 0)])

    def test_root_fd_relative_traversal_avoids_traversing_0700_stage_parent(self):
        """Simulate real root execution where /run/ws-account-ns is 0700 root:root and inaccessible after dropping euid."""
        ns = load_ns_module()
        uid = os.getuid()
        gid = os.getgid()
        target_uid = 1000 if uid == 0 else uid
        target_gid = 1000 if gid == 0 else gid

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            real_home = root / "home"
            stage_parent = root / "run-ws-account-ns"
            real_home.mkdir()
            stage_parent.mkdir()

            (real_home / "Workspace").mkdir()
            (real_home / ".bashrc").write_text("export FOO=1\n", encoding="utf-8")

            orig_open = os.open
            orig_lstat = os.lstat
            orig_mkdir = os.mkdir
            orig_fstat = os.fstat
            stage_prefix = str(stage_parent)

            state = {"euid": 0, "egid": 0, "groups": [0]}
            virtual_owners: dict[tuple[int, int], tuple[int, int]] = {}

            def check_no_stage_traversal(path, dir_fd):
                if state["euid"] != 0 and dir_fd is None:
                    p = os.fsdecode(path)
                    if p == stage_prefix or p.startswith(stage_prefix + os.sep):
                        raise PermissionError(errno.EACCES, f"non-root traversal into 0700 stage parent: {p}")

            def guarded_open(path, flags, mode=0o777, *, dir_fd=None):
                check_no_stage_traversal(path, dir_fd)
                return orig_open(path, flags, mode, dir_fd=dir_fd)

            def guarded_lstat(path, *, dir_fd=None):
                check_no_stage_traversal(path, dir_fd)
                return orig_lstat(path, dir_fd=dir_fd)

            def guarded_mkdir(path, mode=0o777, *, dir_fd=None):
                check_no_stage_traversal(path, dir_fd)
                return orig_mkdir(path, mode, dir_fd=dir_fd)

            def fake_fchown(fd, new_uid, new_gid):
                st = orig_fstat(fd)
                virtual_owners[(st.st_dev, st.st_ino)] = (new_uid, new_gid)

            def fake_fstat(fd):
                st = orig_fstat(fd)
                owner = virtual_owners.get((st.st_dev, st.st_ino))
                if owner is None:
                    return st
                vals = list(st)
                vals[4] = owner[0]
                vals[5] = owner[1]
                return os.stat_result(vals)

            def fake_seteuid(u):
                state["euid"] = u

            def fake_setegid(g):
                state["egid"] = g

            def fake_setgroups(gs):
                state["groups"] = list(gs)

            # Use a fake target uid != 0 so as_effective_user actually enters the drop branch.
            sim_uid = target_uid or 1000
            sim_gid = target_gid or 1000

            with (
                mock.patch.object(ns.os, "geteuid", side_effect=lambda: state["euid"]),
                mock.patch.object(ns.os, "getegid", side_effect=lambda: state["egid"]),
                mock.patch.object(ns.os, "getgroups", side_effect=lambda: list(state["groups"])),
                mock.patch.object(ns.os, "seteuid", side_effect=fake_seteuid),
                mock.patch.object(ns.os, "setegid", side_effect=fake_setegid),
                mock.patch.object(ns.os, "setgroups", side_effect=fake_setgroups),
                mock.patch.object(ns.os, "fchown", side_effect=fake_fchown),
                mock.patch.object(ns.os, "fstat", side_effect=fake_fstat),
                mock.patch.object(ns.os, "open", side_effect=guarded_open),
                mock.patch.object(ns.os, "lstat", side_effect=guarded_lstat),
                mock.patch.object(ns.os, "mkdir", side_effect=guarded_mkdir),
            ):
                # Default account path
                default_base = real_home / ".local/share/workbench/claude-accounts/default"
                ns.ensure_account_identity_files(default_base, "default", sim_uid, sim_gid, root=real_home)
                libc_def = FakeLibc(stage_parent)
                ns.mount_home_isolation(libc_def, "default", real_home, default_base, sim_uid, sim_gid, stage_parent=stage_parent)
                self.assertEqual(state["euid"], 0)
                self.assertEqual(state["egid"], 0)

                # Non-default account path
                acct = "3" * 24
                acct_base = real_home / ".local/share/workbench/claude-accounts" / acct
                ns.ensure_account_identity_files(acct_base, acct, sim_uid, sim_gid, root=real_home)
                libc_acct = FakeLibc(stage_parent)
                ns.mount_home_isolation(libc_acct, acct, real_home, acct_base, sim_uid, sim_gid, stage_parent=stage_parent)
                self.assertEqual(state["euid"], 0)
                self.assertEqual(state["egid"], 0)
                self.assertEqual((acct_base / "home" / ".bashrc").read_text(encoding="utf-8"), "export FOO=1\n")

    def test_sanitize_iana_timezone_and_locale_security(self):
        ns = load_ns_module()
        for good_tz in (
            "UTC",
            "Etc/UTC",
            "Etc/GMT+8",
            "Etc/GMT-9",
            "America/Los_Angeles",
            "America/New_York",
            "Asia/Tokyo",
            "Europe/London",
            "America/Argentina/Buenos_Aires",
        ):
            with self.subTest(good_tz=good_tz):
                self.assertEqual(ns.sanitize_iana_timezone(good_tz), good_tz)

        for bad_tz in (
            "",
            None,
            123,
            "Local",
            "../etc/passwd",
            "America/../../etc/passwd",
            "America/Los_Angeles/../../shadow",
            "/America/Los_Angeles",
            "America/Los_Angeles/",
            "America//Los_Angeles",
            "America/./Los_Angeles",
            "posix/Asia/Tokyo",
            "right/Asia/Tokyo",
            "America/Los Angeles",
            "Asia/Tokyo\nEurope/London",
            "Asia/Tokyo\x00",
            "Asia\\Tokyo",
            "-Asia/Tokyo",
            ".hidden/Zone",
            "A" * 65,
            "A/B/C/D",
            "Asia/Tokyo;id",
        ):
            with self.subTest(bad_tz=bad_tz):
                self.assertEqual(ns.sanitize_iana_timezone(bad_tz), "")

        for good_loc in ("en_US.UTF-8", "ja_JP.UTF-8", "de_DE.UTF-8", "fil_PH.UTF-8", "C.UTF-8"):
            with self.subTest(good_loc=good_loc):
                self.assertEqual(ns.sanitize_locale(good_loc), good_loc)

        for bad_loc in ("", None, 42, "en_US", "en_US.UTF-8;id", "../en_US.UTF-8", "EN_us.UTF-8", "en_US.utf8"):
            with self.subTest(bad_loc=bad_loc):
                self.assertEqual(ns.sanitize_locale(bad_loc), "")

    def test_load_account_netns_entry_parses_and_sanitizes_timezone_and_locale(self):
        ns = load_ns_module()
        acct_jp = "a" * 24
        acct_bad = "b" * 24
        acct_legacy = "c" * 24
        acct_unbound = "d" * 24

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            map_path = root / "account-netns.json"
            map_path.write_text(
                '{\n'
                f'  "{acct_jp}": {{"ip": "192.168.105.100", "gateway": "192.168.105.1", "timezone": "Asia/Tokyo", "locale": "ja_JP.UTF-8"}},\n'
                f'  "{acct_bad}": {{"ip": "192.168.105.101", "gateway": "192.168.105.1", "timezone": "../../etc/passwd", "locale": "en_US;rm -rf /"}},\n'
                f'  "{acct_legacy}": {{"ip": "192.168.105.102", "gateway": "192.168.105.1"}}\n'
                '}\n',
                encoding="utf-8",
            )

            entry_jp = ns.load_account_netns_entry(acct_jp, map_path=map_path, require_root_owner=False)
            self.assertEqual(
                entry_jp,
                {"ip": "192.168.105.100", "gateway": "192.168.105.1", "timezone": "Asia/Tokyo", "locale": "ja_JP.UTF-8"},
            )

            # Malicious timezone/locale must be scrubbed to "" without breaking valid netns IP/gateway.
            entry_bad = ns.load_account_netns_entry(acct_bad, map_path=map_path, require_root_owner=False)
            self.assertEqual(
                entry_bad,
                {"ip": "192.168.105.101", "gateway": "192.168.105.1", "timezone": "", "locale": ""},
            )

            # Legacy entries without timezone/locale remain valid with empty strings.
            entry_legacy = ns.load_account_netns_entry(acct_legacy, map_path=map_path, require_root_owner=False)
            self.assertEqual(
                entry_legacy,
                {"ip": "192.168.105.102", "gateway": "192.168.105.1", "timezone": "", "locale": ""},
            )

            # Unbound account returns None.
            self.assertIsNone(ns.load_account_netns_entry(acct_unbound, map_path=map_path, require_root_owner=False))

            # Symlinked map_path must be refused.
            symlink_map = root / "symlink-netns.json"
            symlink_map.symlink_to(map_path)
            self.assertIsNone(ns.load_account_netns_entry(acct_jp, map_path=symlink_map, require_root_owner=False))

            # Non-root map file must be refused when require_root_owner=True (unless running tests as root).
            if os.geteuid() != 0:
                self.assertIsNone(ns.load_account_netns_entry(acct_jp, map_path=map_path, require_root_owner=True))

    def test_apply_account_locale_env_injects_and_preserves_defaults(self):
        ns = load_ns_module()

        # Bound exit with both timezone & locale overrides inherited VM env.
        env = {"TZ": "Etc/UTC", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "PATH": "/usr/bin"}
        ns.apply_account_locale_env(env, {"timezone": "Asia/Tokyo", "locale": "ja_JP.UTF-8"})
        self.assertEqual(env["TZ"], "Asia/Tokyo")
        self.assertEqual(env["LANG"], "ja_JP.UTF-8")
        self.assertEqual(env["LC_ALL"], "ja_JP.UTF-8")
        self.assertEqual(env["PATH"], "/usr/bin")

        # Bound exit with timezone only updates TZ while preserving system default LANG/LC_ALL.
        env_tz_only = {"TZ": "Etc/UTC", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
        ns.apply_account_locale_env(env_tz_only, {"timezone": "America/New_York", "locale": ""})
        self.assertEqual(env_tz_only["TZ"], "America/New_York")
        self.assertEqual(env_tz_only["LANG"], "en_US.UTF-8")
        self.assertEqual(env_tz_only["LC_ALL"], "en_US.UTF-8")

        # Unbound account (entry=None) must NOT override TZ/LANG/LC_ALL.
        env_unbound = {"TZ": "Europe/London", "LANG": "en_GB.UTF-8", "LC_ALL": "en_GB.UTF-8"}
        ns.apply_account_locale_env(env_unbound, None)
        self.assertEqual(env_unbound, {"TZ": "Europe/London", "LANG": "en_GB.UTF-8", "LC_ALL": "en_GB.UTF-8"})

        # Malicious values must be ignored.
        env_bad = {"TZ": "Etc/UTC", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
        ns.apply_account_locale_env(env_bad, {"timezone": "../etc/passwd", "locale": "bad;locale"})
        self.assertEqual(env_bad, {"TZ": "Etc/UTC", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"})

    def test_mount_timezone_isolation_readonly_bind_mounts_and_host_unpolluted(self):
        ns = load_ns_module()

        class RecordingTimezoneLibc(FakeLibc):
            def __init__(self, stage_parent: Path):
                super().__init__(stage_parent)
                self.bound_tz_contents: list[tuple[str, int]] = []

            def mount(self, src, dst, fstype, flags, data):
                if src is not None and dst is not None and fstype is None and (flags & ns.MS_BIND):
                    dst_str = os.fsdecode(dst)
                    src_path = Path(os.fsdecode(src))
                    if dst_str.endswith("/timezone") and src_path.is_file():
                        self.bound_tz_contents.append(
                            (src_path.read_text(encoding="utf-8"), stat.S_IMODE(src_path.stat().st_mode))
                        )
                return super().mount(src, dst, fstype, flags, data)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            zoneinfo = root / "zoneinfo"
            (zoneinfo / "Asia").mkdir(parents=True)
            (zoneinfo / "Etc").mkdir(parents=True)
            tokyo = zoneinfo / "Asia" / "Tokyo"
            utc = zoneinfo / "Etc" / "UTC"
            tokyo.write_bytes(b"TZif2-TOKYO")
            utc.write_bytes(b"TZif2-UTC")

            etc_dir = root / "etc"
            etc_dir.mkdir()
            etc_localtime = etc_dir / "localtime"
            etc_timezone = etc_dir / "timezone"
            etc_localtime.write_bytes(b"TZif2-HOST-ORIGINAL")
            etc_timezone.write_text("Etc/UTC\n", encoding="utf-8")

            stage_parent = root / "stage"
            stage_parent.mkdir()

            # 1. Regular-file /etc/localtime + /etc/timezone both read-only bind-mounted.
            libc = RecordingTimezoneLibc(stage_parent)
            ok = ns.mount_timezone_isolation(
                libc,
                "Asia/Tokyo",
                zoneinfo_root=zoneinfo,
                etc_localtime=etc_localtime,
                etc_timezone=etc_timezone,
                stage_parent=stage_parent,
            )
            self.assertTrue(ok)
            self.assertEqual(
                libc.mounts[0],
                (os.fsencode(tokyo), os.fsencode(etc_localtime), None, ns.MS_BIND, None),
            )
            self.assertEqual(
                libc.mounts[1],
                (None, os.fsencode(etc_localtime), None, ns.MS_BIND | ns.MS_REMOUNT | ns.MS_RDONLY, None),
            )
            # tmpfs stage -> bind timezone -> ro-bind timezone
            self.assertEqual(libc.mounts[2][2], b"tmpfs")
            self.assertEqual(libc.mounts[3][1], os.fsencode(etc_timezone))
            self.assertEqual(libc.mounts[3][3], ns.MS_BIND)
            self.assertEqual(
                libc.mounts[4],
                (None, os.fsencode(etc_timezone), None, ns.MS_BIND | ns.MS_REMOUNT | ns.MS_RDONLY, None),
            )
            self.assertEqual(libc.bound_tz_contents, [("Asia/Tokyo\n", 0o644)])
            self.assertEqual(len(libc.umounts), 1)
            self.assertEqual(list(stage_parent.iterdir()), [])
            # Host/disk files must remain untouched.
            self.assertEqual(etc_localtime.read_bytes(), b"TZif2-HOST-ORIGINAL")
            self.assertEqual(etc_timezone.read_text(encoding="utf-8"), "Etc/UTC\n")

            # 2. Symlinked /etc/localtime -> /usr/share/zoneinfo/Etc/UTC must NOT be bind-mounted
            # (Linux mount(2) dereferences target symlinks and would overmount zoneinfo/Etc/UTC),
            # while /etc/timezone is still read-only bind-mounted cleanly.
            etc_localtime.unlink()
            etc_localtime.symlink_to(utc)
            libc_sym = RecordingTimezoneLibc(stage_parent)
            ok_sym = ns.mount_timezone_isolation(
                libc_sym,
                "Asia/Tokyo",
                zoneinfo_root=zoneinfo,
                etc_localtime=etc_localtime,
                etc_timezone=etc_timezone,
                stage_parent=stage_parent,
            )
            self.assertTrue(ok_sym)
            mounted_dsts = [os.fsdecode(dst) for _, dst, _, _, _ in libc_sym.mounts if dst is not None]
            self.assertNotIn(str(etc_localtime), mounted_dsts)
            self.assertNotIn(str(utc), mounted_dsts)
            self.assertEqual(len(libc_sym.mounts), 3)
            self.assertEqual(libc_sym.mounts[0][2], b"tmpfs")
            self.assertEqual(libc_sym.mounts[1][1], os.fsencode(etc_timezone))
            self.assertEqual(libc_sym.mounts[1][3], ns.MS_BIND)
            self.assertEqual(
                libc_sym.mounts[2],
                (None, os.fsencode(etc_timezone), None, ns.MS_BIND | ns.MS_REMOUNT | ns.MS_RDONLY, None),
            )
            self.assertEqual(libc_sym.bound_tz_contents, [("Asia/Tokyo\n", 0o644)])
            self.assertTrue(etc_localtime.is_symlink())
            self.assertEqual(etc_localtime.resolve(), utc)
            self.assertEqual(utc.read_bytes(), b"TZif2-UTC")
            self.assertEqual(list(stage_parent.iterdir()), [])

    def test_mount_timezone_isolation_graceful_degradation_and_security_blocks(self):
        ns = load_ns_module()

        class FailingLibc(FakeLibc):
            def mount(self, src, dst, fstype, flags, data):
                ns.ctypes.set_errno(errno.EPERM)
                return -1

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            zoneinfo = root / "zoneinfo"
            (zoneinfo / "Asia").mkdir(parents=True)
            tokyo = zoneinfo / "Asia" / "Tokyo"
            tokyo.write_bytes(b"TZif2-TOKYO")

            outside = root / "outside-secret"
            outside.write_text("do-not-touch", encoding="utf-8")
            # Symlink inside zoneinfo escaping outside zoneinfo_root must be rejected.
            (zoneinfo / "Asia" / "Escape").symlink_to(outside)

            etc_dir = root / "etc"
            etc_dir.mkdir()
            etc_localtime = etc_dir / "localtime"
            etc_timezone = etc_dir / "timezone"
            etc_localtime.write_bytes(b"TZif2-HOST")
            etc_timezone.write_text("Etc/UTC\n", encoding="utf-8")
            stage_parent = root / "stage"
            stage_parent.mkdir()

            libc = FakeLibc(stage_parent)

            # Missing zoneinfo file degrades gracefully.
            self.assertFalse(
                ns.mount_timezone_isolation(
                    libc,
                    "America/NoSuchCity",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            # Path traversal rejected before touching filesystem.
            self.assertFalse(
                ns.mount_timezone_isolation(
                    libc,
                    "../outside-secret",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            # Symlink escaping zoneinfo_root rejected.
            self.assertFalse(
                ns.mount_timezone_isolation(
                    libc,
                    "Asia/Escape",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            # None libc degrades gracefully.
            self.assertFalse(
                ns.mount_timezone_isolation(
                    None,
                    "Asia/Tokyo",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            self.assertEqual(libc.mounts, [])

            # Unsafe /etc/localtime symlink pointing outside zoneinfo_root + symlinked /etc/timezone refused.
            etc_localtime.unlink()
            etc_localtime.symlink_to(outside)
            etc_timezone.unlink()
            etc_timezone.symlink_to(outside)
            self.assertFalse(
                ns.mount_timezone_isolation(
                    libc,
                    "Asia/Tokyo",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            self.assertEqual(libc.mounts, [])
            self.assertEqual(outside.read_text(encoding="utf-8"), "do-not-touch")

            # Simulated non-root EPERM from libc.mount degrades gracefully and leaves stage_parent clean.
            etc_localtime.unlink()
            etc_localtime.write_bytes(b"TZif2-HOST")
            etc_timezone.unlink()
            etc_timezone.write_text("Etc/UTC\n", encoding="utf-8")
            fail_libc = FailingLibc(stage_parent)
            self.assertFalse(
                ns.mount_timezone_isolation(
                    fail_libc,
                    "Asia/Tokyo",
                    zoneinfo_root=zoneinfo,
                    etc_localtime=etc_localtime,
                    etc_timezone=etc_timezone,
                    stage_parent=stage_parent,
                )
            )
            self.assertEqual(list(stage_parent.iterdir()), [])
            self.assertEqual(etc_localtime.read_bytes(), b"TZif2-HOST")
            self.assertEqual(etc_timezone.read_text(encoding="utf-8"), "Etc/UTC\n")

    def test_mount_resolv_isolation_binds_resolved_target_and_fallbacks(self):
        ns = load_ns_module()

        class RecordingResolvLibc(FakeLibc):
            def __init__(self, stage_parent: Path):
                super().__init__(stage_parent)
                self.bound_resolv_contents: list[tuple[str, str, int]] = []

            def mount(self, src, dst, fstype, flags, data):
                if dst is not None and fstype is None and (flags & ns.MS_BIND):
                    # Emulate Linux kernel do_mount LOOKUP_FOLLOW: target must resolve to an existing regular file.
                    try:
                        dst_real = Path(os.fsdecode(dst)).resolve(strict=True)
                        if not dst_real.is_file():
                            ns.ctypes.set_errno(errno.ENOENT)
                            return -1
                    except OSError:
                        ns.ctypes.set_errno(errno.ENOENT)
                        return -1
                    if src is not None:
                        src_path = Path(os.fsdecode(src))
                        if src_path.is_file():
                            self.bound_resolv_contents.append(
                                (
                                    os.fsdecode(dst),
                                    src_path.read_text(encoding="utf-8"),
                                    stat.S_IMODE(src_path.stat().st_mode),
                                )
                            )
                return super().mount(src, dst, fstype, flags, data)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            stage_parent = root / "stage"
            stage_parent.mkdir()
            etc_dir = root / "etc"
            etc_dir.mkdir()
            run_resolve = root / "run/systemd/resolve"
            run_resolve.mkdir(parents=True)

            # 1. Debian 13 default: /etc/resolv.conf -> ../run/systemd/resolve/stub-resolv.conf (127.0.0.53).
            stub_resolv = run_resolve / "stub-resolv.conf"
            stub_resolv.write_text("nameserver 127.0.0.53\noptions edns0 trust-ad\n", encoding="utf-8")
            etc_resolv = etc_dir / "resolv.conf"
            etc_resolv.symlink_to("../run/systemd/resolve/stub-resolv.conf")

            libc = RecordingResolvLibc(stage_parent)
            ok = ns.mount_resolv_isolation(
                libc,
                "192.168.105.1",
                etc_resolv=etc_resolv,
                stage_parent=stage_parent,
            )
            self.assertTrue(ok)
            self.assertEqual(len(libc.mounts), 3)
            self.assertEqual(libc.mounts[0][2], b"tmpfs")
            self.assertEqual(libc.mounts[1][1], os.fsencode(stub_resolv.resolve()))
            self.assertEqual(libc.mounts[1][3], ns.MS_BIND)
            self.assertEqual(
                libc.mounts[2],
                (None, os.fsencode(stub_resolv.resolve()), None, ns.MS_BIND | ns.MS_REMOUNT | ns.MS_RDONLY, None),
            )
            self.assertEqual(
                libc.bound_resolv_contents,
                [(str(stub_resolv.resolve()), "nameserver 192.168.105.1\noptions edns0\n", 0o644)],
            )
            self.assertEqual(len(libc.umounts), 1)
            self.assertEqual(list(stage_parent.iterdir()), [])
            # Host stub-resolv.conf must remain completely untouched on disk.
            self.assertEqual(stub_resolv.read_text(encoding="utf-8"), "nameserver 127.0.0.53\noptions edns0 trust-ad\n")

            # 2. Dangling symlink /etc/resolv.conf (missing parent + stub) materializes an empty mountpoint
            # at the resolved target so Linux kernel LOOKUP_FOLLOW MS_BIND succeeds cleanly.
            shutil.rmtree(run_resolve)
            libc_dangling = RecordingResolvLibc(stage_parent)
            ok_dangling = ns.mount_resolv_isolation(
                libc_dangling,
                "",
                etc_resolv=etc_resolv,
                stage_parent=stage_parent,
            )
            self.assertTrue(ok_dangling)
            self.assertTrue(stub_resolv.is_file())
            self.assertEqual(stub_resolv.read_bytes(), b"")
            self.assertEqual(libc_dangling.mounts[1][1], os.fsencode(stub_resolv.resolve()))
            self.assertEqual(
                libc_dangling.mounts[2],
                (None, os.fsencode(stub_resolv.resolve()), None, ns.MS_BIND | ns.MS_REMOUNT | ns.MS_RDONLY, None),
            )
            self.assertEqual(
                libc_dangling.bound_resolv_contents,
                [(str(stub_resolv.resolve()), "nameserver 192.168.105.1\noptions edns0\n", 0o644)],
            )
            self.assertEqual(list(stage_parent.iterdir()), [])

            # 3. Missing non-symlink /etc/resolv.conf materializes 0-byte /etc/resolv.conf mountpoint and binds.
            etc_resolv.unlink()
            libc_missing = RecordingResolvLibc(stage_parent)
            ok_missing = ns.mount_resolv_isolation(
                libc_missing,
                "192.168.105.1",
                etc_resolv=etc_resolv,
                stage_parent=stage_parent,
            )
            self.assertTrue(ok_missing)
            self.assertTrue(etc_resolv.is_file() and not etc_resolv.is_symlink())
            self.assertEqual(etc_resolv.read_bytes(), b"")
            self.assertEqual(libc_missing.mounts[1][1], os.fsencode(etc_resolv.resolve()))
            self.assertEqual(list(stage_parent.iterdir()), [])

            # 3. Invalid gateway or None libc degrades gracefully without touching mounts.
            libc_invalid = RecordingResolvLibc(stage_parent)
            self.assertFalse(
                ns.mount_resolv_isolation(
                    libc_invalid,
                    "192.168.105.1\nnameserver 8.8.8.8",
                    etc_resolv=etc_resolv,
                    stage_parent=stage_parent,
                )
            )
            self.assertFalse(
                ns.mount_resolv_isolation(
                    None,
                    "192.168.105.1",
                    etc_resolv=etc_resolv,
                    stage_parent=stage_parent,
                )
            )
            self.assertEqual(libc_invalid.mounts, [])

    def test_enter_account_netns_uses_neutral_ws_prefix(self):
        ns = load_ns_module()
        src_text = (HERE / "ws-account-ns.py").read_text(encoding="utf-8")
        # Guest anti-fingerprinting: never include forbidden product prefixes.
        for forbidden in ("lady" + "box", "lb" + "-"):
            self.assertNotIn(forbidden, src_text.lower())

        acct = "a" * 24
        entry = {"ip": "192.168.105.100", "gateway": "192.168.105.1", "timezone": "", "locale": ""}
        recorded_cmds: list[list[str]] = []
        opened_paths: list[str] = []
        setns_calls: list[tuple[int, int]] = []

        class NetnsLibc:
            def setns(self, fd, nstype):
                setns_calls.append((fd, nstype))
                return 0

        def fake_run(cmd, **_kwargs):
            recorded_cmds.append(list(cmd))
            res = mock.Mock()
            res.returncode = 0
            res.stdout = "default via 192.168.105.1 dev eth0\n"
            return res

        real_open = os.open
        real_close = os.close

        with tempfile.TemporaryDirectory() as tmp:
            stage_parent = Path(tmp) / "stage"
            netns_dir = Path(tmp) / "netns"
            netns_dir.mkdir()

            def fake_open(path, flags, *args, **kwargs):
                decoded = os.fsdecode(path)
                if decoded.startswith(str(netns_dir)):
                    opened_paths.append(decoded)
                    return 99
                return real_open(path, flags, *args, **kwargs)

            def fake_close(fd):
                if fd == 99:
                    return None
                return real_close(fd)

            with (
                mock.patch.object(ns.subprocess, "run", side_effect=fake_run),
                mock.patch.object(ns.os, "open", side_effect=fake_open),
                mock.patch.object(ns.os, "close", side_effect=fake_close),
            ):
                entered = ns.enter_account_netns(
                    NetnsLibc(),
                    acct,
                    entry=entry,
                    netns_dir=netns_dir,
                    stage_parent=stage_parent,
                )

            self.assertTrue(entered)
            self.assertFalse(ns.enter_account_netns(NetnsLibc(), acct, entry=None))
            add_cmds = [cmd for cmd in recorded_cmds if len(cmd) >= 4 and cmd[1:3] == ["netns", "add"]]
            self.assertEqual(len(add_cmds), 1)
            ns_name = add_cmds[0][3]
            self.assertTrue(ns_name.startswith("ws-"))
            self.assertEqual(opened_paths, [str(netns_dir / ns_name)])
            self.assertEqual(setns_calls, [(99, ns.CLONE_NEWNET)])

    def test_enter_account_netns_reconciles_existing_netns_ip_gateway_and_missing_link(self):
        ns = load_ns_module()
        acct = "b" * 24
        short = hashlib.sha256(acct.encode("ascii")).hexdigest()[:10]
        ns_name = f"ws-{short}"
        dev_name = f"ipv-{short[:8]}"
        real_open = os.open
        real_close = os.close

        class NetnsLibc:
            def __init__(self):
                self.calls = []

            def setns(self, fd, nstype):
                self.calls.append((fd, nstype))
                return 0

        with tempfile.TemporaryDirectory() as tmp:
            stage_parent = Path(tmp) / "stage"
            netns_dir = Path(tmp) / "netns"
            netns_dir.mkdir()
            (netns_dir / ns_name).write_text("", encoding="utf-8")

            def make_open_close(fake_fd: int):
                def _open(path, flags, *args, **kwargs):
                    if os.fsdecode(path).startswith(str(netns_dir)):
                        return fake_fd
                    return real_open(path, flags, *args, **kwargs)

                def _close(fd):
                    if fd == fake_fd:
                        return None
                    return real_close(fd)

                return _open, _close

            # Case 1: Existing netns already matches desired IP and gateway -> idempotent no-op (no flush/add/replace).
            cmds_match: list[list[str]] = []

            def fake_run_match(cmd, **_kwargs):
                cmds_match.append(list(cmd))
                res = mock.Mock(returncode=0, stdout="")
                if cmd[1:4] == ["-4", "route", "show"]:
                    res.stdout = "default via 192.168.105.1 dev eth0\n"
                elif "addr" in cmd and "show" in cmd:
                    res.stdout = f"3: {dev_name}    inet 192.168.105.105/24 scope global {dev_name}\\       valid_lft forever\n"
                elif "route" in cmd and "show" in cmd:
                    res.stdout = f"default via 192.168.105.1 dev {dev_name}\n"
                return res

            libc = NetnsLibc()
            o1, c1 = make_open_close(77)
            with (
                mock.patch.object(ns.subprocess, "run", side_effect=fake_run_match),
                mock.patch.object(ns.os, "open", side_effect=o1),
                mock.patch.object(ns.os, "close", side_effect=c1),
            ):
                ok = ns.enter_account_netns(
                    libc,
                    acct,
                    entry={"ip": "192.168.105.105", "gateway": "192.168.105.1"},
                    netns_dir=netns_dir,
                    stage_parent=stage_parent,
                )
            self.assertTrue(ok)
            self.assertFalse(any("flush" in c for c in cmds_match))
            self.assertFalse(any("addr" in c and "add" in c for c in cmds_match))
            self.assertFalse(any("route" in c and "replace" in c for c in cmds_match))

            # Case 2: Existing netns has STALE IP (.100 instead of .105) -> flushes stale IP, adds .105, replaces default route!
            cmds_stale_ip: list[list[str]] = []

            def fake_run_stale_ip(cmd, **_kwargs):
                cmds_stale_ip.append(list(cmd))
                res = mock.Mock(returncode=0, stdout="")
                if cmd[1:4] == ["-4", "route", "show"]:
                    res.stdout = "default via 192.168.105.1 dev eth0\n"
                elif "addr" in cmd and "show" in cmd:
                    res.stdout = f"3: {dev_name}    inet 192.168.105.100/24 scope global {dev_name}\\       valid_lft forever\n"
                return res

            o2, c2 = make_open_close(78)
            with (
                mock.patch.object(ns.subprocess, "run", side_effect=fake_run_stale_ip),
                mock.patch.object(ns.os, "open", side_effect=o2),
                mock.patch.object(ns.os, "close", side_effect=c2),
            ):
                ns.enter_account_netns(
                    libc,
                    acct,
                    entry={"ip": "192.168.105.105", "gateway": "192.168.105.1"},
                    netns_dir=netns_dir,
                    stage_parent=stage_parent,
                )
            self.assertIn(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "-4", "addr", "flush", "dev", dev_name],
                cmds_stale_ip,
            )
            self.assertIn(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "addr", "add", "192.168.105.105/24", "dev", dev_name],
                cmds_stale_ip,
            )
            self.assertIn(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", "192.168.105.1", "dev", dev_name],
                cmds_stale_ip,
            )

            # Case 3: Existing netns has matching IP but STALE gateway -> replaces default route without flushing IP!
            cmds_stale_gw: list[list[str]] = []

            def fake_run_stale_gw(cmd, **_kwargs):
                cmds_stale_gw.append(list(cmd))
                res = mock.Mock(returncode=0, stdout="")
                if cmd[1:4] == ["-4", "route", "show"]:
                    res.stdout = "default via 192.168.105.1 dev eth0\n"
                elif "addr" in cmd and "show" in cmd:
                    res.stdout = f"3: {dev_name}    inet 192.168.105.105/24 scope global {dev_name}\\       valid_lft forever\n"
                elif "route" in cmd and "show" in cmd:
                    res.stdout = f"default via 192.168.105.9 dev {dev_name}\n"
                return res

            o3, c3 = make_open_close(79)
            with (
                mock.patch.object(ns.subprocess, "run", side_effect=fake_run_stale_gw),
                mock.patch.object(ns.os, "open", side_effect=o3),
                mock.patch.object(ns.os, "close", side_effect=c3),
            ):
                ns.enter_account_netns(
                    libc,
                    acct,
                    entry={"ip": "192.168.105.105", "gateway": "192.168.105.1"},
                    netns_dir=netns_dir,
                    stage_parent=stage_parent,
                )
            self.assertFalse(any("flush" in c for c in cmds_stale_gw))
            self.assertIn(
                ["/usr/sbin/ip", "netns", "exec", ns_name, "/usr/sbin/ip", "route", "replace", "default", "via", "192.168.105.1", "dev", dev_name],
                cmds_stale_gw,
            )

            # Case 4: Existing netns missing ipvlan device -> repairs link + IP + route.
            cmds_missing_dev: list[list[str]] = []

            def fake_run_missing_dev(cmd, **_kwargs):
                cmds_missing_dev.append(list(cmd))
                res = mock.Mock(returncode=0, stdout="")
                if cmd[1:4] == ["-4", "route", "show"]:
                    res.stdout = "default via 192.168.105.1 dev eth0\n"
                elif "addr" in cmd and "show" in cmd:
                    res.returncode = 1
                return res

            o4, c4 = make_open_close(80)
            with (
                mock.patch.object(ns.subprocess, "run", side_effect=fake_run_missing_dev),
                mock.patch.object(ns.os, "open", side_effect=o4),
                mock.patch.object(ns.os, "close", side_effect=c4),
            ):
                ns.enter_account_netns(
                    libc,
                    acct,
                    entry={"ip": "192.168.105.105", "gateway": "192.168.105.1"},
                    netns_dir=netns_dir,
                    stage_parent=stage_parent,
                )
            self.assertIn(
                ["/usr/sbin/ip", "link", "add", dev_name, "link", "eth0", "type", "ipvlan", "mode", "l2"],
                cmds_missing_dev,
            )
            self.assertIn(
                ["/usr/sbin/ip", "link", "set", dev_name, "netns", ns_name],
                cmds_missing_dev,
            )

    def test_enter_account_netns_rolls_back_and_unlocks_on_link_failure(self):
        ns = load_ns_module()
        acct = "c" * 24
        short = hashlib.sha256(acct.encode("ascii")).hexdigest()[:10]
        ns_name = f"ws-{short}"
        dev_name = f"ipv-{short[:8]}"

        for fail_stage, expect_link_del in (("link_add", False), ("link_set_netns", True), ("addr_add", False)):
            with tempfile.TemporaryDirectory() as tmp:
                stage_parent = Path(tmp) / "stage"
                netns_dir = Path(tmp) / "netns"
                netns_dir.mkdir()
                cmds: list[list[str]] = []
                flock_ops: list[int] = []

                def fake_run(cmd, **_kwargs):
                    cmds.append(list(cmd))
                    if cmd[1:4] == ["-4", "route", "show"]:
                        return mock.Mock(returncode=0, stdout="default via 192.168.105.1 dev eth0\n")
                    if fail_stage == "link_add" and cmd[1:3] == ["link", "add"]:
                        raise ns.subprocess.CalledProcessError(2, cmd)
                    if fail_stage == "link_set_netns" and cmd[1:3] == ["link", "set"] and "netns" in cmd:
                        raise ns.subprocess.CalledProcessError(2, cmd)
                    if fail_stage == "addr_add" and "addr" in cmd and "add" in cmd:
                        raise ns.subprocess.CalledProcessError(2, cmd)
                    return mock.Mock(returncode=0, stdout="")

                def fake_flock(_fd, op):
                    flock_ops.append(op)

                with (
                    mock.patch.object(ns.subprocess, "run", side_effect=fake_run),
                    mock.patch.object(ns.fcntl, "flock", side_effect=fake_flock),
                ):
                    with self.assertRaises(ns.subprocess.CalledProcessError):
                        ns.enter_account_netns(
                            mock.Mock(),
                            acct,
                            entry={"ip": "192.168.105.106", "gateway": "192.168.105.1"},
                            netns_dir=netns_dir,
                            stage_parent=stage_parent,
                        )

                self.assertIn(["/usr/sbin/ip", "netns", "del", ns_name], cmds, msg=f"fail_stage={fail_stage}")
                if expect_link_del:
                    self.assertIn(["/usr/sbin/ip", "link", "del", dev_name], cmds, msg=f"fail_stage={fail_stage}")
                self.assertEqual(flock_ops, [ns.fcntl.LOCK_EX, ns.fcntl.LOCK_UN], msg=f"fail_stage={fail_stage}")

    def test_sanitize_namespace_env_strips_agent_sockets_and_proxy_bypass_vars(self):
        ns = load_ns_module()
        raw_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "TERM": "xterm-256color",
            "LANG": "en_US.UTF-8",
            "SUDO_USER": "dev",
            "SUDO_UID": "1000",
            "SUDO_GID": "1000",
            "SUDO_COMMAND": "/usr/local/libexec/ws-account-ns",
            "GIT_CONFIG_GLOBAL": "/tmp/host-gitconfig",
            "CLAUDE_CONFIG_DIR": "/tmp/custom-claude",
            "SSH_AUTH_SOCK": "/run/user/1000/ssh-agent.sock",
            "GPG_AGENT_INFO": "/run/user/1000/gpg-agent:0:1",
            "HTTP_PROXY": "http://127.0.0.1:7890",
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "ALL_PROXY": "socks5://127.0.0.1:7891",
            "FTP_PROXY": "http://127.0.0.1:7890",
            "GRPC_PROXY": "http://127.0.0.1:7890",
            "NO_PROXY": "*",
            "NODE_USE_ENV_PROXY": "1",
            "http_proxy": "http://127.0.0.1:7890",
            "https_proxy": "http://127.0.0.1:7890",
            "no_proxy": "anthropic.com",
        }
        entry = {"ip": "192.168.105.101", "gateway": "192.168.105.1", "timezone": "Asia/Tokyo", "locale": "ja_JP.UTF-8"}

        clean_acct = ns.sanitize_namespace_env(raw_env, "a" * 24, "dev", Path("/home/dev"), entry)
        for forbidden in (
            "SUDO_USER",
            "SUDO_UID",
            "SUDO_GID",
            "SUDO_COMMAND",
            "GIT_CONFIG_GLOBAL",
            "CLAUDE_CONFIG_DIR",
            "SSH_AUTH_SOCK",
            "GPG_AGENT_INFO",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "FTP_PROXY",
            "GRPC_PROXY",
            "NO_PROXY",
            "NODE_USE_ENV_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
        ):
            self.assertNotIn(forbidden, clean_acct, msg=f"{forbidden} leaked into namespace env")
        self.assertEqual(clean_acct["HOME"], "/home/dev")
        self.assertEqual(clean_acct["USER"], "dev")
        self.assertEqual(clean_acct["TZ"], "Asia/Tokyo")
        self.assertEqual(clean_acct["LANG"], "ja_JP.UTF-8")
        self.assertEqual(clean_acct["LC_ALL"], "ja_JP.UTF-8")

        clean_default = ns.sanitize_namespace_env(raw_env, "default", "dev", Path("/home/dev"), entry)
        self.assertEqual(clean_default["CLAUDE_CONFIG_DIR"], "/tmp/custom-claude")
        for forbidden in ("SSH_AUTH_SOCK", "GPG_AGENT_INFO", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"):
            self.assertNotIn(forbidden, clean_default)


if __name__ == "__main__":
    unittest.main()
