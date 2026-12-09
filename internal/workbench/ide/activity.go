package ide

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	activityRunningMtimeWindow = 15 * time.Second
	activityPendingToolRunning = 2 * time.Minute
	activityCompletedWindow    = 5 * time.Minute
	activityPermissionWindow   = 30 * time.Minute
	activityHookRunningWindow  = 60 * time.Second
	activityInspectTailWindow  = 15 * time.Minute
	maxClockSkewAllowance      = 60 * time.Second
)

type sessionActivitySignals struct {
	Model             string  `json:"model,omitempty"`
	Activity          string  `json:"activity,omitempty"`
	ActivitySummary   string  `json:"activity_summary,omitempty"`
	HookEvent         string  `json:"hook_event,omitempty"`
	HookSummary       string  `json:"hook_summary,omitempty"`
	HookTS            float64 `json:"hook_ts,omitempty"`
	LastRecordType    string  `json:"last_record_type,omitempty"`
	StopReason        string  `json:"stop_reason,omitempty"`
	HasPendingToolUse bool    `json:"has_pending_tool_use,omitempty"`
	PendingToolName   string  `json:"pending_tool_name,omitempty"`
	WaitingApproval   bool    `json:"waiting_approval,omitempty"`
	LastTextSnippet   string  `json:"last_text_snippet,omitempty"`
}

func normalizeExplicitActivity(val string) string {
	switch strings.TrimSpace(val) {
	case ActivityIdle, ActivityRunning, ActivityWaitingPermission, ActivityCompleted:
		return strings.TrimSpace(val)
	default:
		return ""
	}
}

func clampedAge(now time.Time, unixSec float64) (time.Duration, bool) {
	if unixSec <= 0 {
		return 0, false
	}
	age := now.Sub(time.Unix(int64(unixSec), 0))
	if age < 0 {
		if -age <= maxClockSkewAllowance {
			return 0, true
		}
		return age, false
	}
	return age, true
}

func compactActivitySummary(parts ...string) string {
	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" {
			continue
		}
		compact := strings.Join(strings.Fields(trimmed), " ")
		runes := []rune(compact)
		if len(runes) > 96 {
			return string(runes[:93]) + "..."
		}
		return compact
	}
	return ""
}

// deriveSessionActivity computes the canonical Claude session activity state
// (waiting_permission / running / completed / idle) from hook state, JSONL tail
// signals, CLI channel flags, and session mtime.
func deriveSessionActivity(raw rawGuestSessionEntry, now time.Time) (string, string) {
	if explicit := normalizeExplicitActivity(raw.Activity); explicit != "" {
		return explicit, compactActivitySummary(raw.ActivitySummary, raw.HookSummary, raw.PendingToolName, raw.LastTextSnippet)
	}

	age, validAge := clampedAge(now, raw.UpdatedAt)

	// 1. Hook state takes precedence whenever the hook fired at or after the latest JSONL write.
	if raw.HookEvent != "" && raw.HookTS > 0 && (raw.UpdatedAt <= 0 || raw.HookTS >= raw.UpdatedAt-2) {
		hookAge, validHookAge := clampedAge(now, raw.HookTS)
		if validHookAge {
			switch raw.HookEvent {
			case "PermissionRequest":
				if hookAge <= activityPermissionWindow {
					return ActivityWaitingPermission, compactActivitySummary(raw.HookSummary, raw.PendingToolName, "等待权限确认")
				}
				return ActivityIdle, ""
			case "Notification":
				if raw.WaitingApproval && hookAge <= activityPermissionWindow {
					return ActivityWaitingPermission, compactActivitySummary(raw.HookSummary, raw.PendingToolName, "等待权限确认")
				}
			case "Stop":
				if hookAge < activityCompletedWindow {
					return ActivityCompleted, compactActivitySummary(raw.HookSummary, raw.LastTextSnippet)
				}
				return ActivityIdle, ""
			case "UserPromptSubmit", "PostToolUse":
				if hookAge < activityHookRunningWindow {
					return ActivityRunning, compactActivitySummary(raw.HookSummary, raw.PendingToolName)
				}
			}
		}
	}

	// 2. Explicit interactive approval (CLI channel approvals or interactive prompt tool).
	if raw.WaitingApproval && (!validAge || age <= activityPermissionWindow) {
		return ActivityWaitingPermission, compactActivitySummary(raw.HookSummary, raw.PendingToolName, "等待确认")
	}

	// 3. Unresolved tool_use explicitly paused for tool execution/approval.
	if raw.HasPendingToolUse && raw.StopReason == "tool_use" && validAge {
		if age < activityRunningMtimeWindow {
			return ActivityRunning, compactActivitySummary(raw.PendingToolName, raw.LastTextSnippet)
		}
		if age <= activityPermissionWindow {
			summary := compactActivitySummary(raw.PendingToolName, "等待工具确认")
			return ActivityWaitingPermission, summary
		}
		return ActivityIdle, ""
	}

	// 4. Live running indicators from scanner, active mtime, or unresolved user/tool turn.
	if raw.Running || raw.Active {
		return ActivityRunning, compactActivitySummary(raw.PendingToolName, raw.LastTextSnippet)
	}

	if raw.LastRecordType == "user" || raw.LastRecordType == "progress" || raw.HasPendingToolUse {
		if validAge && age < activityPendingToolRunning {
			return ActivityRunning, compactActivitySummary(raw.PendingToolName, raw.LastTextSnippet)
		}
		return ActivityIdle, ""
	}

	// 5. Recent turn completion.
	isTurnEnded := raw.StopReason == "end_turn" ||
		raw.StopReason == "stop_sequence" ||
		raw.StopReason == "max_tokens" ||
		raw.LastRecordType == "result" ||
		raw.LastRecordType == "turn_end"
	if isTurnEnded {
		if validAge && age < activityCompletedWindow {
			return ActivityCompleted, compactActivitySummary(raw.LastTextSnippet)
		}
		return ActivityIdle, ""
	}

	// 6. Fallback when only mtime is known: active mtime (< 15s) indicates running.
	if validAge && age < activityRunningMtimeWindow {
		return ActivityRunning, compactActivitySummary(raw.LastTextSnippet)
	}

	return ActivityIdle, ""
}

const guestInspectActivityPython = `import json, os, re, sys
from pathlib import Path

TAIL_LIMIT = 64 * 1024
MAX_HOOK_BYTES = 16 * 1024
SID_RE = re.compile(r"^[a-zA-Z0-9._:-]{1,128}$")
TAG_RE = re.compile(r"<(?:system-reminder|ide_[^>\s]+|command-[^>\s]+|local-command-[^>\s]+)[^>]*>.*?</[^>]+>|<[^>]+>", re.S)
INTERACTIVE_TOOLS = {"AskUserQuestion", "ExitPlanMode"}
WAITING_NOTIFY_TYPES = {"permission_prompt", "elicitation_dialog", "waiting_permission", "approval"}

payload = json.loads(sys.stdin.read() or "{}")
config_dir_raw = str(payload.get("config_dir") or "").strip()
session_ids = [str(x).strip() for x in (payload.get("session_ids") or []) if isinstance(x, str) and SID_RE.fullmatch(str(x).strip())]
tail_ids = {str(x).strip() for x in (payload.get("tail_ids") or []) if isinstance(x, str) and SID_RE.fullmatch(str(x).strip())}
hook_dir_raw = str(payload.get("hook_dir") or "/tmp/ladybox-claude-hooks").strip()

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

def clean_snippet(text):
    if not isinstance(text, str):
        return ""
    stripped = TAG_RE.sub(" ", text)
    compact = " ".join(stripped.split())
    if len(compact) > 96:
        return compact[:93] + "..."
    return compact

def read_hook_states(hook_dir, ids):
    out = {}
    if not hook_dir.is_dir() or hook_dir.is_symlink():
        return out
    try:
        st = hook_dir.stat()
        if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
            return out
    except OSError:
        return out
    for sid in ids:
        p = hook_dir / (sid + ".json")
        if p.is_symlink() or not p.is_file():
            continue
        try:
            fst = p.stat()
            if fst.st_size <= 0 or fst.st_size > MAX_HOOK_BYTES:
                continue
            if hasattr(os, "geteuid") and fst.st_uid != os.geteuid():
                continue
            data = json.loads(p.read_text(encoding="utf-8", errors="ignore"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        ev = str(data.get("event") or data.get("hook_event_name") or "").strip()
        ts = data.get("ts")
        try:
            ts = float(ts) if ts is not None else float(fst.st_mtime)
        except (TypeError, ValueError):
            ts = float(fst.st_mtime)
        ntype = str(data.get("notification_type") or "").strip().lower()
        tool = str(data.get("tool_name") or "").strip()
        summary = clean_snippet(str(data.get("summary") or data.get("message") or tool or ""))
        waiting = ev == "PermissionRequest" or (ev == "Notification" and (ntype in WAITING_NOTIFY_TYPES or "permission" in ntype or "approv" in summary.lower() or "权限" in summary))
        out[sid] = {
            "hook_event": ev,
            "hook_ts": ts,
            "hook_summary": summary,
            "pending_tool_name": tool,
            "waiting_approval": waiting,
        }
    return out

def inspect_jsonl_tail(path):
    res = {}
    try:
        with path.open("rb") as f:
            size = os.fstat(f.fileno()).st_size
            if size <= 0:
                return res
            offset = max(0, size - TAIL_LIMIT)
            f.seek(offset)
            chunk = f.read(TAIL_LIMIT)
    except OSError:
        return res

    lines = chunk.splitlines()
    if offset > 0 and lines:
        lines = lines[1:]

    model = ""
    last_record_type = ""
    stop_reason = ""
    pending_tools = {}
    last_pending_tool = ""
    last_text = ""

    for raw in lines:
        raw = raw.strip()
        if not raw:
            continue
        try:
            row = json.loads(raw.decode("utf-8", errors="ignore"))
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(row, dict):
            continue
        rtype = row.get("type")
        if rtype == "user":
            if row.get("isMeta"):
                continue
            last_record_type = "user"
            stop_reason = ""
            msg = row.get("message")
            content = msg.get("content") if isinstance(msg, dict) else row.get("content")
            if isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and item.get("type") == "tool_result":
                        tid = item.get("tool_use_id")
                        if isinstance(tid, str) and tid in pending_tools:
                            pending_tools.pop(tid, None)
        elif rtype == "progress":
            last_record_type = "progress"
        elif rtype == "assistant":
            last_record_type = "assistant"
            msg = row.get("message")
            if isinstance(msg, dict):
                m = msg.get("model")
                if isinstance(m, str) and m.strip():
                    model = m.strip()
                sr = msg.get("stop_reason")
                if isinstance(sr, str):
                    stop_reason = sr
                content = msg.get("content")
            else:
                sr = row.get("stop_reason")
                if isinstance(sr, str):
                    stop_reason = sr
                content = row.get("content")
            if isinstance(content, list):
                for item in content:
                    if not isinstance(item, dict):
                        continue
                    itype = item.get("type")
                    if itype == "tool_use":
                        tid = str(item.get("id") or "")
                        tname = str(item.get("name") or "").strip()
                        if tid:
                            pending_tools[tid] = tname
                        if tname:
                            last_pending_tool = tname
                    elif itype == "text":
                        snip = clean_snippet(item.get("text", ""))
                        if snip:
                            last_text = snip
            elif isinstance(content, str):
                snip = clean_snippet(content)
                if snip:
                    last_text = snip
            if stop_reason in ("end_turn", "stop_sequence", "max_tokens"):
                pending_tools.clear()
        elif rtype == "system":
            if row.get("subtype") in ("turn_duration", "stop_hook_summary"):
                last_record_type = "turn_end"
                stop_reason = "end_turn"
                pending_tools.clear()
        elif rtype == "result":
            last_record_type = "result"
            stop_reason = "end_turn"
            pending_tools.clear()

    if model:
        res["model"] = model
    if last_record_type:
        res["last_record_type"] = last_record_type
    if stop_reason:
        res["stop_reason"] = stop_reason
    if pending_tools:
        res["has_pending_tool_use"] = True
        pnames = [v for v in pending_tools.values() if v]
        res["pending_tool_name"] = pnames[-1] if pnames else last_pending_tool
        if any(name in INTERACTIVE_TOOLS for name in pnames):
            res["waiting_approval"] = True
    if last_text:
        res["last_text_snippet"] = last_text
    return res

def load_cli_approvals():
    root = Path.home() / ".local/share/workbench/cli-channels"
    approvals = {}
    if not root.is_dir():
        return approvals
    for sf in root.glob("*/state.json"):
        if sf.is_symlink():
            continue
        try:
            data = json.loads(sf.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        cid = data.get("cli_id")
        if isinstance(cid, str) and cid and not data.get("closed") and data.get("approvals"):
            approvals[cid] = True
    return approvals

config_dir = resolve_config_dir(config_dir_raw)
hook_states = read_hook_states(Path(hook_dir_raw), session_ids)
cli_approvals = load_cli_approvals()

activities = {}
for sid in session_ids:
    entry = {}
    if sid in hook_states:
        entry.update(hook_states[sid])
    if cli_approvals.get(sid):
        entry["waiting_approval"] = True
    if entry:
        activities[sid] = entry

if tail_ids:
    projects_dir = config_dir / "projects"
    if projects_dir.is_dir() and not projects_dir.is_symlink():
        remaining = set(tail_ids)
        for project_dir in projects_dir.iterdir():
            if not remaining:
                break
            if project_dir.is_symlink() or not project_dir.is_dir():
                continue
            for sid in list(remaining):
                p = project_dir / (sid + ".jsonl")
                if p.is_symlink() or not p.is_file():
                    continue
                tail_info = inspect_jsonl_tail(p)
                merged = activities.get(sid, {})
                for k, v in tail_info.items():
                    if k == "waiting_approval":
                        merged[k] = bool(merged.get(k) or v)
                    elif k not in merged or not merged[k]:
                        merged[k] = v
                if merged:
                    activities[sid] = merged
                remaining.discard(sid)

print(json.dumps({"activities": activities}, ensure_ascii=False))
`

type rawActivityInspectReply struct {
	Activities map[string]sessionActivitySignals `json:"activities"`
}

func (s *Service) inspectGuestSessionActivities(ctx context.Context, configDir string, sessions []rawGuestSessionEntry) {
	if s.deps.Guest == nil || len(sessions) == 0 {
		return
	}
	now := s.now()
	sessionIDs := make([]string, 0, len(sessions))
	tailIDs := make([]string, 0, len(sessions))
	seen := make(map[string]struct{}, len(sessions))
	for _, sess := range sessions {
		if sess.ID == "" {
			continue
		}
		if _, dup := seen[sess.ID]; dup {
			continue
		}
		seen[sess.ID] = struct{}{}
		sessionIDs = append(sessionIDs, sess.ID)
		age, ok := clampedAge(now, sess.UpdatedAt)
		if sess.Running || sess.Active || (ok && age <= activityInspectTailWindow) {
			tailIDs = append(tailIDs, sess.ID)
		}
	}
	if len(sessionIDs) == 0 {
		return
	}
	if len(sessionIDs) > 100 {
		sessionIDs = sessionIDs[:100]
	}
	if len(tailIDs) > 30 {
		tailIDs = tailIDs[:30]
	}

	rawPayload, err := json.Marshal(map[string]any{
		"config_dir":  configDir,
		"session_ids": sessionIDs,
		"tail_ids":    tailIDs,
	})
	if err != nil {
		return
	}
	b64 := base64.StdEncoding.EncodeToString(rawPayload)
	script := fmt.Sprintf(
		"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
		shellescape.Quote(b64),
		shellescape.Quote(guestInspectActivityPython),
	)
	inspectCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(inspectCtx, script)
	if err != nil {
		return
	}
	var reply rawActivityInspectReply
	if json.Unmarshal(bytes.TrimSpace(out), &reply) != nil || len(reply.Activities) == 0 {
		return
	}
	for i := range sessions {
		sig, ok := reply.Activities[sessions[i].ID]
		if !ok {
			continue
		}
		if sig.Model != "" && sessions[i].Model == "" {
			sessions[i].Model = sig.Model
		}
		if sig.Activity != "" && sessions[i].Activity == "" {
			sessions[i].Activity = sig.Activity
		}
		if sig.ActivitySummary != "" && sessions[i].ActivitySummary == "" {
			sessions[i].ActivitySummary = sig.ActivitySummary
		}
		sessions[i].HookEvent = sig.HookEvent
		sessions[i].HookSummary = sig.HookSummary
		sessions[i].HookTS = sig.HookTS
		sessions[i].LastRecordType = sig.LastRecordType
		sessions[i].StopReason = sig.StopReason
		sessions[i].HasPendingToolUse = sig.HasPendingToolUse
		sessions[i].PendingToolName = sig.PendingToolName
		sessions[i].WaitingApproval = sig.WaitingApproval
		sessions[i].LastTextSnippet = sig.LastTextSnippet
	}
}

const ladyboxClaudeHookScript = `#!/usr/bin/python3
import json, os, re, sys, tempfile, time
from pathlib import Path

SID_RE = re.compile(r"^[a-zA-Z0-9._:-]{1,128}$")
HOOK_DIR = Path("/tmp/ladybox-claude-hooks")

def main():
    event_arg = sys.argv[1].strip() if len(sys.argv) > 1 else ""
    try:
        raw = sys.stdin.read(65536)
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        return 0
    if not isinstance(data, dict):
        return 0
    sid = str(data.get("session_id") or "").strip()
    if not SID_RE.fullmatch(sid):
        return 0
    event = str(data.get("hook_event_name") or event_arg or "").strip()
    if not event:
        return 0
    if HOOK_DIR.is_symlink():
        return 0
    HOOK_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        st = HOOK_DIR.stat()
        if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
            return 0
        os.chmod(HOOK_DIR, 0o700)
    except OSError:
        return 0
    record = {
        "session_id": sid,
        "event": event,
        "notification_type": str(data.get("notification_type") or ""),
        "tool_name": str(data.get("tool_name") or ""),
        "summary": str(data.get("message") or data.get("title") or data.get("tool_name") or "")[:200],
        "ts": time.time(),
    }
    target = HOOK_DIR / (sid + ".json")
    if target.is_symlink():
        return 0
    fd, tmp = tempfile.mkstemp(prefix=".hook-", dir=HOOK_DIR)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`

const guestInstallHooksPython = `import json, os, sys, tempfile
from pathlib import Path

payload = json.loads(sys.stdin.read() or "{}")
hook_script = str(payload.get("hook_script") or "")
targets = [str(t) for t in (payload.get("targets") or []) if isinstance(t, str) and t.strip()]
if not hook_script or not targets:
    raise SystemExit(0)

home = Path.home()
helper_dir = home / ".local/share/workbench"
helper_dir.mkdir(parents=True, exist_ok=True)
helper_path = helper_dir / "ladybox-claude-hook.py"

if not helper_path.is_symlink():
    existing_script = ""
    try:
        if helper_path.is_file():
            existing_script = helper_path.read_text(encoding="utf-8")
    except OSError:
        existing_script = ""
    if existing_script != hook_script:
        fd, tmp = tempfile.mkstemp(prefix=".hook-script-", dir=helper_dir)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(hook_script)
        os.chmod(tmp, 0o700)
        os.replace(tmp, helper_path)

events = ("PermissionRequest", "Notification", "Stop", "UserPromptSubmit", "PostToolUse")
marker = "ladybox-claude-hook.py"

def has_ladybox_hook(entries):
    for item in entries:
        if not isinstance(item, dict):
            continue
        cmd = item.get("command")
        if isinstance(cmd, str) and marker in cmd:
            return True
        sub = item.get("hooks")
        if isinstance(sub, list):
            for h in sub:
                if isinstance(h, dict) and isinstance(h.get("command"), str) and marker in h["command"]:
                    return True
    return False

def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)

for rel in targets:
    if os.path.isabs(rel) or ".." in Path(rel).parts:
        continue
    settings_path = home / rel
    if settings_path.is_symlink():
        continue
    if settings_path.is_file():
        try:
            cfg = json.loads(settings_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # Never overwrite malformed user settings.json.
            continue
        if not isinstance(cfg, dict):
            continue
    else:
        cfg = {}
    hooks = cfg.get("hooks")
    if hooks is None:
        hooks = {}
        cfg["hooks"] = hooks
    if not isinstance(hooks, dict):
        continue
    changed = False
    for ev in events:
        existing = hooks.get(ev)
        if existing is None:
            existing = []
            hooks[ev] = existing
        if not isinstance(existing, list):
            continue
        if has_ladybox_hook(existing):
            continue
        existing.append({
            "matcher": "",
            "hooks": [{
                "type": "command",
                "command": f"{helper_path} {ev}",
            }],
        })
        changed = True
    if changed:
        write_atomic(settings_path, cfg)
`

func (s *Service) activeClaudeHookSettingsTargets() (sourceKey string, targets []string) {
	if s.deps.Providers != nil {
		if prov := s.deps.Providers.ActiveProvider(); prov.Active && strings.TrimSpace(prov.GuestConfigDir) != "" {
			rel := filepath.ToSlash(filepath.Join(strings.TrimPrefix(prov.GuestConfigDir, "/"), "settings.json"))
			return "provider:" + prov.ID, []string{rel}
		}
	}
	accountID := s.ActiveAccountID()
	if accountID != "" && accountID != "default" && core.ValidClaudeGuestID(accountID) {
		rel := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", accountID, "config", "settings.json"))
		return "account:" + accountID, []string{rel}
	}
	return "account:default", []string{".claude/settings.json"}
}

// ensureGuestClaudeHooks installs a non-intrusive Claude Code hook script in the guest
// and appends hook listeners to the active settings.json without overwriting existing user hooks.
func (s *Service) ensureGuestClaudeHooks(ctx context.Context) {
	if s == nil || s.deps.Guest == nil {
		return
	}
	if s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning() {
		return
	}
	sourceKey, targets := s.activeClaudeHookSettingsTargets()
	s.mu.Lock()
	if s.hooksConfigured[sourceKey] {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	raw, err := json.Marshal(map[string]any{
		"hook_script": ladyboxClaudeHookScript,
		"targets":     targets,
	})
	if err != nil {
		return
	}
	b64 := base64.StdEncoding.EncodeToString(raw)
	script := fmt.Sprintf(
		"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
		shellescape.Quote(b64),
		shellescape.Quote(guestInstallHooksPython),
	)
	hookCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestQuick(hookCtx, script); err != nil {
		return
	}
	s.mu.Lock()
	if s.hooksConfigured == nil {
		s.hooksConfigured = make(map[string]bool)
	}
	s.hooksConfigured[sourceKey] = true
	s.mu.Unlock()
}
