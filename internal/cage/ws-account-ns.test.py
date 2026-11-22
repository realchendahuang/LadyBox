#!/usr/bin/env python3
import importlib.util
import os
from pathlib import Path
import re
import runpy
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


def load_ns_module():
    spec = importlib.util.spec_from_file_location("ws_account_ns", HERE / "ws-account-ns.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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
            self.assertEqual((base / "home/.claude.json").read_text(encoding="utf-8"), '{"userID":"acct-c-device"}')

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


if __name__ == "__main__":
    unittest.main()
