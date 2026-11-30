#!/usr/bin/env python3
import contextlib
import errno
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


if __name__ == "__main__":
    unittest.main()
