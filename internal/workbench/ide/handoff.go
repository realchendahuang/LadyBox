package ide

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/guestd"
)

const (
	handoffMaxTurns        = 6
	handoffMaxChangedFiles = 50
	handoffMaxTurnRunes    = 600
	handoffMaxSummaryBytes = 12 << 10
)

var (
	validHandoffSessionIDRe = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)

	redactPrivateKeyRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	redactBearerRe     = regexp.MustCompile(`(?i)\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}`)
	redactSKTokenRe    = regexp.MustCompile(`\bsk-[A-Za-z0-9._-]{8,}`)
	redactSessionKeyRe = regexp.MustCompile(`(?i)\b(session[_-]?key)(\s*[:=]\s*["']?)([^"'\s;,&]+)`)
	redactNamedKeyRe   = regexp.MustCompile(`(?i)\b(x-api-key|anthropic_api_key|openai_api_key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)(\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})`)
	redactProviderRe   = regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b`)
)

// redactSensitiveText strips common API keys, Bearer tokens, sessionKey cookies,
// JWTs, cloud credentials, and PEM private keys before composing a handoff prompt.
func redactSensitiveText(input string) string {
	if input == "" {
		return ""
	}
	out := redactPrivateKeyRe.ReplaceAllString(input, "[REDACTED_PRIVATE_KEY]")
	out = redactBearerRe.ReplaceAllString(out, "$1 [REDACTED]")
	out = redactSessionKeyRe.ReplaceAllString(out, "${1}${2}[REDACTED]")
	out = redactNamedKeyRe.ReplaceAllString(out, "${1}${2}[REDACTED]")
	out = redactSKTokenRe.ReplaceAllString(out, "[REDACTED]")
	out = redactProviderRe.ReplaceAllString(out, "[REDACTED]")
	return out
}

type handoffTurn struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type rawHandoffTurnsReply struct {
	SessionID    string        `json:"session_id"`
	SessionTitle string        `json:"session_title"`
	Turns        []handoffTurn `json:"turns"`
}

const guestReadHandoffTurnsPython = `import json, os, re, sys
from pathlib import Path

HEAD_LIMIT = 64 * 1024
TAIL_LIMIT = 512 * 1024
MAX_TURN_CHARS = 600
SID_RE = re.compile(r"^[a-zA-Z0-9._:-]{1,128}$")
TAG_RE = re.compile(r"<(?:system-reminder|ide_[^>\s]+|command-[^>\s]+|local-command-[^>\s]+)[^>]*>.*?</[^>]+>|<[^>]+>", re.S)

payload = json.loads(sys.stdin.read() or "{}")
workspace = str(payload.get("workspace") or "").strip()
req_sid = str(payload.get("session_id") or "").strip()
max_turns = int(payload.get("max_turns") or 6)
if max_turns <= 0 or max_turns > 12:
    max_turns = 6

if req_sid and (not SID_RE.fullmatch(req_sid) or ".." in req_sid):
    print(json.dumps({"session_id": "", "session_title": "", "turns": []}))
    raise SystemExit(0)

def norm_path(value):
    if not value:
        return ""
    try:
        return os.path.normpath(str(value).strip())
    except OSError:
        return str(value).strip()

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

def clean_text(text, limit):
    if not isinstance(text, str):
        return ""
    stripped = TAG_RE.sub(" ", text)
    compact = " ".join(stripped.split())
    if len(compact) > limit:
        return compact[: limit - 3] + "..."
    return compact

def read_head_meta(path):
    cwd = ""
    custom_title = ""
    ai_title = ""
    first_prompt = ""
    try:
        with path.open("rb") as f:
            head = f.read(HEAD_LIMIT)
    except OSError:
        return cwd, custom_title, ai_title, first_prompt
    for raw in head.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            row = json.loads(raw.decode("utf-8", errors="ignore"))
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(row, dict):
            continue
        if not cwd and isinstance(row.get("cwd"), str):
            cwd = norm_path(row["cwd"])
        rt = row.get("type")
        if rt == "custom-title" and isinstance(row.get("customTitle"), str):
            val = clean_text(row["customTitle"], 120)
            if val:
                custom_title = val
        elif rt == "ai-title" and isinstance(row.get("aiTitle"), str):
            val = clean_text(row["aiTitle"], 120)
            if val:
                ai_title = val
        elif rt == "user" and not first_prompt and not row.get("isMeta"):
            txt = extract_turn_text(row, "user")
            if txt:
                first_prompt = clean_text(txt, 120)
    return cwd, custom_title, ai_title, first_prompt

def extract_turn_text(row, role):
    if row.get("isMeta"):
        return ""
    msg = row.get("message")
    content = msg.get("content") if isinstance(msg, dict) else row.get("content")
    if isinstance(content, str):
        return clean_text(content, MAX_TURN_CHARS)
    if isinstance(content, list):
        texts = []
        tools = []
        for item in content:
            if not isinstance(item, dict):
                continue
            itype = item.get("type")
            if itype == "text":
                t = clean_text(item.get("text", ""), MAX_TURN_CHARS)
                if t:
                    texts.append(t)
            elif role == "assistant" and itype == "tool_use":
                name = str(item.get("name") or "").strip()
                if name and name not in tools:
                    tools.append(name)
        if texts:
            return clean_text(" ".join(texts), MAX_TURN_CHARS)
        if role == "assistant" and tools:
            return "调用工具: " + ", ".join(tools[:6])
    return ""

clean_ws = norm_path(workspace)
encoded_ws = re.sub(r"[^a-zA-Z0-9]", "-", clean_ws)
config_dir = resolve_config_dir(payload.get("config_dir", ""))
projects_dir = config_dir / "projects"

target_path = None
target_sid = ""
target_title = ""

if projects_dir.is_dir() and not projects_dir.is_symlink():
    candidates = []
    for project_dir in projects_dir.iterdir():
        if project_dir.is_symlink() or not project_dir.is_dir():
            continue
        if req_sid:
            p = project_dir / (req_sid + ".jsonl")
            if not p.is_symlink() and p.is_file():
                try:
                    st = p.stat()
                    if st.st_size > 0:
                        candidates.append((st.st_mtime, p, project_dir.name, req_sid))
                except OSError:
                    pass
        else:
            for p in project_dir.glob("*.jsonl"):
                if p.is_symlink() or not p.is_file():
                    continue
                sid = p.stem
                if not SID_RE.fullmatch(sid):
                    continue
                try:
                    st = p.stat()
                    if st.st_size > 0:
                        candidates.append((st.st_mtime, p, project_dir.name, sid))
                except OSError:
                    pass
    candidates.sort(key=lambda x: x[0], reverse=True)
    for _, p, dir_name, sid in candidates:
        cwd, custom_title, ai_title, first_prompt = read_head_meta(p)
        matched = False
        if not clean_ws:
            matched = True
        elif cwd:
            matched = (cwd == clean_ws or cwd.startswith(clean_ws + "/"))
        elif dir_name == encoded_ws:
            matched = True
        if matched:
            target_path = p
            target_sid = sid
            target_title = custom_title or ai_title or first_prompt
            break

turns = []
if target_path is not None:
    try:
        with target_path.open("rb") as f:
            size = os.fstat(f.fileno()).st_size
            offset = max(0, size - TAIL_LIMIT)
            f.seek(offset)
            chunk = f.read(TAIL_LIMIT)
        lines = chunk.splitlines()
        if offset > 0 and lines:
            lines = lines[1:]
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
            rt = row.get("type")
            if rt == "custom-title" and isinstance(row.get("customTitle"), str):
                val = clean_text(row["customTitle"], 120)
                if val:
                    target_title = val
            elif rt == "ai-title" and isinstance(row.get("aiTitle"), str) and not target_title:
                val = clean_text(row["aiTitle"], 120)
                if val:
                    target_title = val
            elif rt in ("user", "assistant"):
                txt = extract_turn_text(row, rt)
                if not txt:
                    continue
                if turns and turns[-1]["role"] == rt:
                    combined = clean_text(turns[-1]["text"] + " / " + txt, MAX_TURN_CHARS)
                    turns[-1]["text"] = combined
                else:
                    turns.append({"role": rt, "text": txt})
    except OSError:
        pass

print(json.dumps({
    "session_id": target_sid,
    "session_title": target_title,
    "turns": turns[-max_turns:],
}, ensure_ascii=False))
`

func (s *Service) readGuestHandoffTurns(ctx context.Context, guestFolder, sessionID string) rawHandoffTurnsReply {
	if s.deps.Guest == nil || guestFolder == "" {
		return rawHandoffTurnsReply{}
	}
	if s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning() {
		return rawHandoffTurnsReply{}
	}
	raw, err := json.Marshal(map[string]any{
		"workspace":  guestFolder,
		"session_id": sessionID,
		"max_turns":  handoffMaxTurns,
	})
	if err != nil {
		return rawHandoffTurnsReply{}
	}
	b64 := base64.StdEncoding.EncodeToString(raw)
	script := fmt.Sprintf(
		"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
		shellescape.Quote(b64),
		shellescape.Quote(guestReadHandoffTurnsPython),
	)
	readCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(readCtx, script)
	if err != nil {
		return rawHandoffTurnsReply{}
	}
	var reply rawHandoffTurnsReply
	if json.Unmarshal(bytes.TrimSpace(out), &reply) != nil {
		return rawHandoffTurnsReply{}
	}
	return reply
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}

func composeHandoffMarkdown(projectName, branch, sessionTitle string, statusItems []gitStatusItem, turns []handoffTurn) string {
	var b strings.Builder
	b.WriteString("请接力继续当前项目的开发任务，以下是从上一个对话整理的最新上下文：\n\n")
	b.WriteString("## 工作区上下文\n")
	fmt.Fprintf(&b, "- 项目：%s\n", projectName)
	if branch != "" {
		fmt.Fprintf(&b, "- 分支：`%s`\n", branch)
	}
	if sessionTitle != "" {
		fmt.Fprintf(&b, "- 原对话：%s\n", sessionTitle)
	}

	if len(statusItems) > 0 {
		fmt.Fprintf(&b, "\n## 当前 Git 改动（%d 个文件）\n", len(statusItems))
		limit := len(statusItems)
		if limit > handoffMaxChangedFiles {
			limit = handoffMaxChangedFiles
		}
		for i := 0; i < limit; i++ {
			code := strings.TrimSpace(statusItems[i].Code)
			if code == "" {
				code = statusItems[i].Status
			}
			fmt.Fprintf(&b, "- `%s %s`\n", code, statusItems[i].Path)
		}
		if len(statusItems) > limit {
			fmt.Fprintf(&b, "- ... 其余 %d 个文件已省略\n", len(statusItems)-limit)
		}
	} else if branch != "" {
		b.WriteString("\n## 当前 Git 状态\n- 工作区干净，暂无未提交改动。\n")
	}

	if len(turns) > 0 {
		b.WriteString("\n## 最近对话进展\n")
		start := 0
		if len(turns) > handoffMaxTurns {
			start = len(turns) - handoffMaxTurns
		}
		for idx, turn := range turns[start:] {
			roleLabel := "助手"
			if turn.Role == "user" {
				roleLabel = "用户"
			}
			cleaned := redactSensitiveText(strings.Join(strings.Fields(turn.Text), " "))
			cleaned = truncateRunes(cleaned, handoffMaxTurnRunes)
			if cleaned == "" {
				continue
			}
			fmt.Fprintf(&b, "%d. **%s**：%s\n", idx+1, roleLabel, cleaned)
		}
	}

	b.WriteString("\n请先结合当前仓库中的实际文件与改动确认现状，然后继续完成下一步。\n")
	summary := redactSensitiveText(b.String())
	if len(summary) > handoffMaxSummaryBytes {
		summary = summary[:handoffMaxSummaryBytes] + "\n... (内容已截断)\n"
	}
	return summary
}

func (s *Service) buildProjectHandoff(ctx context.Context, req IDEHandoffRequest) (IDEHandoffResponse, error) {
	if strings.TrimSpace(req.Project) == "" {
		return IDEHandoffResponse{}, httpError{status: http.StatusBadRequest, code: "project_required", message: "请指定项目路径"}
	}
	ws, guestFolder, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		return IDEHandoffResponse{}, err
	}

	sid := strings.TrimSpace(req.SessionID)
	if sid != "" && (!validHandoffSessionIDRe.MatchString(sid) || strings.Contains(sid, "..")) {
		return IDEHandoffResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_session_id", message: "会话标识无效"}
	}

	projectName := filepath.Base(ws)
	if entries, listErr := s.authorizedProjectEntries(); listErr == nil {
		for _, e := range entries {
			if filepath.Clean(e.Workspace) == filepath.Clean(ws) && strings.TrimSpace(e.Name) != "" {
				projectName = strings.TrimSpace(e.Name)
				break
			}
		}
	}

	var (
		branch       string
		statusItems  []gitStatusItem
		changedFiles = []string{}
	)
	if rpc, rpcErr := s.requireGuestGitRPC(); rpcErr == nil {
		gitCtx, cancel := context.WithTimeout(ctx, gitCommandTimeout)
		var diffRes guestd.IDEGitDiffResult
		if callErr := rpc.CallGuestRPC(gitCtx, "ide.git_diff", guestd.IDEGitDiffRequest{
			Workspace:  guestFolder,
			StatusOnly: true,
		}, &diffRes); callErr == nil && diffRes.IsGitRepo {
			branch = diffRes.Branch
			statusItems = make([]gitStatusItem, 0, len(diffRes.Files))
			for _, f := range diffRes.Files {
				statusItems = append(statusItems, gitStatusItem{
					Path:     f.Path,
					OrigPath: f.OrigPath,
					Status:   f.Status,
					Code:     f.Code,
					Staged:   f.Staged,
				})
			}
			limit := len(statusItems)
			if limit > handoffMaxChangedFiles {
				limit = handoffMaxChangedFiles
			}
			changedFiles = make([]string, 0, limit)
			for i := 0; i < limit; i++ {
				changedFiles = append(changedFiles, statusItems[i].Path)
			}
		}
		cancel()
	}

	turnsReply := s.readGuestHandoffTurns(ctx, guestFolder, sid)
	resolvedSID := turnsReply.SessionID
	if resolvedSID == "" {
		resolvedSID = sid
	}
	sessionTitle := strings.TrimSpace(turnsReply.SessionTitle)
	if resolvedSID != "" {
		if meta, ok := s.lookupSessionMeta(ws, resolvedSID); ok && meta.CustomTitle != "" {
			sessionTitle = meta.CustomTitle
		}
	}
	sessionTitle = redactSensitiveText(sessionTitle)

	summary := composeHandoffMarkdown(projectName, branch, sessionTitle, statusItems, turnsReply.Turns)
	return IDEHandoffResponse{
		OK:           true,
		ProjectName:  projectName,
		Branch:       branch,
		SessionTitle: sessionTitle,
		ChangedFiles: changedFiles,
		Summary:      summary,
	}, nil
}
