#!/usr/bin/python3
"""Send a single JSON-RPC request to the editor bridge over its Unix domain socket."""
import hashlib
import json
import os
import socket
import sys
from pathlib import Path

RUNTIME_DIR = Path(os.environ.get("WS_IDE_RUNTIME_DIR", "/run/workbench-ide"))


def normalize_folder(folder):
    if not folder or not isinstance(folder, str):
        return ""
    norm = os.path.normpath(folder.strip())
    if len(norm) > 1 and norm.endswith("/"):
        norm = norm[:-1]
    return norm


def resolve_socket(folder):
    norm = normalize_folder(folder)
    if norm:
        digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]
        candidate = RUNTIME_DIR / f"folder-{digest}.sock"
        if candidate.exists():
            return candidate, ""
        # Never fall back to latest.sock when a specific folder was requested:
        # doing so would dispatch commands into another open project window.
        return None, "folder_socket_not_ready"
    default_sock = RUNTIME_DIR / "default.sock"
    latest_sock = RUNTIME_DIR / "latest.sock"
    if default_sock.exists():
        return default_sock, ""
    if latest_sock.exists():
        resolved = latest_sock.resolve()
        if resolved.exists():
            return resolved, ""
    return None, "ide_not_connected"


def main():
    raw = sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
    except ValueError:
        print(json.dumps({"ok": False, "error": "invalid_json"}))
        return 0
    if not isinstance(req, dict):
        print(json.dumps({"ok": False, "error": "invalid_request"}))
        return 0

    sock_path, err_code = resolve_socket(req.get("folder", ""))
    if sock_path is None:
        print(json.dumps({"ok": False, "error": err_code or "ide_not_connected"}))
        return 0

    payload = {
        "method": req.get("method", ""),
        "params": req.get("params") or {},
    }
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(5.0)
            conn.connect(str(sock_path))
            conn.sendall((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"))
            buf = bytearray()
            while b"\n" not in buf:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) > 128 * 1024:
                    break
            line = bytes(buf).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            if not line:
                print(json.dumps({"ok": False, "error": "empty_companion_reply"}))
            else:
                print(line)
    except OSError as exc:
        print(json.dumps({"ok": False, "error": f"ide_socket_error: {exc}"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
