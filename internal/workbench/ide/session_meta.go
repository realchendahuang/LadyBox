package ide

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	sessionMetaFileName = "ide-session-meta.json"
	maxCustomTitleRunes = 120
)

var validManageSessionIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,128}$`)

type ideSessionMetaEntry struct {
	Pinned      bool   `json:"pinned,omitempty"`
	CustomTitle string `json:"custom_title,omitempty"`
	Archived    bool   `json:"archived,omitempty"`
	UpdatedAt   int64  `json:"updated_at,omitempty"`
}

type ideSessionMetaStore struct {
	Workspaces map[string]map[string]ideSessionMetaEntry `json:"workspaces"`
}

func boolPtr(v bool) *bool {
	return &v
}

func normalizeMetaWorkspace(ws string) string {
	trimmed := strings.TrimSpace(ws)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

func sanitizeSessionTitle(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if unicode.IsControl(r) {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	compact := strings.Join(strings.Fields(b.String()), " ")
	runes := []rune(compact)
	if len(runes) > maxCustomTitleRunes {
		compact = string(runes[:maxCustomTitleRunes])
	}
	return strings.TrimSpace(compact)
}

func (s *Service) sessionMetaFilePath() string {
	p := s.profile()
	if p == "" {
		return ""
	}
	return filepath.Join(p, sessionMetaFileName)
}

func (s *Service) loadSessionMeta() {
	path := s.sessionMetaFilePath()
	if path == "" {
		return
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var loaded ideSessionMetaStore
	if json.Unmarshal(b, &loaded) != nil {
		return
	}
	if loaded.Workspaces == nil {
		loaded.Workspaces = make(map[string]map[string]ideSessionMetaEntry)
	}
	clean := make(map[string]map[string]ideSessionMetaEntry, len(loaded.Workspaces))
	for ws, entries := range loaded.Workspaces {
		normWS := normalizeMetaWorkspace(ws)
		if normWS == "" || len(entries) == 0 {
			continue
		}
		wsMap := make(map[string]ideSessionMetaEntry, len(entries))
		for sid, entry := range entries {
			if !validManageSessionIDRe.MatchString(sid) {
				continue
			}
			entry.CustomTitle = sanitizeSessionTitle(entry.CustomTitle)
			wsMap[sid] = entry
		}
		if len(wsMap) > 0 {
			clean[normWS] = wsMap
		}
	}
	s.mu.Lock()
	s.sessionMeta = ideSessionMetaStore{Workspaces: clean}
	s.mu.Unlock()
}

func (s *Service) saveSessionMetaLocked() error {
	path := s.sessionMetaFilePath()
	if path == "" {
		return nil
	}
	if s.sessionMeta.Workspaces == nil {
		s.sessionMeta.Workspaces = make(map[string]map[string]ideSessionMetaEntry)
	}
	return core.WritePrivate(path, s.sessionMeta)
}

func (s *Service) lookupSessionMeta(workspace, sessionID string) (ideSessionMetaEntry, bool) {
	normWS := normalizeMetaWorkspace(workspace)
	if normWS == "" || sessionID == "" {
		return ideSessionMetaEntry{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessionMeta.Workspaces == nil {
		return ideSessionMetaEntry{}, false
	}
	wsMap := s.sessionMeta.Workspaces[normWS]
	if wsMap == nil {
		return ideSessionMetaEntry{}, false
	}
	entry, ok := wsMap[sessionID]
	return entry, ok
}

func (s *Service) applySessionMetaAndSort(workspace string, raw []IDESessionSummary) []IDESessionSummary {
	normWS := normalizeMetaWorkspace(workspace)
	s.mu.Lock()
	var wsMeta map[string]ideSessionMetaEntry
	if s.sessionMeta.Workspaces != nil && normWS != "" {
		if src := s.sessionMeta.Workspaces[normWS]; len(src) > 0 {
			wsMeta = make(map[string]ideSessionMetaEntry, len(src))
			for k, v := range src {
				wsMeta[k] = v
			}
		}
	}
	s.mu.Unlock()

	filtered := make([]IDESessionSummary, 0, len(raw))
	for _, sess := range raw {
		if meta, ok := wsMeta[sess.ID]; ok {
			if meta.Archived {
				continue
			}
			sess.Pinned = meta.Pinned
			if meta.CustomTitle != "" {
				sess.CustomTitle = meta.CustomTitle
				sess.Title = meta.CustomTitle
			}
		}
		filtered = append(filtered, sess)
	}

	sort.SliceStable(filtered, func(i, j int) bool {
		if filtered[i].Pinned != filtered[j].Pinned {
			return filtered[i].Pinned
		}
		return filtered[i].UpdatedAt > filtered[j].UpdatedAt
	})
	return filtered
}

func (s *Service) manageSession(ctx context.Context, req IDESessionManageRequest) (IDESessionManageResponse, error) {
	if strings.TrimSpace(req.Project) == "" {
		return IDESessionManageResponse{}, httpError{status: http.StatusBadRequest, code: "project_required", message: "请指定项目路径"}
	}
	ws, guestFolder, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		return IDESessionManageResponse{}, err
	}
	sid := strings.TrimSpace(req.SessionID)
	if !validManageSessionIDRe.MatchString(sid) {
		return IDESessionManageResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_session_id", message: "会话标识无效"}
	}
	action := strings.TrimSpace(req.Action)
	switch action {
	case "pin", "unpin", "rename", "delete":
	default:
		return IDESessionManageResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_session_action", message: "不支持的会话操作"}
	}

	var cleanTitle string
	if action == "rename" {
		cleanTitle = sanitizeSessionTitle(req.Title)
		if cleanTitle == "" {
			return IDESessionManageResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_session_title", message: "会话标题不能为空"}
		}
	}

	normWS := normalizeMetaWorkspace(ws)
	nowUnix := s.now().Unix()

	s.mu.Lock()
	if s.sessionMeta.Workspaces == nil {
		s.sessionMeta.Workspaces = make(map[string]map[string]ideSessionMetaEntry)
	}
	wsMap := s.sessionMeta.Workspaces[normWS]
	if wsMap == nil {
		wsMap = make(map[string]ideSessionMetaEntry)
		s.sessionMeta.Workspaces[normWS] = wsMap
	}
	entry := wsMap[sid]
	var resp IDESessionManageResponse
	resp.OK = true
	resp.SessionID = sid

	switch action {
	case "pin":
		entry.Pinned = true
		entry.Archived = false
		entry.UpdatedAt = nowUnix
		resp.Pinned = boolPtr(true)
		resp.Title = entry.CustomTitle
	case "unpin":
		entry.Pinned = false
		entry.UpdatedAt = nowUnix
		resp.Pinned = boolPtr(false)
		resp.Title = entry.CustomTitle
	case "rename":
		entry.CustomTitle = cleanTitle
		entry.Archived = false
		entry.UpdatedAt = nowUnix
		resp.Title = cleanTitle
		if entry.Pinned {
			resp.Pinned = boolPtr(true)
		}
	case "delete":
		entry.Archived = true
		entry.Pinned = false
		entry.UpdatedAt = nowUnix
		resp.Deleted = boolPtr(true)
	}

	wsMap[sid] = entry
	saveErr := s.saveSessionMetaLocked()
	if saveErr == nil {
		s.lastSessionsHash = ""
	}
	s.mu.Unlock()

	if saveErr != nil {
		return IDESessionManageResponse{}, httpError{status: http.StatusInternalServerError, message: "保存会话状态失败"}
	}

	if action == "delete" {
		s.deleteGuestSessionFile(ctx, guestFolder, sid)
	}

	s.triggerSessionPoll()
	return resp, nil
}

const guestDeleteSessionPython = `import json, os, re, sys
from pathlib import Path

payload = json.loads(sys.stdin.read())
sid = str(payload.get("session_id") or "").strip()
workspace = str(payload.get("workspace") or "").strip()
if not re.fullmatch(r"[a-zA-Z0-9_-]{4,128}", sid) or not workspace:
    raise SystemExit(0)

def norm_path(value):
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

def read_jsonl_cwd(path):
    try:
        with path.open("rb") as f:
            head = f.read(65536)
        for line in head.splitlines():
            line = line.strip()
            if not line or b'"cwd"' not in line:
                continue
            row = json.loads(line.decode("utf-8", errors="ignore"))
            if isinstance(row, dict) and isinstance(row.get("cwd"), str) and row["cwd"].strip():
                return norm_path(row["cwd"])
    except (OSError, ValueError):
        pass
    return ""

clean_ws = norm_path(workspace)
encoded_ws = re.sub(r"[^a-zA-Z0-9]", "-", clean_ws)
config_dir = resolve_config_dir(payload.get("config_dir", ""))
projects_dir = config_dir / "projects"

if projects_dir.is_dir() and not projects_dir.is_symlink():
    filename = sid + ".jsonl"
    for project_dir in projects_dir.iterdir():
        if project_dir.is_symlink() or not project_dir.is_dir():
            continue
        candidate = project_dir / filename
        if candidate.is_symlink() or not candidate.is_file():
            continue
        cwd = read_jsonl_cwd(candidate)
        matched = False
        if cwd:
            matched = (cwd == clean_ws or cwd.startswith(clean_ws + "/"))
        elif project_dir.name == encoded_ws:
            matched = True
        if matched:
            try:
                candidate.unlink()
            except OSError:
                pass

hook_dir = Path("/tmp/ladybox-claude-hooks")
if hook_dir.is_dir() and not hook_dir.is_symlink():
    hook_file = hook_dir / (sid + ".json")
    if not hook_file.is_symlink() and hook_file.is_file():
        try:
            hook_file.unlink()
        except OSError:
            pass
`

func (s *Service) deleteGuestSessionFile(ctx context.Context, guestFolder, sessionID string) {
	if s.deps.Guest == nil || guestFolder == "" || !validManageSessionIDRe.MatchString(sessionID) {
		return
	}
	if s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning() {
		return
	}
	raw, err := json.Marshal(map[string]any{
		"session_id": sessionID,
		"workspace":  guestFolder,
	})
	if err != nil {
		return
	}
	b64 := base64.StdEncoding.EncodeToString(raw)
	script := fmt.Sprintf(
		"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
		shellescape.Quote(b64),
		shellescape.Quote(guestDeleteSessionPython),
	)
	delCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _ = s.deps.Guest.GuestQuick(delCtx, script)
}
