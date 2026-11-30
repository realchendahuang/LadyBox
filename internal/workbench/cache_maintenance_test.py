"""Temporary fixtures only; never inspect the actual user's home or processes."""
import importlib.util
import json
import os
import io
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cache_maintenance", Path(__file__).with_name("cache_maintenance.py"))
care = importlib.util.module_from_spec(spec)
spec.loader.exec_module(care)


class CacheMaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name).resolve()
        self.browser = self.home / "browser/Default"
        self.browser_profiles = self.home / "browser_profiles"
        self.accounts = self.home / "accounts"
        self.roles = set()
        self.service = care.Maintenance(
            self.home,
            "fixture",
            self.browser,
            None,
            self.accounts,
            lambda: self.roles,
            browser_profiles=self.browser_profiles,
        )
        self.protected = [".claude.json", ".claude/.credentials.json", ".claude/settings.json",
                          ".claude/history.jsonl", ".claude/projects/session.jsonl", ".claude/skills/SKILL.md",
                          "browser/Default/Cookies", "browser/Default/Network/Cookies", "browser/Default/Local Storage/db",
                          "project/main.py", "persistent.img"]
        for name in self.protected:
            self.write(self.home / name, "protected:" + name)
        self.write(self.home / ".claude/cache/model-cache", "cache-data")
        self.write(self.browser / "Cache/Cache_Data/data_0", "browser-cache")

    def write(self, path, contents):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)

    def assert_protected(self):
        for name in self.protected:
            self.assertEqual((self.home / name).read_text(), "protected:" + name)

    def selection(self, ids=None):
        inventory = self.service.inspect()
        return {"scope": inventory["scope"], "items": [{"id": row["id"], "fingerprint": row["fingerprint"]}
                for row in inventory["items"] if row["state"] == "ready" and (ids is None or row["id"] in ids)]}

    def test_inventory_writes_nothing_and_does_not_read_protected_contents(self):
        before = sorted(str(p.relative_to(self.home)) for p in self.home.rglob("*"))
        with patch.object(Path, "read_text", side_effect=AssertionError("inventory must not read user file contents")):
            report = self.service.inspect()
        self.assertEqual(before, sorted(str(p.relative_to(self.home)) for p in self.home.rglob("*")))
        self.assertFalse(self.service.recovery.exists())
        self.assertEqual(sum(row["state"] == "ready" for row in report["items"]), 2)
        self.assertFalse(any(row["id"].startswith("desktop-") for row in report["items"]))
        self.assertNotIn("protected:", json.dumps(report))
        self.assert_protected()

    def test_three_layouts_clean_and_restore_preserve_all_user_data(self):
        for system in ("linux", "macos", "windows"):
            with self.subTest(system=system):
                self.service = care.Maintenance(self.home, system, self.browser, None, self.accounts, lambda: self.roles)
                result = self.service.clean(self.selection())
                self.assertEqual(result["status"], "complete")
                self.assertFalse((self.home / ".claude/cache").exists())
                self.assert_protected()
                batches = self.service.inspect()["batches"]
                self.assertEqual(batches[0]["count"], 2)
                self.assertGreater(batches[0]["bytes"], 0)
                restored = self.service.restore(result["batch"])
                self.assertEqual(restored["status"], "complete", restored)
                self.assertEqual((self.home / ".claude/cache/model-cache").read_text(), "cache-data")
                self.assertEqual(self.service.inspect()["batches"], [])
                self.assert_protected()

    def test_debian_multi_profile_browser_scan_purge_and_expiration(self):
        acct = "b" * 24
        self.write(self.browser_profiles / "default/Default/Cache/data_1", "default-profile-cache")
        self.write(self.browser_profiles / acct / "Default/GPUCache/data_2", "acct-profile-cache")
        self.write(self.browser_profiles / "default/Default/Cookies", "keep-cookies")
        svc = care.Maintenance(
            self.home,
            "linux",
            self.browser,
            None,
            self.accounts,
            lambda: set(),
            browser_profiles=self.browser_profiles,
        )
        inv = svc.inspect()
        by_id = {row["id"]: row for row in inv["items"]}
        self.assertEqual(by_id["browser-0"]["state"], "ready")
        self.assertEqual(by_id[f"browser-{acct}-2"]["state"], "ready")
        self.assertEqual(by_id["browser-legacy-0"]["state"], "ready")

        sel = {"scope": inv["scope"], "items": [{"id": "browser-0", "fingerprint": by_id["browser-0"]["fingerprint"]}]}
        cleaned = svc.clean(sel)
        self.assertEqual(cleaned["status"], "complete")
        batch_id = cleaned["batch"]
        self.assertTrue((svc.recovery / batch_id).is_dir())

        purged = svc.purge(batch_id)
        self.assertEqual(purged["status"], "complete")
        self.assertGreater(purged["freed_bytes"], 0)
        self.assertFalse((svc.recovery / batch_id).exists())
        self.assertEqual((self.browser_profiles / "default/Default/Cookies").read_text(), "keep-cookies")

        # Expired batch (>7 days old) is automatically pruned on next clean.
        sel2 = {"scope": inv["scope"], "items": [{"id": f"browser-{acct}-2", "fingerprint": by_id[f"browser-{acct}-2"]["fingerprint"]}]}
        cleaned2 = svc.clean(sel2)
        old_batch = cleaned2["batch"]
        receipt_path = svc.recovery / old_batch / "receipt.json"
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        receipt["created_at"] = 1
        care.write_manifest(receipt_path, receipt)
        inv2 = svc.inspect()
        cli_row = next(r for r in inv2["items"] if r["id"] == "cli-default")
        svc.clean({"scope": inv2["scope"], "items": [{"id": "cli-default", "fingerprint": cli_row["fingerprint"]}]})
        self.assertFalse((svc.recovery / old_batch).exists())

    def test_managed_accounts_do_not_use_default_paths(self):
        account = "a" * 24
        self.write(self.accounts / account / "config/cache/item", "independent-cache")
        self.write(self.accounts / account / "config/.credentials.json", "independent-login")
        self.service = care.Maintenance(self.home, "fixture", self.browser, None, self.accounts, lambda: set())
        result = self.service.clean(self.selection(["cli-" + account]))
        self.assertEqual(result["status"], "complete")
        self.assertEqual((self.accounts / account / "config/.credentials.json").read_text(), "independent-login")
        self.assertTrue((self.home / ".claude/cache/model-cache").exists())

    def test_active_or_uninspectable_processes_prevent_clean(self):
        request = self.selection()
        for roles in ({"cli", "browser", "desktop"}, None):
            self.roles = roles
            self.assertFalse(any(row["state"] == "ready" for row in self.service.inspect()["items"]))
            with self.assertRaises(care.Refused):
                self.service.clean(request)
            self.assertFalse(self.service.recovery.exists())
            self.assert_protected()

    def test_changed_scope_selection_and_cache_are_rejected(self):
        request = self.selection()
        for altered in ({**request, "scope": "wrong"}, {**request, "items": [{"id": "../../project", "fingerprint": "x"}]},
                        {**request, "items": request["items"] * 2}):
            with self.assertRaises(care.Refused):
                self.service.clean(altered)
        self.write(self.home / ".claude/cache/model-cache", "changed-cache")
        with self.assertRaises(care.Refused):
            self.service.clean(request)
        self.assertFalse(self.service.recovery.exists())
        self.assert_protected()

    def test_links_are_preserved_and_never_followed(self):
        path = self.home / ".claude/cache/link"
        try:
            path.symlink_to(self.home / "project", target_is_directory=True)
        except OSError:
            self.skipTest("OS does not permit test symlinks")
        report = self.service.inspect()
        self.assertEqual(next(item for item in report["items"] if item["id"] == "cli-default")["state"], "blocked")
        with self.assertRaises(care.Refused):
            care.snapshot(path / "main.py")
        self.assert_protected()

    def test_new_data_is_never_overwritten_on_restore(self):
        result = self.service.clean(self.selection(["cli-default"]))
        self.write(self.home / ".claude/cache/new", "new-cache")
        restored = self.service.restore(result["batch"])
        self.assertEqual(restored["status"], "partial")
        self.assertEqual((self.home / ".claude/cache/new").read_text(), "new-cache")
        self.assertTrue((self.service.recovery / result["batch"] / "cli-default/model-cache").exists())
        self.assert_protected()

    def test_rename_cannot_replace_a_destination_created_after_check(self):
        source, target = self.home / "source", self.home / "target"
        source.mkdir()
        target.mkdir()
        with self.assertRaises(OSError):
            care.move_cache(source, target)
        self.assertTrue(source.is_dir())
        self.assertTrue(target.is_dir())

    def test_partial_failure_and_interrupted_receipt_remain_recoverable(self):
        move = care.move_cache
        calls = []
        def fail_second(source, target):
            calls.append(source)
            if len(calls) == 2:
                raise OSError("fixture failure")
            move(source, target)
        with patch.object(care, "move_cache", side_effect=fail_second):
            result = self.service.clean(self.selection())
        self.assertEqual(result["status"], "partial")
        directory = self.service.recovery / result["batch"]
        receipt = json.loads((directory / "receipt.json").read_text())
        receipt["items"][0]["state"] = "pending"  # Simulate exit after rename, before receipt update.
        care.write_manifest(directory / "receipt.json", receipt)
        self.assertEqual(self.service.inspect()["batches"][0]["count"], 1)
        self.assertEqual(self.service.restore(result["batch"])["status"], "complete")
        self.assert_protected()

    def test_modified_recovery_and_invalid_batch_are_preserved(self):
        result = self.service.clean(self.selection(["cli-default"]))
        self.write(self.service.recovery / result["batch"] / "cli-default/model-cache", "changed")
        self.assertEqual(self.service.restore(result["batch"])["status"], "partial")
        for batch in ("../project", "x" * 32, None):
            with self.assertRaises(care.Refused):
                self.service.restore(batch)
        self.assert_protected()

    def test_process_classification_catches_native_and_node_cli_without_exposing_args(self):
        if os.name == "nt":
            self.skipTest("POSIX ps fixture")
        args = "101 /bin/node /bin/node /tools/@anthropic-ai/claude-code/cli.js private-token\n102 /app/chrome /app/chrome\n103 /app/claude /app/claude"
        names = "101 /bin/node\n102 /app/chrome\n103 /app/claude"
        with patch.object(care.subprocess, "check_output", side_effect=[args, names]):
            self.assertEqual(care.running_roles(), {"cli", "browser"})

    def test_program_entry_accepts_only_actions_and_writes_only_after_clean(self):
        def invoke(request):
            output = io.StringIO()
            stream = io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()), encoding="utf-8")
            with patch.object(care, "production", return_value=self.service), patch.object(care.sys, "stdin", stream), redirect_stdout(output):
                care.main()
            return json.loads(output.getvalue())
        self.assertEqual(invoke({"action": "inspect"})["version"], 1)
        self.assertFalse(self.service.recovery.exists())
        self.assertIn("error", invoke({"action": "inspect", "path": str(self.home)}))
        result = invoke({"action": "clean", **self.selection(["cli-default"])})
        self.assertEqual(result["status"], "complete", result)
        self.assertEqual(invoke({"action": "restore", "batch": result["batch"]})["status"], "complete")
        self.assert_protected()

    def test_windows_process_failure_is_not_reported_as_idle(self):
        with patch.object(care.subprocess, "check_output", side_effect=OSError("denied")), patch.object(care.subprocess, "run", side_effect=OSError("denied")):
            self.assertIsNone(care.running_roles())

    def test_file_count_limit_leaves_target_untouched(self):
        with patch.object(care, "LIMIT", 1):
            row = next(row for row in self.service.inspect()["items"] if row["id"] == "cli-default")
            self.assertEqual(row["state"], "blocked")
        self.assertTrue((self.home / ".claude/cache/model-cache").exists())
        self.assert_protected()

    def test_protected_material_nested_in_a_cache_prevents_its_move(self):
        for marker in (".git/config", ".credentials.json", "Sessions/current", "personal.vhdx"):
            with self.subTest(marker=marker):
                path = self.home / ".claude/cache" / marker
                self.write(path, "unexpected-user-data")
                row = next(row for row in self.service.inspect()["items"] if row["id"] == "cli-default")
                self.assertEqual(row["state"], "blocked")
                self.assertIn("持久磁盘标记", row["reason"])
                self.assertEqual(path.read_text(), "unexpected-user-data")
                path.unlink()
                if path.parent.name in {".git", "Sessions"}:
                    path.parent.rmdir()
        self.assert_protected()

    def test_production_selects_owned_platform_roots_without_creating_them(self):
        with patch.object(care, "Maintenance", side_effect=lambda *args, **kwargs: (args, kwargs)), patch.object(care.Path, "home", return_value=self.home), patch.dict(care.os.environ, {
            "APPDATA": str(self.home / "AppData/Roaming"), "LOCALAPPDATA": str(self.home / "AppData/Local"),
        }):
            with patch.object(care.sys, "platform", "darwin"):
                mac_args, mac_kw = care.production({})
            with patch.object(care.sys, "platform", "win32"):
                win_args, win_kw = care.production({"profile": "0123456789abcdef"})
                with self.assertRaises(care.Refused):
                    care.production({"profile": "../../other-user"})
            with patch.object(care.sys, "platform", "linux"), patch.object(care.os, "geteuid", return_value=0, create=True):
                linux_args, linux_kw = care.production({})
        self.assertEqual(mac_args[2], self.home / "Library/Application Support/Workbench/Browser/Default")
        self.assertIsNone(mac_args[3])
        self.assertEqual(win_args[2], self.home / "AppData/Local/Workbench/Browser/Profile/Default")
        self.assertIsNone(win_args[3])
        self.assertEqual(win_args[4], self.home / "Workbench/CLI/0123456789abcdef/accounts")
        self.assertEqual(linux_args[0], Path("/home/devuser"))
        self.assertEqual(linux_args[2], Path("/home/webuser/profile/Default"))
        self.assertIsNone(linux_args[3])
        self.assertEqual(linux_kw.get("browser_profiles"), Path("/home/webuser/profiles"))
        self.assertEqual(linux_kw.get("browser_home"), Path("/home/webuser"))
        self.assertIsNone(mac_kw.get("browser_profiles"))
        self.assertIsNone(win_kw.get("browser_profiles"))
        self.assertFalse(self.service.recovery.exists())

    def test_split_browser_home_uses_per_mount_recovery_and_cleans_attachments(self):
        browser_home = Path(tempfile.mkdtemp(dir=self.home.parent)).resolve()
        self.addCleanup(lambda: care.safe_purge_tree if False else __import__("shutil").rmtree(browser_home, ignore_errors=True))
        browser_profiles = browser_home / "profiles"
        browser_legacy = browser_home / "profile/Default"
        self.write(browser_profiles / "default/Default/Cache/data_9", "split-browser-cache")
        self.write(self.home / ".local/share/workbench/attachments/image-1.png", "png-bytes")
        svc = care.Maintenance(
            self.home,
            "linux",
            browser_legacy,
            None,
            self.accounts,
            lambda: set(),
            browser_profiles=browser_profiles,
            browser_home=browser_home,
        )
        inv = svc.inspect()
        by_id = {row["id"]: row for row in inv["items"]}
        self.assertEqual(by_id["browser-0"]["state"], "ready")
        self.assertEqual(by_id["cli-default"]["state"], "ready")
        self.assertEqual(by_id["workbench-attachments"]["state"], "ready")

        sel = {
            "scope": inv["scope"],
            "items": [
                {"id": k, "fingerprint": by_id[k]["fingerprint"]}
                for k in ("cli-default", "browser-0", "workbench-attachments")
            ],
        }
        cleaned = svc.clean(sel)
        self.assertEqual(cleaned["status"], "complete", cleaned)
        batch = cleaned["batch"]
        # Browser cache stays in browser_home recovery; work caches stay in home recovery.
        self.assertTrue((svc.browser_recovery / batch / "browser-0").is_dir())
        self.assertFalse((svc.recovery / batch / "browser-0").exists())
        self.assertTrue((svc.recovery / batch / "cli-default").is_dir())
        self.assertTrue((svc.recovery / batch / "workbench-attachments").is_dir())
        self.assertFalse((svc.browser_recovery / batch / "cli-default").exists())

        batches = svc.inspect()["batches"]
        self.assertEqual(len(batches), 1)
        self.assertEqual(batches[0]["id"], batch)
        self.assertEqual(batches[0]["count"], 3)

        restored = svc.restore(batch)
        self.assertEqual(restored["status"], "complete", restored)
        self.assertEqual((browser_profiles / "default/Default/Cache/data_9").read_text(), "split-browser-cache")
        self.assertEqual((self.home / ".local/share/workbench/attachments/image-1.png").read_text(), "png-bytes")
        self.assertEqual(svc.inspect()["batches"], [])

        # Re-clean and verify purge removes both recovery roots and sums freed bytes.
        inv2 = svc.inspect()
        by_id2 = {row["id"]: row for row in inv2["items"]}
        cleaned2 = svc.clean({
            "scope": inv2["scope"],
            "items": [
                {"id": "cli-default", "fingerprint": by_id2["cli-default"]["fingerprint"]},
                {"id": "browser-0", "fingerprint": by_id2["browser-0"]["fingerprint"]},
            ],
        })
        batch2 = cleaned2["batch"]
        purged = svc.purge(batch2)
        self.assertEqual(purged["status"], "complete")
        self.assertGreater(purged["freed_bytes"], 0)
        self.assertFalse((svc.recovery / batch2).exists())
        self.assertFalse((svc.browser_recovery / batch2).exists())

    def test_safe_purge_tree_scales_across_items_and_preserves_receipt_on_refusal(self):
        # 1. Multi-item batch whose combined entries exceed LIMIT * 2 still purges cleanly.
        batch_ok = "a" * 32
        batch_dir = self.service.recovery / batch_ok
        for item_idx in range(3):
            item_dir = batch_dir / f"browser-{item_idx}"
            for file_idx in range(4):
                self.write(item_dir / f"f-{file_idx}.bin", "payload")
        self.write(batch_dir / "receipt.json", json.dumps({
            "version": 1,
            "scope": self.service.scope,
            "created_at": 1700000000,
            "items": [{"id": f"browser-{i}", "fingerprint": "x", "state": "moved"} for i in range(3)],
        }))
        with patch.object(care, "LIMIT", 4):
            freed = care.safe_purge_tree(batch_dir, self.service.recovery)
        self.assertGreater(freed, 0)
        self.assertFalse(batch_dir.exists())

        # 2. When a single item overflows per-item limit, receipt.json stays intact (batch not orphaned).
        batch_refused = "b" * 32
        refused_dir = self.service.recovery / batch_refused
        big_item = refused_dir / "browser-0"
        for file_idx in range(12):
            self.write(big_item / f"file-{file_idx}.bin", "payload")
        receipt = refused_dir / "receipt.json"
        self.write(receipt, json.dumps({
            "version": 1,
            "scope": self.service.scope,
            "created_at": 1700000000,
            "items": [{"id": "browser-0", "fingerprint": "x", "state": "moved"}],
        }))
        with patch.object(care, "LIMIT", 4):
            with self.assertRaises(care.Refused) as ctx:
                care.safe_purge_tree(refused_dir, self.service.recovery)
        self.assertEqual(str(ctx.exception), "too_large")
        self.assertTrue(receipt.is_file(), "receipt.json must survive a mid-purge refusal")

    def test_mount_id_parsing_detects_separate_linux_bind_mounts(self):
        mountinfo = self.home / "fake-mountinfo"
        mountinfo.write_text(
            "25 1 259:1 / / rw,relatime - ext4 /dev/vda1 rw\n"
            "41 25 259:2 /work /home/devuser rw,relatime - ext4 /dev/vdb rw\n"
            "42 25 259:2 /browser /home/webuser rw,relatime - ext4 /dev/vdb rw\n",
            encoding="utf-8",
        )
        self.assertEqual(care.mount_id_of(Path("/home/devuser/.claude/cache"), str(mountinfo)), 41)
        self.assertEqual(care.mount_id_of(Path("/home/webuser/profiles/default/Default/Cache"), str(mountinfo)), 42)
        self.assertNotEqual(
            care.mount_id_of(Path("/home/devuser/.cache-maintenance-recovery"), str(mountinfo)),
            care.mount_id_of(Path("/home/webuser/profiles/default/Default/Cache"), str(mountinfo)),
        )

        # Stacked mounts on the exact same mount point: later entry shadows earlier one.
        stacked = self.home / "stacked-mountinfo"
        stacked.write_text(
            "25 1 259:1 / / rw,relatime - ext4 /dev/vda1 rw\n"
            "41 25 259:2 /work /home/devuser rw,relatime - ext4 /dev/vdb rw\n"
            "99 41 259:2 /acct /home/devuser rw,relatime - ext4 /dev/vdb rw\n",
            encoding="utf-8",
        )
        self.assertEqual(care.mount_id_of(Path("/home/devuser/.claude/cache"), str(stacked)), 99)

    @unittest.skipUnless(os.name == "nt", "Native Windows junction and ACL check runs in Windows CI")
    def test_windows_junction_and_recovery_acl(self):
        link = self.home / ".claude/cache/junction"
        executable = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        env = {**os.environ, "FIXTURE_LINK": str(link), "FIXTURE_TARGET": str(self.home / "project"),
               "PSModulePath": str(executable.parent / "Modules")}
        care.subprocess.run([str(executable), "-NoProfile", "-NonInteractive", "-Command",
                             "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:FIXTURE_LINK -Target $env:FIXTURE_TARGET | Out-Null"], env=env, check=True, capture_output=True)
        try:
            row = next(row for row in self.service.inspect()["items"] if row["id"] == "cli-default")
            self.assertEqual(row["state"], "blocked")
            self.assert_protected()
        finally:
            link.rmdir()
        care.private_directory(self.service.recovery)
        env["FIXTURE_TARGET"] = str(self.service.recovery)
        script = "$a=Get-Acl -LiteralPath $env:FIXTURE_TARGET; @{protected=$a.AreAccessRulesProtected; sids=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object {$_.IdentityReference.Value}); user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value} | ConvertTo-Json -Compress"
        output = care.subprocess.check_output([str(executable), "-NoProfile", "-NonInteractive", "-Command", script], env=env, text=True)
        acl = json.loads(output)
        self.assertTrue(acl["protected"])
        self.assertEqual(set(acl["sids"]), {acl["user"], "S-1-5-18"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
