#!/usr/bin/python3
"""Read-only scanner for Claude Code project sessions under CLAUDE_CONFIG_DIR."""
import json
import os
import re
import sys
import time
from pathlib import Path

HEAD_LIMIT = 64 * 1024
MIDDLE_SCAN_LIMIT = 2 * 1024 * 1024
TAIL_LIMIT = 64 * 1024
MAX_LINE_BYTES = 256 * 1024
CHUNK_SIZE = 64 * 1024
SESSION_ID_RE = re.compile(r"^[a-zA-Z0-9._:-]{1,128}$")
TAG_RE = re.compile(r"<(?:system-reminder|ide_[^>\s]+|command-[^>\s]+|local-command-[^>\s]+)[^>]*>.*?</[^>]+>|<[^>]+>", re.S)


def norm_path(value):
    if not value:
        return ""
    try:
        return os.path.normpath(str(value).strip())
    except OSError:
        return str(value).strip()


def clean_title(text):
    if not isinstance(text, str):
        return ""
    compact = " ".join(text.split())
    if len(compact) > 120:
        return compact[:117] + "..."
    return compact


def clean_preview(text):
    if not isinstance(text, str):
        return ""
    stripped = TAG_RE.sub(" ", text)
    compact = " ".join(stripped.split())
    if len(compact) > 120:
        return compact[:117] + "..."
    return compact


def extract_user_text(row):
    if row.get("isMeta"):
        return ""
    msg = row.get("message")
    if isinstance(msg, dict):
        content = msg.get("content")
    else:
        content = row.get("content")
    if isinstance(content, str):
        return clean_preview(content)
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                t = clean_preview(item.get("text", ""))
                if t:
                    parts.append(t)
        return clean_preview(" ".join(parts))
    return ""


def _iter_bounded_range(f, max_bytes, skip_first_partial=False):
    remaining = max_bytes
    buf = bytearray()
    dropping = False
    first_line = skip_first_partial
    while remaining > 0:
        chunk = f.read(min(CHUNK_SIZE, remaining))
        if not chunk:
            break
        remaining -= len(chunk)
        start = 0
        while True:
            nl = chunk.find(b"\n", start)
            if nl == -1:
                piece = chunk[start:]
                if not dropping:
                    if len(buf) + len(piece) <= MAX_LINE_BYTES:
                        buf.extend(piece)
                    else:
                        buf.clear()
                        dropping = True
                break
            piece = chunk[start:nl]
            start = nl + 1
            if dropping:
                dropping = False
                first_line = False
                continue
            if first_line:
                buf.clear()
                first_line = False
                continue
            if len(buf) + len(piece) <= MAX_LINE_BYTES:
                if buf:
                    buf.extend(piece)
                    raw = bytes(buf)
                    buf.clear()
                else:
                    raw = piece
                stripped = raw.strip()
                if stripped:
                    yield stripped
            else:
                buf.clear()
    if buf and not dropping and not first_line:
        stripped = bytes(buf).strip()
        if stripped:
            yield stripped


def _line_might_be_relevant(raw, need_cwd, need_prompt):
    if b"custom-title" in raw or b"ai-title" in raw:
        return True
    if b"stop_reason" in raw or b"turn_duration" in raw or b"stop_hook_summary" in raw:
        return True
    if b'"assistant"' in raw or b'"user"' in raw or b'"progress"' in raw or b'"result"' in raw:
        return True
    if need_cwd and b'"cwd"' in raw:
        return True
    if need_prompt and b'"message"' in raw:
        return True
    return False


def _update_turn_ended(row, row_type, current_ended):
    if row_type == "user":
        if not row.get("isMeta"):
            return False
        return current_ended
    if row_type == "progress":
        return False
    if row_type == "assistant":
        msg = row.get("message")
        stop_reason = msg.get("stop_reason") if isinstance(msg, dict) else row.get("stop_reason")
        if stop_reason in ("end_turn", "stop_sequence", "max_tokens"):
            return True
        return False
    if row_type == "system":
        if row.get("subtype") in ("turn_duration", "stop_hook_summary"):
            return True
        return current_ended
    if row_type == "result":
        return True
    return current_ended


def summarize_jsonl(path):
    cwd = ""
    custom_title = ""
    ai_title = ""
    first_prompt = ""
    turn_ended = False
    with path.open("rb") as f:
        size = os.fstat(f.fileno()).st_size
        head_budget = min(size, MIDDLE_SCAN_LIMIT)
        seen_bytes = 0

        def process_raw(raw, force_parse):
            nonlocal cwd, custom_title, ai_title, first_prompt, turn_ended
            if not force_parse and not _line_might_be_relevant(raw, not cwd, not first_prompt):
                return
            try:
                row = json.loads(raw.decode("utf-8", errors="ignore"))
            except (ValueError, UnicodeDecodeError):
                return
            if not isinstance(row, dict):
                return
            if not cwd and isinstance(row.get("cwd"), str):
                cwd = row["cwd"]
            row_type = row.get("type")
            if row_type == "custom-title" and isinstance(row.get("customTitle"), str):
                val = clean_title(row["customTitle"])
                if val:
                    custom_title = val
            elif row_type == "ai-title" and isinstance(row.get("aiTitle"), str):
                val = clean_title(row["aiTitle"])
                if val:
                    ai_title = val
            elif row_type == "user" and not first_prompt:
                preview = extract_user_text(row)
                if preview:
                    first_prompt = preview
            turn_ended = _update_turn_ended(row, row_type, turn_ended)

        for raw in _iter_bounded_range(f, head_budget, skip_first_partial=False):
            seen_bytes += len(raw) + 1
            process_raw(raw, force_parse=(seen_bytes <= HEAD_LIMIT))

        if size > MIDDLE_SCAN_LIMIT:
            tail_offset = max(MIDDLE_SCAN_LIMIT, size - TAIL_LIMIT)
            f.seek(tail_offset)
            for raw in _iter_bounded_range(f, size - tail_offset, skip_first_partial=True):
                process_raw(raw, force_parse=False)

    return cwd, custom_title, ai_title, first_prompt, turn_ended, size


def configured_dir_from_env_file():
    env_file = Path("/etc/workbench/ide-account.env")
    if not env_file.is_file() or env_file.is_symlink():
        return None
    try:
        for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == "CLAUDE_CONFIG_DIR":
                cleaned = v.strip().strip('"').strip("'")
                if cleaned:
                    return Path(os.path.expanduser(cleaned))
    except OSError:
        return None
    return None


def resolve_config_dir(requested):
    if requested:
        return Path(os.path.expanduser(requested))
    env_dir = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(os.path.expanduser(env_dir))
    file_dir = configured_dir_from_env_file()
    if file_dir is not None:
        return file_dir
    return Path.home() / ".claude"


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 1:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def load_cli_channel_states(config_dir):
    root = Path.home() / ".local/share/workbench/cli-channels"
    out = {}
    if not root.is_dir():
        return out
    resolved_cfg = norm_path(config_dir)
    for state_file in root.glob("*/state.json"):
        if state_file.is_symlink():
            continue
        try:
            data = json.loads(state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        cli_id = data.get("cli_id")
        if not isinstance(cli_id, str) or not cli_id:
            continue
        cfg = norm_path(data.get("config", ""))
        if cfg and cfg != resolved_cfg:
            continue
        alive = pid_alive(data.get("pid")) and not data.get("closed")
        out[cli_id] = {
            "running": alive,
            "active": alive and bool(data.get("busy") or data.get("approvals")),
        }
    return out


PROJECT_KEY_NON_ALNUM_RE = re.compile(r"[^a-zA-Z0-9]")


def encode_project_key(path_str):
    return PROJECT_KEY_NON_ALNUM_RE.sub("-", norm_path(path_str))


def match_workspace(cwd, folder_name, allowed_roots):
    normalized_roots = [(r, norm_path(r)) for r in allowed_roots if r]
    if cwd:
        clean_cwd = norm_path(cwd)
        best = ""
        best_len = -1
        for orig, clean_root in normalized_roots:
            if clean_cwd == clean_root or clean_cwd.startswith(clean_root + "/"):
                if len(clean_root) > best_len:
                    best = orig
                    best_len = len(clean_root)
        if best:
            return best
    if not cwd and folder_name:
        for orig, _ in normalized_roots:
            if encode_project_key(orig) == folder_name:
                return orig
    return ""


def scan(request):
    allowed = request.get("workspaces") or []
    max_per_project = int(request.get("max_per_project") or 50)
    if max_per_project <= 0:
        max_per_project = 50
    config_dir = resolve_config_dir(request.get("config_dir", ""))
    projects_dir = config_dir / "projects"
    if not projects_dir.is_dir() or projects_dir.is_symlink():
        return {"config_dir": str(config_dir), "sessions": []}

    states = load_cli_channel_states(config_dir)
    now = time.time()
    candidates = []
    for project_dir in projects_dir.iterdir():
        if project_dir.is_symlink() or not project_dir.is_dir():
            continue
        for jsonl in project_dir.glob("*.jsonl"):
            if jsonl.is_symlink() or not jsonl.is_file():
                continue
            sid = jsonl.stem
            if not SESSION_ID_RE.fullmatch(sid):
                continue
            try:
                st = jsonl.stat()
            except OSError:
                continue
            if st.st_size == 0:
                continue
            candidates.append((st.st_mtime, jsonl, project_dir.name, sid))

    candidates.sort(key=lambda item: item[0], reverse=True)
    per_workspace_counts = {}
    sessions = []
    for mtime, jsonl, dir_name, sid in candidates:
        try:
            cwd, custom_title, ai_title, first_prompt, turn_ended, size = summarize_jsonl(jsonl)
        except OSError:
            continue
        matched = match_workspace(cwd, dir_name, allowed)
        if not matched:
            continue
        count = per_workspace_counts.get(matched, 0)
        if count >= max_per_project:
            continue
        per_workspace_counts[matched] = count + 1
        title = custom_title or ai_title or first_prompt or "Claude Code"
        cli_state = states.get(sid, {})
        age = now - mtime
        recently_written = (not turn_ended) and age <= 8.0
        recently_active = (not turn_ended) and age <= 4.0
        sessions.append({
            "id": sid,
            "title": title,
            "custom_title": custom_title,
            "ai_title": ai_title,
            "workspace": matched,
            "guest_workspace": norm_path(cwd) if cwd else matched,
            "updated_at": mtime,
            "size_bytes": size,
            "running": bool(cli_state.get("running") or recently_written),
            "active": bool(cli_state.get("active") or recently_active),
        })

    return {"config_dir": str(config_dir), "sessions": sessions}


def main():
    raw = sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
    except ValueError:
        sys.stderr.write("invalid JSON request\n")
        return 2
    if not isinstance(req, dict):
        sys.stderr.write("request must be a JSON object\n")
        return 2
    print(json.dumps(scan(req), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
