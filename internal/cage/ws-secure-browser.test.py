#!/usr/bin/env python3
"""Unit tests for internal/cage/ws-secure-browser.py."""

import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock

_HERE = Path(__file__).resolve().parent
_SCRIPT = _HERE / "ws-secure-browser.py"
_VNC_PASSWD = _HERE / "vnc-passwd.py"

_spec = importlib.util.spec_from_file_location("ws_secure_browser", _SCRIPT)
assert _spec is not None and _spec.loader is not None
sb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sb)


class TestSecureBrowserCommandAndUserJS(unittest.TestCase):
    def test_build_firefox_command_is_clean_zero_cdp(self):
        profile = Path("/home/webuser/secure-profiles/default/firefox")
        cmd = sb.build_firefox_command(
            "/usr/bin/firefox-esr",
            profile,
            "https://claude.ai/oauth/authorize?client_id=123&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback",
        )
        self.assertEqual(cmd[0], "/usr/bin/firefox-esr")
        self.assertIn("--new-instance", cmd)
        self.assertIn("--no-remote", cmd)
        self.assertIn("--profile", cmd)
        self.assertEqual(cmd[cmd.index("--profile") + 1], str(profile))
        joined = " ".join(cmd).lower()
        for forbidden in ("--marionette", "-marionette", "--remote-debugging-port", "--remote-debugging-pipe", "--start-debugger-server"):
            self.assertNotIn(forbidden, joined)

    def test_render_firefox_user_js_anti_leak_and_no_resist_fingerprinting(self):
        js = sb.render_firefox_user_js("ja-JP", "ja-JP,ja")
        self.assertIn('user_pref("network.proxy.type", 0);', js)
        self.assertIn('user_pref("network.trr.mode", 5);', js)
        self.assertIn('user_pref("network.http.http3.enable", false);', js)
        self.assertIn('user_pref("media.peerconnection.ice.default_address_only", true);', js)
        self.assertIn('user_pref("media.peerconnection.ice.no_host", true);', js)
        self.assertIn('user_pref("intl.accept_languages", "ja-JP,ja,en-US,en");', js)
        self.assertIn('user_pref("intl.locale.requested", "ja-JP");', js)
        self.assertIn('user_pref("intl.regional_prefs.use_os_locales", false);', js)
        self.assertIn('user_pref("privacy.resistFingerprinting", false);', js)
        self.assertNotIn('user_pref("privacy.resistFingerprinting", true);', js)
        self.assertIn('user_pref("browser.shell.checkDefaultBrowser", false);', js)
        self.assertIn('user_pref("toolkit.telemetry.enabled", false);', js)

    def test_build_firefox_env_strips_proxy_and_sets_isolation(self):
        acct = "0123456789abcdef01234567"
        env = sb.build_firefox_env(
            webuser_home=Path("/home/webuser"),
            account_id=acct,
            timezone="Asia/Tokyo",
            locale_str="ja_JP.UTF-8",
            primary_lang="ja-JP",
            runtime_dir=Path("/run/ws-secure-browser/runtime"),
            base_env={
                "HTTP_PROXY": "http://127.0.0.1:7890",
                "HTTPS_PROXY": "http://127.0.0.1:7890",
                "all_proxy": "socks5://127.0.0.1:7890",
                "SUDO_USER": "devuser",
            },
        )
        self.assertEqual(env["MOZ_NO_REMOTE"], "1")
        self.assertEqual(env["DISPLAY"], ":77")
        self.assertEqual(env["TZ"], "Asia/Tokyo")
        self.assertEqual(env["LANG"], "ja_JP.UTF-8")
        self.assertEqual(env["LC_ALL"], "ja_JP.UTF-8")
        self.assertEqual(env["LANGUAGE"], "ja-JP")
        self.assertEqual(env["XDG_CONFIG_HOME"], f"/home/webuser/secure-profiles/{acct}/config")
        self.assertEqual(env["XDG_CACHE_HOME"], f"/home/webuser/secure-profiles/{acct}/cache")
        for forbidden in ("HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "SUDO_USER"):
            self.assertNotIn(forbidden, env)

    def test_firefox_log_path_lives_inside_webuser_writable_runtime_dir(self):
        runtime_dir = sb.STATE_DIR / "runtime"
        log_path = sb.firefox_log_path(runtime_dir)
        self.assertEqual(log_path.parent, runtime_dir)
        self.assertNotEqual(log_path.parent, sb.STATE_DIR)
        self.assertEqual(log_path.name, "firefox.log")


class TestSecureBrowserIsolationAndValidation(unittest.TestCase):
    def test_sanitize_url_validation(self):
        self.assertEqual(sb.sanitize_url(""), "")
        self.assertEqual(sb.sanitize_url("about:blank"), "about:blank")
        self.assertEqual(sb.sanitize_url("https://claude.ai/login"), "https://claude.ai/login")
        for bad in (
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://user:pass@claude.ai/",
            "https://claude.ai/a\nb",
            "ftp://example.com/file",
        ):
            with self.assertRaises(ValueError, msg=f"expected rejection for {bad!r}"):
                sb.sanitize_url(bad)

    def test_prepare_and_cleanup_account_profiles(self):
        acct_a = "aaaaaaaaaaaaaaaaaaaaaaaa"
        acct_b = "bbbbbbbbbbbbbbbbbbbbbbbb"
        uid = os.getuid()
        gid = os.getgid()
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            dir_a = sb.prepare_secure_profile(home, acct_a, "en-US", "en-US,en", uid=uid, gid=gid)
            dir_b = sb.prepare_secure_profile(home, acct_b, "ja-JP", "ja-JP,ja", uid=uid, gid=gid)
            self.assertNotEqual(dir_a, dir_b)
            self.assertEqual(stat.S_IMODE(dir_a.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((dir_a / "user.js").stat().st_mode), 0o600)
            self.assertIn("en-US,en", (dir_a / "user.js").read_text(encoding="utf-8"))
            self.assertIn("ja-JP,ja,en-US,en", (dir_b / "user.js").read_text(encoding="utf-8"))

            with self.assertRaises(ValueError):
                sb.cleanup_account_profile(home, "default")
            with self.assertRaises(ValueError):
                sb.cleanup_account_profile(home, "../escape")

            self.assertTrue(sb.cleanup_account_profile(home, acct_a))
            self.assertFalse((home / "secure-profiles" / acct_a).exists())
            self.assertTrue((home / "secure-profiles" / acct_b).exists())
            self.assertFalse(sb.cleanup_account_profile(home, acct_a))

    def test_prepare_profile_refuses_symlink(self):
        acct = "cccccccccccccccccccccccc"
        uid = os.getuid()
        gid = os.getgid()
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            outside = home / "outside"
            outside.mkdir()
            (home / "secure-profiles").symlink_to(outside)
            with self.assertRaises(RuntimeError):
                sb.prepare_secure_profile(home, acct, "en-US", "en-US", uid=uid, gid=gid)

    def test_account_netns_and_locale_resolution(self):
        acct = "11223344556677889900aabb"
        with tempfile.TemporaryDirectory() as td:
            map_path = Path(td) / "account-netns.json"
            map_path.write_text(
                json.dumps(
                    {
                        acct: {
                            "ip": "192.168.105.105",
                            "gateway": "192.168.105.1",
                            "timezone": "Europe/Berlin",
                            "locale": "de_DE.UTF-8",
                        }
                    }
                ),
                encoding="utf-8",
            )
            entry = sb.load_account_netns_entry(acct, map_path=map_path, require_root_owner=False)
            self.assertIsNotNone(entry)
            assert entry is not None
            self.assertEqual(entry["ip"], "192.168.105.105")
            self.assertEqual(entry["timezone"], "Europe/Berlin")
            self.assertEqual(entry["locale"], "de_DE.UTF-8")

            resolved = sb.resolve_effective_locale_settings(
                acct,
                netns_entry=entry,
                requested_timezone="America/Los_Angeles",
                requested_language="en-US",
                workbench_env={"TZ": "UTC", "LANG": "en_US.UTF-8", "WS_LANGUAGE": "en-US"},
            )
            self.assertEqual(resolved["timezone"], "Europe/Berlin")
            self.assertEqual(resolved["locale"], "de_DE.UTF-8")
            self.assertEqual(resolved["language"], "de-DE")
            self.assertEqual(resolved["accept_languages"], "de-DE,de,en-US,en")

            ns_name, dev_name = sb.derive_account_netns_name(acct)
            self.assertTrue(ns_name.startswith("ws-"))
            self.assertEqual(len(ns_name), 13)
            self.assertTrue(dev_name.startswith("ipv-"))

    def test_detect_firefox_binary_priority(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            opt_ff = root / "opt-firefox"
            usr_ff = root / "usr-firefox"
            esr_ff = root / "firefox-esr"
            for p in (usr_ff, esr_ff):
                p.write_text("#!/bin/sh\n", encoding="utf-8")
                p.chmod(0o755)
            cands = ((opt_ff, "firefox"), (usr_ff, "firefox"), (esr_ff, "firefox-esr"))
            self.assertEqual(sb.detect_firefox_binary(cands), (str(usr_ff), "firefox"))
            opt_ff.write_text("#!/bin/sh\n", encoding="utf-8")
            opt_ff.chmod(0o755)
            self.assertEqual(sb.detect_firefox_binary(cands), (str(opt_ff), "firefox"))
            opt_ff.unlink()
            usr_ff.unlink()
            self.assertEqual(sb.detect_firefox_binary(cands), (str(esr_ff), "firefox-esr"))

    def test_ensure_vnc_password_synced_generates_8byte_passwd(self):
        uid = os.getuid()
        gid = os.getgid()
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            dev_home = root / "dev"
            web_home = root / "web"
            dev_home.mkdir()
            web_home.mkdir()
            ok = sb.ensure_vnc_password_synced(
                dev_home=dev_home,
                dev_uid=uid,
                dev_gid=gid,
                web_home=web_home,
                web_uid=uid,
                web_gid=gid,
                vnc_passwd_script=_VNC_PASSWD,
            )
            self.assertTrue(ok)
            plain = (dev_home / ".config/workbench/browser-password").read_text(encoding="utf-8").strip()
            self.assertEqual(len(plain), 8)
            obf = (web_home / ".vnc/passwd").read_bytes()
            self.assertEqual(len(obf), 8)

    def test_find_connected_xrandr_output(self):
        sample = """Screen 0: minimum 32 x 32, current 1440 x 900, maximum 32768 x 32768
VNC-0 connected primary 1440x900+0+0 0mm x 0mm
   1440x900      60.00*+
"""
        self.assertEqual(sb.find_connected_xrandr_output(sample), "VNC-0")

    def test_mount_timezone_isolation_requires_regular_localtime(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            zoneinfo = root / "zoneinfo"
            (zoneinfo / "Asia").mkdir(parents=True)
            (zoneinfo / "Asia/Tokyo").write_bytes(b"TZif2-tokyo")
            etc_lt = root / "localtime"
            etc_lt.write_bytes(b"TZif2-utc")
            etc_tz = root / "timezone"
            etc_tz.write_text("UTC\n", encoding="utf-8")
            stage = root / "stage"

            fake_libc = mock.MagicMock()
            fake_libc.mount.return_value = 0
            fake_libc.umount2.return_value = 0
            ok = sb.mount_timezone_isolation(
                fake_libc,
                "Asia/Tokyo",
                zoneinfo_root=zoneinfo,
                etc_localtime=etc_lt,
                etc_timezone=etc_tz,
                stage_parent=stage,
            )
            self.assertTrue(ok)
            # First bind mount targets /etc/localtime regular file.
            first_call = fake_libc.mount.call_args_list[0].args
            self.assertEqual(first_call[1], os.fsencode(etc_lt))

            # Symlink /etc/localtime must NOT be bind-mounted over.
            etc_lt.unlink()
            etc_lt.symlink_to(zoneinfo / "Asia/Tokyo")
            fake_libc.reset_mock()
            sb.mount_timezone_isolation(
                fake_libc,
                "Asia/Tokyo",
                zoneinfo_root=zoneinfo,
                etc_localtime=etc_lt,
                etc_timezone=etc_tz,
                stage_parent=stage,
            )
            for call in fake_libc.mount.call_args_list:
                self.assertNotEqual(call.args[1], os.fsencode(etc_lt))


if __name__ == "__main__":
    unittest.main()
