#!/usr/bin/python3
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("ide-sessions.py")
SPEC = importlib.util.spec_from_file_location("ide_sessions", MODULE_PATH)
IDE_SESSIONS = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(IDE_SESSIONS)


class IdeSessionsTest(unittest.TestCase):
    def test_scan_reads_custom_titles_and_prompts_without_modifying_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "claude-config"
            proj_a = cfg / "projects" / "-home-devuser-Projects-alpha"
            proj_b = cfg / "projects" / "-home-devuser-Projects-beta"
            proj_other = cfg / "projects" / "-home-devuser-Other"
            proj_a.mkdir(parents=True)
            proj_b.mkdir(parents=True)
            proj_other.mkdir(parents=True)

            session1 = proj_a / "550e8400-e29b-41d4-a716-446655440001.jsonl"
            session1.write_text(
                "\n".join([
                    json.dumps({"type": "user", "cwd": "/home/devuser/Projects/alpha/sub", "message": {"role": "user", "content": "<system-reminder>ignore</system-reminder>Fix login flow"}}),
                    "corrupt-json-line",
                    json.dumps({"type": "custom-title", "customTitle": "Auth Fix Refactor"}),
                ]) + "\n",
                encoding="utf-8",
            )
            os.utime(session1, (1000, 1000))

            session2 = proj_b / "550e8400-e29b-41d4-a716-446655440002.jsonl"
            session2.write_text(
                json.dumps({
                    "type": "user",
                    "cwd": "/home/devuser/Projects/beta",
                    "message": {"role": "user", "content": [{"type": "text", "text": "Build dashboard\n\twith sidebar"}]},
                }) + "\n",
                encoding="utf-8",
            )
            os.utime(session2, (2000, 2000))

            unauthorized = proj_other / "550e8400-e29b-41d4-a716-446655440003.jsonl"
            unauthorized.write_text(
                json.dumps({"type": "user", "cwd": "/home/devuser/Other", "message": {"content": "Secret prompt"}}) + "\n",
                encoding="utf-8",
            )

            symlink_target = proj_a / "real.txt"
            symlink_target.write_text('{"type":"user"}\n', encoding="utf-8")
            symlink_session = proj_a / "550e8400-e29b-41d4-a716-446655440004.jsonl"
            symlink_session.symlink_to(symlink_target)

            mtime1_before = session1.stat().st_mtime_ns
            content1_before = session1.read_text(encoding="utf-8")

            result = IDE_SESSIONS.scan({
                "workspaces": [
                    "/home/devuser/Projects/alpha",
                    "/home/devuser/Projects/beta",
                ],
                "config_dir": str(cfg),
            })

            self.assertEqual(result["config_dir"], str(cfg))
            self.assertEqual(len(result["sessions"]), 2)
            # Sorted newest first (session2 mtime=2000 > session1 mtime=1000)
            self.assertEqual(result["sessions"][0]["id"], "550e8400-e29b-41d4-a716-446655440002")
            self.assertEqual(result["sessions"][0]["title"], "Build dashboard with sidebar")
            self.assertEqual(result["sessions"][0]["workspace"], "/home/devuser/Projects/beta")

            self.assertEqual(result["sessions"][1]["id"], "550e8400-e29b-41d4-a716-446655440001")
            self.assertEqual(result["sessions"][1]["title"], "Auth Fix Refactor")
            self.assertEqual(result["sessions"][1]["custom_title"], "Auth Fix Refactor")
            self.assertEqual(result["sessions"][1]["workspace"], "/home/devuser/Projects/alpha")
            self.assertEqual(result["sessions"][1]["guest_workspace"], "/home/devuser/Projects/alpha/sub")

            self.assertEqual(session1.stat().st_mtime_ns, mtime1_before)
            self.assertEqual(session1.read_text(encoding="utf-8"), content1_before)


if __name__ == "__main__":
    unittest.main()
