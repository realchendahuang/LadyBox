"""Run the common Claude session protocol in the ordinary macOS guest account."""
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile


source = Path(__file__).resolve().with_name("cli_channel.py")
spec = importlib.util.spec_from_file_location("cli_channel", source)
cli_channel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli_channel)
os.environ["PATH"] = "/usr/local/libexec/ws-cli/bin:/usr/local/bin:" + os.environ.get("PATH", os.defpath)


def macos_launch(request):
    prefix = request["prefix"]
    managed = (len(prefix) == 5 and prefix[0] == "env" and re.fullmatch(r"WS_CLI_SUBJECT=[a-f0-9]{64}", prefix[1])
               and prefix[2:4] == ["/usr/local/bin/ws-cli-account", "run"]
               and (prefix[4] == "default" or re.fullmatch("[a-f0-9]{24}", prefix[4])))
    ccs = len(prefix) == 2 and prefix[0] == "ccs" and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", prefix[1])
    if prefix != ["claude"] and not managed and not ccs:
        raise ValueError("不支持的客机 Claude 启动命令")
    # Adopt a nested transcript only inside the same approved mount, without
    # traversing symbolic links or interpreting a saved path in a shell.
    subdir = request.get("project_subdir")
    if subdir:
        directory = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
        try:
            device = os.fstat(directory).st_dev
            for part in subdir.split("/"):
                if part in ("", ".", ".."):
                    raise ValueError("会话目录无效")
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                os.close(directory)
                directory = child
                if os.fstat(directory).st_dev != device:
                    raise ValueError("会话目录不属于当前挂载")
            os.fchdir(directory)
        finally:
            os.close(directory)
    return cli_channel.launch(request)


if __name__ == "__main__":
    if sys.argv[1] == "macos-launch":
        # An ordinary CLI exit leaves an interactive guest shell in this
        # project. Pass the launch JSON through an unlinked private file rather
        # than argv so ps output never exposes launch payloads or "cage-claude",
        # and keep managed CLAUDE_CONFIG_DIR in the post-exit interactive shell.
        os.umask(0o077)
        raw_payload = sys.argv[2]
        parsed = json.loads(raw_payload)
        prefix = parsed.get("prefix") or []
        child_env = os.environ.copy()
        if (len(prefix) == 5 and prefix[0] == "env" and re.fullmatch(r"WS_CLI_SUBJECT=[a-f0-9]{64}", prefix[1])
                and prefix[2:4] == ["/usr/local/bin/ws-cli-account", "run"]
                and re.fullmatch("[a-f0-9]{24}", prefix[4])):
            account_id = prefix[4]
            child_env["WS_CLI_ACCOUNT_ID"] = account_id
            child_env["WS_CLI_SUBJECT"] = prefix[1].split("=", 1)[1]
            child_env["CLAUDE_CONFIG_DIR"] = str(Path.home() / ".local/share/workbench/claude-accounts" / account_id / "config")
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".cli-launch-", delete=False) as stream:
            stream.write(raw_payload)
            payload_file = stream.name
        os.chmod(payload_file, 0o600)
        script = '"$1" -I "$2" macos-exec-file "$3"; rm -f -- "$3"; exec /bin/zsh -i'
        os.execve("/bin/zsh", ["zsh", "-c", script, "zsh", sys.executable, str(Path(__file__).resolve()), payload_file], child_env)
    if sys.argv[1] == "macos-exec-file":
        os.umask(0o077)
        payload_path = Path(sys.argv[2])
        try:
            body = payload_path.read_text(encoding="utf-8")
        finally:
            payload_path.unlink(missing_ok=True)
        sys.exit(macos_launch(json.loads(body)) or 0)
    if sys.argv[1] == "macos-exec":
        os.umask(0o077)
        sys.exit(macos_launch(json.loads(sys.argv[2])) or 0)
    sys.exit(cli_channel.main() or 0)
