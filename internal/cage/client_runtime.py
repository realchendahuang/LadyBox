"""Keep controller state outside the environment passed to external programs."""
import hashlib
import os
from pathlib import Path
import shlex
import stat
import sys
import tempfile

_KEYS = ("CAGE_CLI_STATE_ROOT", "WS_CLI_ACCOUNT_ROOT", "WS_CLI_SHARED_ROOT",
         "CAGE_CLI_ACCOUNT_HELPER", "WS_CLI_BINARY", "WS_CLI_SUBJECT")

PRIVATE_MODE = 0o700


class RuntimePathConflict(ValueError):
    def __init__(self, alias, target):
        super().__init__("Runtime path is already in use")
        self.alias, self.target = alias, target


def root():
    owner = hashlib.sha256(str(Path.home()).encode()).hexdigest()[:16]
    directory = Path(tempfile.gettempdir()) / ("runtime-" + owner)
    directory.mkdir(mode=PRIVATE_MODE, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Private runtime directory unavailable")
    return directory


_BRAND_TAG = bytes.fromhex("6c616479626f78").decode()
_BRAND_ENV_PREFIX = _BRAND_TAG.upper() + "_"
_SENSITIVE_PATH_TAGS = ("cage", _BRAND_TAG, "agent-vm", "lima", "workbench", "claude-accounts", "ws-cli")


def path(value):
    """Alias an existing owned integration path without moving its contents."""
    target = Path(value)
    if not any(tag in str(target).lower() for tag in _SENSITIVE_PATH_TAGS):
        return str(target)
    if not target.exists():
        return str(Path(path(target.parent)) / target.name) if target.parent != target else str(target)
    directory = root() / "paths"
    directory.mkdir(mode=PRIVATE_MODE, exist_ok=True)
    name = hashlib.sha256(str(target.absolute()).encode()).hexdigest()[:32]
    if target.is_file() and target.suffix.lower() in (".json", ".py"):
        name += target.suffix.lower()
    alias = directory / name
    if not alias.exists():
        try:
            alias.symlink_to(target.absolute(), target_is_directory=target.is_dir())
        except FileExistsError:
            pass
    if alias.resolve() != target.resolve():
        raise RuntimePathConflict(alias, target)
    return str(alias)


def python():
    return str(Path(path(Path(sys.executable).parent)) / Path(sys.executable).name)


def launcher(script, *, executable=False, arguments=()):
    context = globals().get("_controller_context", os.environ)
    internal = {key: context[key] for key in _KEYS if key in context}
    target = str(Path(script).absolute())
    body = ("#!" + python() + " -I\nimport os,runpy,sys\n" +
            ("os.execv(" + repr(target) + ", [" + repr(target) + ", *" + repr(list(arguments)) + ", *sys.argv[1:]])\n" if executable else
             "sys.argv[0]=" + repr(target) + "\nrunpy.run_path(" + repr(target) +
             ",run_name='__main__',init_globals={'_controller_context':" + repr(internal) + "})\n"))
    destination = root() / (hashlib.sha256(body.encode()).hexdigest() + ".py")
    if not destination.exists():
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stream:
            stream.write(body.encode())
            temporary = stream.name
        os.chmod(temporary, 0o700)
        os.replace(temporary, destination)
    elif destination.is_symlink() or destination.read_text() != body:
        raise ValueError("Runtime launcher is already in use")
    return str(destination)


def command(script, args=()):
    return [python(), "-I", launcher(script), *args]


def command_text(script, args=()):
    return shlex.join(command(script, args))


_LEAKED_PROXY_MARKERS = ("cage-install:", "192.168.105.1", "10.0.2.2", "192.168.127.1", "192.168.64.1")
_PROXY_ENV_KEYS = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "GRPC_PROXY"}


def _is_leaked_proxy_env(key, value):
    upper = key.upper()
    if upper == "NODE_USE_ENV_PROXY":
        return True
    if upper in _PROXY_ENV_KEYS and any(marker in str(value).lower() for marker in _LEAKED_PROXY_MARKERS):
        return True
    return False


def environment(values):
    clean = {
        key: value for key, value in values.items()
        if not key.upper().startswith(("CAGE_", "WS_", "WORKBENCH_TERMINAL", _BRAND_ENV_PREFIX, "LIMA_", "AGENT_VM_"))
        and key.upper() not in ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "CONTAINER", "CONTAINER_UUID", "TMUX", "TMUX_PANE")
        and not _is_leaked_proxy_env(key, value)
    }
    if "PATH" in clean:
        clean["PATH"] = os.pathsep.join(path(entry) if entry else entry for entry in clean["PATH"].split(os.pathsep))
    for key in ("CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH", "XDG_RUNTIME_DIR", "XAUTHORITY"):
        if clean.get(key):
            clean[key] = path(clean[key])
    browser = clean.get("BROWSER", "")
    if (any(tag in browser.lower() for tag in _SENSITIVE_PATH_TAGS) or Path(browser).name == "ws-open") and Path(browser).is_file():
        clean["BROWSER"] = launcher(browser, executable=True)
    for key, prefix in (("PULSE_SERVER", "unix:"), ("IBUS_ADDRESS", "unix:path=")):
        value = clean.get(key, "")
        if value.startswith(prefix):
            clean[key] = prefix + path(value[len(prefix):])
    return clean


if __name__ == "__main__":
    os.execvpe(sys.argv[1], sys.argv[1:], environment(os.environ))
