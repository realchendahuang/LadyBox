package ide

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type httpError struct {
	status  int
	code    string
	message string
}

func (e httpError) Error() string    { return e.message }
func (e httpError) HTTPStatus() int  { return e.status }
func (e httpError) HTTPCode() string { return e.code }

func (s *Service) dialGuestIDE(ctx context.Context) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.deps.DialGuestIDE != nil {
		return s.deps.DialGuestIDE(ctx)
	}
	if s.deps.Guest == nil {
		return nil, errors.New("工作区命令执行器不可用")
	}
	dialer, ok := s.deps.Guest.(core.GuestTCPDialer)
	if !ok {
		return nil, errors.New("隔离环境网络通道不可用")
	}
	return dialer.DialGuestTCP(ctx, "127.0.0.1:18443")
}

func isValidGuestAuthKey(tok string) bool {
	if len(tok) < 32 || len(tok) > 128 {
		return false
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func (s *Service) readGuestAuthCookie(ctx context.Context) string {
	if s.deps.Guest == nil {
		return ""
	}
	authCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(authCtx, "cat /run/workbench-ide/auth.key 2>/dev/null || true")
	if err != nil {
		return ""
	}
	tok := strings.TrimSpace(string(out))
	if !isValidGuestAuthKey(tok) {
		return ""
	}
	return tok
}

type guestAuthFlight struct {
	done        chan struct{}
	token       string
	invalidated bool
}

var (
	guestAuthFlightMu sync.Mutex
	guestAuthFlights  = make(map[*Service]*guestAuthFlight)
)

func (s *Service) clearGuestAuthCookie() {
	s.mu.Lock()
	s.guestAuthCookie = ""
	s.mu.Unlock()

	guestAuthFlightMu.Lock()
	if f := guestAuthFlights[s]; f != nil {
		f.invalidated = true
		delete(guestAuthFlights, s)
	}
	guestAuthFlightMu.Unlock()
}

func (s *Service) fetchGuestAuthCookieCoalesced(ctx context.Context, stale string) string {
	if ctx.Err() != nil {
		return ""
	}
	for attempt := 0; attempt < 2; attempt++ {
		guestAuthFlightMu.Lock()
		s.mu.Lock()
		cached := s.guestAuthCookie
		s.mu.Unlock()
		if cached != "" && (stale == "" || cached != stale) {
			guestAuthFlightMu.Unlock()
			return cached
		}

		if existing := guestAuthFlights[s]; existing != nil {
			guestAuthFlightMu.Unlock()
			select {
			case <-existing.done:
			case <-ctx.Done():
				return ""
			}
			guestAuthFlightMu.Lock()
			tok := existing.token
			inv := existing.invalidated
			guestAuthFlightMu.Unlock()
			if !inv && tok != "" && (stale == "" || tok != stale) {
				return tok
			}
			if !inv && tok == "" {
				return ""
			}
			// Do not accept a token that the caller already knows is stale; loop to
			// initiate a fresh read against the guest instead.
			continue
		}

		flight := &guestAuthFlight{done: make(chan struct{})}
		guestAuthFlights[s] = flight
		guestAuthFlightMu.Unlock()

		tok, invalidated := s.runGuestAuthFlight(ctx, flight, stale)
		if invalidated {
			continue
		}
		return tok
	}
	return ""
}

func (s *Service) runGuestAuthFlight(ctx context.Context, flight *guestAuthFlight, stale string) (tok string, invalidated bool) {
	fetchCtx := context.WithoutCancel(ctx)
	if s.ctx != nil {
		fetchCtx = s.ctx
	}
	panicked := true
	defer func() {
		guestAuthFlightMu.Lock()
		flight.token = tok
		invalidated = flight.invalidated
		if guestAuthFlights[s] == flight {
			delete(guestAuthFlights, s)
		}
		if !invalidated && !panicked {
			s.mu.Lock()
			if tok != "" {
				s.guestAuthCookie = tok
			} else if stale != "" && s.guestAuthCookie == stale {
				s.guestAuthCookie = ""
			}
			s.mu.Unlock()
		}
		close(flight.done)
		guestAuthFlightMu.Unlock()
	}()
	tok = s.readGuestAuthCookie(fetchCtx)
	panicked = false
	return tok, false
}

func (s *Service) ensureGuestAuthCookie(ctx context.Context) string {
	s.mu.Lock()
	cached := s.guestAuthCookie
	s.mu.Unlock()
	if cached != "" {
		return cached
	}
	return s.fetchGuestAuthCookieCoalesced(ctx, "")
}

func (s *Service) refreshGuestAuthCookie(ctx context.Context, stale string) string {
	s.mu.Lock()
	if s.guestAuthCookie != "" && s.guestAuthCookie != stale {
		current := s.guestAuthCookie
		s.mu.Unlock()
		return current
	}
	s.mu.Unlock()
	return s.fetchGuestAuthCookieCoalesced(ctx, stale)
}

func (s *Service) probeHealthz(ctx context.Context) bool {
	if s.deps.DialGuestIDE == nil && s.deps.Guest == nil {
		return false
	}
	reqCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, s.guestBaseURL()+"/healthz", nil)
	if err != nil {
		return false
	}
	resp, err := s.guestHTTPClient(2 * time.Second).Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (s *Service) readGuestToolVersions(ctx context.Context) (installed bool, codeVer string, extVer string) {
	if s.deps.Guest == nil {
		return false, "", ""
	}
	const script = `if command -v code-server >/dev/null 2>&1; then
  printf 'INSTALLED=1\n'
  printf 'CODE_SERVER=%s\n' "$(code-server --version 2>/dev/null | head -n 1 || true)"
  ext_dir="${HOME}/.local/share/code-server/extensions"
  ver="$(code-server --user-data-dir "${HOME}/.local/share/code-server" --extensions-dir "$ext_dir" --list-extensions --show-versions 2>/dev/null | awk -F@ '/^anthropic\.claude-code@/{print $2; exit}')"
  printf 'CLAUDE_EXT=%s\n' "$ver"
else
  printf 'INSTALLED=0\n'
fi`
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(probeCtx, script)
	if err != nil {
		return false, "", ""
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		switch {
		case line == "INSTALLED=1":
			installed = true
		case strings.HasPrefix(line, "CODE_SERVER="):
			codeVer = strings.TrimSpace(strings.TrimPrefix(line, "CODE_SERVER="))
		case strings.HasPrefix(line, "CLAUDE_EXT="):
			extVer = strings.TrimSpace(strings.TrimPrefix(line, "CLAUDE_EXT="))
		}
	}
	return installed, codeVer, extVer
}

func (s *Service) probeGuestIDE(ctx context.Context) (available bool, running bool, codeVer string, extVer string) {
	if s.deps.DesktopEntry {
		return false, false, "", ""
	}
	running = s.probeHealthz(ctx)
	s.mu.Lock()
	cached := s.probeCache
	fresh := !cached.at.IsZero() && s.now().Sub(cached.at) < probeCacheTTL
	s.mu.Unlock()

	if running {
		if fresh && cached.available && (cached.codeVer != "" || s.deps.Guest == nil) {
			return true, true, cached.codeVer, cached.extVer
		}
		if s.deps.Guest == nil {
			return true, true, cached.codeVer, cached.extVer
		}
		_, cv, ev := s.readGuestToolVersions(ctx)
		s.mu.Lock()
		s.probeCache = probeCacheEntry{at: s.now(), available: true, running: true, codeVer: cv, extVer: ev}
		s.mu.Unlock()
		return true, true, cv, ev
	}

	if fresh {
		return cached.available, false, cached.codeVer, cached.extVer
	}
	if s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning() {
		return false, false, "", ""
	}
	if s.deps.Guest == nil {
		return false, false, "", ""
	}
	installed, cv, ev := s.readGuestToolVersions(ctx)
	s.mu.Lock()
	s.probeCache = probeCacheEntry{at: s.now(), available: installed, running: false, codeVer: cv, extVer: ev}
	s.mu.Unlock()
	return installed, false, cv, ev
}

func (s *Service) ensureGuestIDERunning(ctx context.Context) error {
	if s.deps.Providers != nil && s.deps.Providers.ActiveProvider().Active {
		// In custom provider mode, automatically restore the host reverse proxy bridge
		// and SSH reverse tunnel (e.g. after VM restart) instead of enforcing official
		// subscription exit-node bindings.
		if err := s.deps.Providers.EnsureActiveBridge(ctx); err != nil {
			s.logger.Warn("ensure active provider bridge before IDE start failed", "err", err)
			return httpError{status: http.StatusBadGateway, message: "自定义供应商桥接尚未就绪，请稍后重试或检查供应商配置"}
		}
	} else if s.deps.Accounts != nil {
		// Always verify the active IDE account's explicit exit-node binding before
		// allowing ws-ide to serve or lazily restart on a potentially mismatched exit IP.
		s.mu.Lock()
		activeID := strings.TrimSpace(s.state.ActiveAccountID)
		s.mu.Unlock()
		if activeID == "" {
			activeID = "default"
		}
		if _, bindErr := s.deps.Accounts.ResolveActiveGuestAccount(activeID); bindErr != nil {
			_ = s.StopIfAccountMismatched(ctx)
			return httpError{status: http.StatusConflict, message: bindErr.Error()}
		}
	}
	if s.probeHealthz(ctx) {
		return nil
	}
	avail, _, _, _ := s.probeGuestIDE(ctx)
	if !avail {
		return httpError{status: http.StatusServiceUnavailable, message: "当前虚拟环境尚未安装 code-server 或 Claude 扩展"}
	}
	if s.deps.Guest != nil {
		s.clearGuestAuthCookie()
		startCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, _ = s.deps.Guest.GuestQuick(startCtx, "sudo systemctl start ws-ide >/dev/null 2>&1 || true")
		cancel()
	}
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		if s.probeHealthz(ctx) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
	return httpError{status: http.StatusServiceUnavailable, message: "code-server 服务尚未就绪，请稍后重试"}
}

type authorizedProjectEntry struct {
	Workspace    string
	Name         string
	GuestFolder  string
	GuestFolders []string
}

func (s *Service) authorizedProjectEntries() ([]authorizedProjectEntry, error) {
	if s.deps.Projects == nil {
		return nil, httpError{status: http.StatusServiceUnavailable, message: "项目服务不可用"}
	}
	groups, err := s.deps.Projects.ProjectGroups()
	if err == nil && len(groups) > 0 {
		out := make([]authorizedProjectEntry, 0, len(groups))
		for _, g := range groups {
			guestFolders := make([]string, 0, len(g.Folders))
			for _, f := range g.Folders {
				if gf := s.deps.Projects.CLIWorkspace(f); gf != "" {
					guestFolders = append(guestFolders, gf)
				}
			}
			primaryGuest := s.deps.Projects.CLIWorkspace(g.Workspace)
			if len(guestFolders) == 0 && primaryGuest != "" {
				guestFolders = []string{primaryGuest}
			}
			name := strings.TrimSpace(g.Name)
			if name == "" {
				name = filepath.Base(g.Workspace)
			}
			out = append(out, authorizedProjectEntry{
				Workspace:    g.Workspace,
				Name:         name,
				GuestFolder:  primaryGuest,
				GuestFolders: guestFolders,
			})
		}
		return out, nil
	}
	paths, pathErr := s.deps.Projects.ProjectPaths()
	if pathErr != nil {
		return nil, pathErr
	}
	out := make([]authorizedProjectEntry, 0, len(paths))
	for _, p := range paths {
		gf := s.deps.Projects.CLIWorkspace(p)
		out = append(out, authorizedProjectEntry{
			Workspace:    p,
			Name:         filepath.Base(p),
			GuestFolder:  gf,
			GuestFolders: []string{gf},
		})
	}
	return out, nil
}

func (s *Service) resolveAuthorizedProject(requested string) (workspace string, guestFolder string, err error) {
	if s.deps.Projects == nil {
		return "", "", httpError{status: http.StatusServiceUnavailable, message: "项目服务不可用"}
	}
	paths, err := s.deps.Projects.ProjectPaths()
	if err != nil {
		return "", "", err
	}
	candidate := strings.TrimSpace(requested)
	if candidate == "" {
		s.mu.Lock()
		savedActive := s.state.ActiveProject
		s.mu.Unlock()
		switch {
		case savedActive != "" && slices.Contains(paths, savedActive):
			candidate = savedActive
		case s.deps.Guest != nil && s.deps.Guest.Workspace() != "" && slices.Contains(paths, s.deps.Guest.Workspace()):
			candidate = s.deps.Guest.Workspace()
		case len(paths) > 0:
			candidate = paths[0]
		default:
			return "", "", httpError{status: http.StatusBadRequest, message: "请先打开或授权至少一个项目文件夹"}
		}
	}
	if !slices.Contains(paths, candidate) {
		return "", "", httpError{status: http.StatusForbidden, message: "仅允许访问已通过工作台授权的项目目录"}
	}
	resolved, wsErr := s.deps.Projects.ProjectWorkspace(candidate)
	if wsErr != nil {
		return "", "", httpError{status: http.StatusForbidden, message: wsErr.Error()}
	}
	gf := s.deps.Projects.CLIWorkspace(resolved)
	if gf == "" {
		return "", "", httpError{status: http.StatusBadRequest, message: "无法解析项目在隔离环境内的挂载路径"}
	}
	return resolved, gf, nil
}

func runPythonStdinScript(installedPath, inlineScript string, payload any) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	b64 := base64.StdEncoding.EncodeToString(raw)
	return fmt.Sprintf(
		"if [ -x %s ]; then\n  printf '%%s' %s | base64 -d | /usr/bin/python3 -I %s\nelse\n  printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s\nfi",
		shellescape.Quote(installedPath),
		shellescape.Quote(b64),
		shellescape.Quote(installedPath),
		shellescape.Quote(b64),
		shellescape.Quote(inlineScript),
	), nil
}

type rawGuestSessionEntry struct {
	ID                string  `json:"id"`
	Title             string  `json:"title"`
	CustomTitle       string  `json:"custom_title,omitempty"`
	Workspace         string  `json:"workspace"`
	GuestFolder       string  `json:"guest_workspace"`
	UpdatedAt         float64 `json:"updated_at"`
	SizeBytes         int64   `json:"size_bytes"`
	Running           bool    `json:"running"`
	Active            bool    `json:"active"`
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

type rawGuestSessionsReply struct {
	ConfigDir string                 `json:"config_dir"`
	Sessions  []rawGuestSessionEntry `json:"sessions"`
}

func (s *Service) scanGuestSessions(ctx context.Context) (IDEProjectsSessionsResponse, error) {
	entries, err := s.authorizedProjectEntries()
	if err != nil {
		return IDEProjectsSessionsResponse{}, err
	}

	s.mu.Lock()
	activeProject := s.state.ActiveProject
	s.mu.Unlock()
	if activeProject == "" && len(entries) > 0 {
		activeProject = entries[0].Workspace
	}

	now := s.now()
	result := IDEProjectsSessionsResponse{
		Projects:      make([]IDEProjectSessions, 0, len(entries)),
		ActiveProject: activeProject,
		UpdatedAt:     now.UTC().Format(time.RFC3339),
	}

	rootSet := make(map[string]struct{})
	workspaces := make([]string, 0)
	for _, entry := range entries {
		for _, gf := range entry.GuestFolders {
			if gf == "" {
				continue
			}
			if _, ok := rootSet[gf]; !ok {
				rootSet[gf] = struct{}{}
				workspaces = append(workspaces, gf)
			}
		}
	}

	var scanned []rawGuestSessionEntry
	var configDir string
	if s.deps.Guest != nil && len(workspaces) > 0 && (s.deps.Runtime == nil || s.deps.Runtime.IsVMRunning()) {
		usedRPC := false
		if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
			scanCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			var parsed rawGuestSessionsReply
			err := rpc.CallGuestRPC(scanCtx, "ide.sessions", map[string]any{
				"workspaces":      workspaces,
				"max_per_project": 25,
			}, &parsed)
			cancel()
			if err == nil {
				configDir = parsed.ConfigDir
				scanned = parsed.Sessions
				usedRPC = true
			}
		}
		if !usedRPC {
			script, buildErr := runPythonStdinScript("/usr/local/lib/ws-ide-sessions.py", cage.IDESessionsScript(), map[string]any{
				"workspaces":      workspaces,
				"max_per_project": 25,
			})
			if buildErr == nil {
				scanCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
				out, guestErr := s.deps.Guest.GuestQuick(scanCtx, script)
				cancel()
				if guestErr != nil {
					result.Error = guestErr.Error()
				} else {
					var parsed rawGuestSessionsReply
					if jsonErr := json.Unmarshal(bytes.TrimSpace(out), &parsed); jsonErr == nil {
						configDir = parsed.ConfigDir
						scanned = parsed.Sessions
					} else {
						result.Error = "隔离环境对话索引返回格式无效"
					}
				}
			}
		}
		if len(scanned) > 0 {
			s.inspectGuestSessionActivities(ctx, configDir, scanned)
		}
	}

	for _, entry := range entries {
		ps := IDEProjectSessions{
			Workspace:   entry.Workspace,
			Name:        entry.Name,
			GuestFolder: entry.GuestFolder,
			Sessions:    []IDESessionSummary{},
		}
		for _, sess := range scanned {
			if slices.Contains(entry.GuestFolders, sess.Workspace) {
				activity, activitySummary := deriveSessionActivity(sess, now)
				ps.Sessions = append(ps.Sessions, IDESessionSummary{
					ID:              sess.ID,
					Title:           sess.Title,
					UpdatedAt:       int64(sess.UpdatedAt),
					Running:         sess.Running || activity == ActivityRunning,
					Active:          sess.Active || activity == ActivityWaitingPermission,
					SizeBytes:       sess.SizeBytes,
					Model:           sess.Model,
					Activity:        activity,
					ActivitySummary: activitySummary,
					CustomTitle:     sess.CustomTitle,
				})
			}
		}
		ps.Sessions = s.applySessionMetaAndSort(entry.Workspace, ps.Sessions)
		result.Projects = append(result.Projects, ps)
	}
	return result, nil
}

func isAllowedRPCMethod(method string) bool {
	switch method {
	case "ping", "openSession", "newSession", "setLayoutMode", "toggleTerminal", "newTerminal", "syncTheme", "getActiveContext":
		return true
	default:
		return false
	}
}

func (s *Service) sendCompanionRPC(ctx context.Context, project string, method string, params map[string]any) (json.RawMessage, error) {
	if !isAllowedRPCMethod(method) {
		return nil, httpError{status: http.StatusBadRequest, message: "不支持的 IDE 控制命令"}
	}
	var guestFolder string
	if project != "" {
		ws, gf, err := s.resolveAuthorizedProject(project)
		if err != nil {
			return nil, err
		}
		guestFolder = gf
		s.setActiveProject(ws)
	} else if ws, gf, err := s.resolveAuthorizedProject(""); err == nil {
		guestFolder = gf
		_ = ws
	}

	if s.deps.Guest == nil {
		return nil, httpError{status: http.StatusServiceUnavailable, message: "工作区命令执行器不可用"}
	}
	if err := s.ensureGuestIDERunning(ctx); err != nil {
		return nil, err
	}

	var out []byte
	var err error
	rpcUsed := false
	if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
		rpcCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		var rawReply json.RawMessage
		rpcErr := rpc.CallGuestRPC(rpcCtx, "ide.rpc", map[string]any{
			"folder": guestFolder,
			"method": method,
			"params": params,
		}, &rawReply)
		cancel()
		if rpcErr == nil && len(rawReply) > 0 {
			out = rawReply
			rpcUsed = true
		}
	}
	if !rpcUsed {
		script, buildErr := runPythonStdinScript("/usr/local/bin/ws-ide-rpc", cage.IDERPCScript(), map[string]any{
			"folder": guestFolder,
			"method": method,
			"params": params,
		})
		if buildErr != nil {
			return nil, buildErr
		}
		rpcCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		out, err = s.deps.Guest.GuestQuick(rpcCtx, script)
		if err != nil {
			s.logger.Warn("companion rpc via ssh failed", "method", method, "err", err)
			return nil, httpError{status: http.StatusBadGateway, message: "无法连接到隔离环境 Claude 面板扩展，请稍后重试"}
		}
	}
	var reply struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result,omitempty"`
		Error  string          `json:"error,omitempty"`
	}
	if json.Unmarshal(bytes.TrimSpace(out), &reply) != nil {
		return nil, httpError{status: http.StatusBadGateway, message: "隔离环境扩展返回格式无效"}
	}
	if !reply.OK {
		msg := reply.Error
		if msg == "" {
			msg = "隔离环境扩展命令执行失败"
		}
		switch {
		case msg == "folder_socket_not_ready":
			return nil, httpError{status: http.StatusBadGateway, code: "folder_socket_not_ready", message: "当前项目的 Claude 面板扩展正在连接，请稍后重试"}
		case msg == "ide_not_connected":
			return nil, httpError{status: http.StatusBadGateway, code: "ide_not_connected", message: "隔离环境 Claude 面板扩展尚未就绪，请稍后重试"}
		case strings.HasPrefix(msg, "ide_socket_error"):
			return nil, httpError{status: http.StatusBadGateway, code: "ide_socket_error", message: "无法连接到隔离环境 Claude 面板扩展，请稍后重试"}
		case msg == "claude_extension_unavailable":
			return nil, httpError{status: http.StatusBadGateway, code: "claude_extension_unavailable", message: "隔离环境 Claude Code 扩展不可用，请稍后重试"}
		}
		return nil, httpError{status: http.StatusBadGateway, message: msg}
	}
	return reply.Result, nil
}

const guestTrustProjectPython = `import json, os, sys, tempfile
from pathlib import Path

payload = json.loads(sys.stdin.read())
home = Path.home()
dirs = [str(d) for d in (payload.get("dirs") or []) if isinstance(d, str) and d.strip()]
targets = [str(t) for t in (payload.get("targets") or []) if isinstance(t, str) and t.strip()]
if not dirs or not targets:
    raise SystemExit(0)

candidates = []
for raw in dirs:
    norm = os.path.normpath(raw.strip())
    if norm.startswith("/") and norm not in candidates:
        candidates.append(norm)
    try:
        real = os.path.realpath(raw.strip())
        if real.startswith("/") and real not in candidates:
            candidates.append(real)
    except OSError:
        pass

if not candidates:
    raise SystemExit(0)

def load_json(path):
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.parent != home:
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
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
    target = home / rel
    cjson = load_json(target)
    projects = cjson.get("projects")
    if not isinstance(projects, dict):
        projects = {}
        cjson["projects"] = projects
    changed = False
    for d in candidates:
        entry = projects.get(d)
        if not isinstance(entry, dict):
            entry = {}
            projects[d] = entry
            changed = True
        if entry.get("hasTrustDialogAccepted") is not True:
            entry["hasTrustDialogAccepted"] = True
            changed = True
    if changed:
        write_atomic(target, cjson)
`

func (s *Service) activeClaudeJSONTargets() (sourceKey string, targets []string) {
	if s.deps.Providers != nil {
		if prov := s.deps.Providers.ActiveProvider(); prov.Active && strings.TrimSpace(prov.GuestConfigDir) != "" {
			rel := filepath.ToSlash(filepath.Join(strings.TrimPrefix(prov.GuestConfigDir, "/"), ".claude.json"))
			return "provider:" + prov.ID, []string{rel}
		}
	}
	accountID := s.ActiveAccountID()
	if accountID != "" && accountID != "default" && core.ValidClaudeGuestID(accountID) {
		base := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", accountID))
		return "account:" + accountID, []string{base + "/home/.claude.json", base + "/config/.claude.json"}
	}
	return "account:default", []string{".claude.json"}
}

// ensureGuestProjectTrusted pre-trusts guestFolder (and its realpath) in the active
// Claude account/provider .claude.json so Claude Code never displays the Review trust banner
// for workbench-authorized directories (including hotplugged projects).
func (s *Service) ensureGuestProjectTrusted(ctx context.Context, guestFolder string) {
	folder := strings.TrimSpace(guestFolder)
	if folder == "" || s.deps.Guest == nil {
		return
	}
	sourceKey, targets := s.activeClaudeJSONTargets()
	cacheKey := sourceKey + ":" + folder

	s.mu.Lock()
	if s.trustedProjects[cacheKey] {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	raw, err := json.Marshal(map[string]any{
		"dirs":    []string{folder},
		"targets": targets,
	})
	if err != nil {
		return
	}
	b64 := base64.StdEncoding.EncodeToString(raw)
	script := fmt.Sprintf(
		"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
		shellescape.Quote(b64),
		shellescape.Quote(guestTrustProjectPython),
	)
	trustCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestQuick(trustCtx, script); err != nil {
		return
	}

	s.mu.Lock()
	if s.trustedProjects == nil {
		s.trustedProjects = make(map[string]bool)
	}
	s.trustedProjects[cacheKey] = true
	s.mu.Unlock()
}

// SwitchAccount updates the active guest code-server Claude account and restarts ws-ide.
func (s *Service) SwitchAccount(ctx context.Context, requestedID string) error {
	return s.switchGuestAccount(ctx, requestedID)
}

func (s *Service) switchGuestAccount(ctx context.Context, requestedID string) error {
	accountID := strings.TrimSpace(requestedID)
	if accountID == "" {
		accountID = "default"
	}
	if !core.ValidClaudeGuestID(accountID) {
		return httpError{status: http.StatusBadRequest, message: "Claude 账号标识无效"}
	}
	if s.deps.Accounts != nil {
		guestID, err := s.deps.Accounts.ResolveActiveGuestAccount(accountID)
		if err != nil {
			if errors.Is(err, core.ErrClaudeAccountNotFound) {
				return httpError{status: http.StatusNotFound, message: err.Error()}
			}
			return httpError{status: http.StatusConflict, message: err.Error()}
		}
		accountID = guestID
	}
	if s.deps.Guest == nil {
		return httpError{status: http.StatusServiceUnavailable, message: "工作区命令执行器不可用"}
	}

	if s.deps.Providers != nil && s.deps.Providers.ActiveProvider().Active {
		if err := s.deps.Providers.DeactivateForAccountSwitch(ctx); err != nil {
			s.logger.Warn("deactivate provider for account switch failed", "err", err)
			return httpError{status: http.StatusInternalServerError, message: "停用当前自定义供应商失败，请重试"}
		}
	}

	var script string
	if accountID == "default" {
		script = "sudo rm -f /etc/workbench/ide-account.env && if sudo systemctl is-active --quiet ws-ide; then sudo systemctl restart ws-ide; fi"
	} else {
		accountBase := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", accountID))
		configSubdir := filepath.ToSlash(filepath.Join(accountBase, "config"))
		gitConfigSub := filepath.ToSlash(filepath.Join(accountBase, "gitconfig"))
		script = buildAtomicAccountEnvScript(configSubdir, gitConfigSub, accountID, "sudo systemctl restart ws-ide")
	}

	// Clear cached guest auth cookie BEFORE restarting ws-ide so concurrent requests
	// do not keep reusing the pre-restart key during/after rotation.
	s.clearGuestAuthCookie()

	switchCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestControl(switchCtx, script, "ide"); err != nil {
		s.logger.Warn("switch guest IDE Claude account failed", "account_id", accountID, "err", err)
		return httpError{status: http.StatusBadGateway, message: "切换 IDE Claude 账号失败，请确认隔离环境运行正常后重试"}
	}

	s.WaitForHealthz(ctx, 6*time.Second)

	s.clearGuestAuthCookie()
	s.mu.Lock()
	s.state.ActiveAccountID = accountID
	s.lastSessionsHash = ""
	s.probeCache = probeCacheEntry{}
	clear(s.trustedProjects)
	clear(s.hooksConfigured)
	_ = s.savePersistedStateLocked()
	s.mu.Unlock()

	s.publishStatus(ctx)
	return nil
}

// RestoreAccountEnv restores the guest /etc/workbench/ide-account.env file for the
// persisted official subscription account after leaving custom provider mode.
func (s *Service) RestoreAccountEnv(ctx context.Context) error {
	accountID := s.ActiveAccountID()
	if !core.ValidClaudeGuestID(accountID) {
		accountID = "default"
	}
	if s.deps.Accounts != nil {
		if guestID, err := s.deps.Accounts.ResolveActiveGuestAccount(accountID); err == nil {
			accountID = guestID
		} else {
			// Fall back to default only after verifying default's own exit-node binding.
			var defErr error
			if accountID == "default" {
				defErr = err
			} else {
				var defID string
				defID, defErr = s.deps.Accounts.ResolveActiveGuestAccount("default")
				if defErr == nil {
					accountID = defID
				}
			}
			if defErr != nil {
				s.clearGuestAuthCookie()
				if s.deps.Guest != nil {
					stopCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
					_, _ = s.deps.Guest.GuestControl(stopCtx, "sudo rm -f /etc/workbench/ide-account.env && sudo systemctl stop ws-ide >/dev/null 2>&1 || true", "ide")
					cancel()
				}
				s.clearGuestAuthCookie()
				s.mu.Lock()
				s.lastSessionsHash = ""
				s.probeCache = probeCacheEntry{}
				clear(s.trustedProjects)
				clear(s.hooksConfigured)
				s.mu.Unlock()
				s.publishStatus(ctx)
				return httpError{status: http.StatusConflict, message: defErr.Error()}
			}
		}
	}
	if s.deps.Guest == nil {
		s.InvalidateStateAfterProviderChange(ctx)
		return nil
	}

	var script string
	if accountID == "default" {
		script = "sudo rm -f /etc/workbench/ide-account.env && if sudo systemctl is-active --quiet ws-ide; then sudo systemctl restart ws-ide && printf 'IDE_RESTARTED=1\\n'; fi"
	} else {
		accountBase := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", accountID))
		configSubdir := filepath.ToSlash(filepath.Join(accountBase, "config"))
		gitConfigSub := filepath.ToSlash(filepath.Join(accountBase, "gitconfig"))
		script = buildAtomicAccountEnvScript(
			configSubdir,
			gitConfigSub,
			accountID,
			"if sudo systemctl is-active --quiet ws-ide; then sudo systemctl restart ws-ide && printf 'IDE_RESTARTED=1\\n'; fi",
		)
	}

	// Clear cached guest auth cookie BEFORE restarting ws-ide.
	s.clearGuestAuthCookie()

	restoreCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestControl(restoreCtx, script, "ide")
	if err != nil {
		return err
	}
	if strings.Contains(string(out), "IDE_RESTARTED=1") {
		s.WaitForHealthz(ctx, 6*time.Second)
	}

	s.clearGuestAuthCookie()
	s.mu.Lock()
	s.state.ActiveAccountID = accountID
	s.lastSessionsHash = ""
	s.probeCache = probeCacheEntry{}
	clear(s.trustedProjects)
	clear(s.hooksConfigured)
	_ = s.savePersistedStateLocked()
	s.mu.Unlock()

	s.publishStatus(ctx)
	return nil
}

// StopIfAccountMismatched stops guest code-server when the active IDE Claude
// account is bound to a different exit node than the currently selected proxy.
// This prevents background extension token refreshes from crossing exit IPs.
func (s *Service) StopIfAccountMismatched(ctx context.Context) bool {
	if s == nil || s.deps.Accounts == nil || s.deps.Guest == nil {
		return false
	}
	if s.deps.Providers != nil && s.deps.Providers.ActiveProvider().Active {
		return false
	}
	s.mu.Lock()
	activeAccount := s.state.ActiveAccountID
	s.mu.Unlock()
	if activeAccount == "" {
		activeAccount = "default"
	}
	if _, bindErr := s.deps.Accounts.ResolveActiveGuestAccount(activeAccount); bindErr == nil {
		return false
	}
	s.clearGuestAuthCookie()
	stopCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _ = s.deps.Guest.GuestControl(stopCtx, "sudo systemctl stop ws-ide >/dev/null 2>&1 || true", "ide")
	s.clearGuestAuthCookie()
	s.mu.Lock()
	s.probeCache = probeCacheEntry{}
	s.mu.Unlock()
	s.publishStatus(ctx)
	return true
}

func buildAtomicAccountEnvScript(configSubdir, gitConfigSub, accountID, postInstallCmd string) string {
	return fmt.Sprintf(
		"set -euo pipefail\ndir=\"$HOME/%s\"\ngitcfg=\"$HOME/%s\"\ninstall -d -m 700 \"$dir\"\nif [ ! -f \"$gitcfg\" ]; then (umask 077; : > \"$gitcfg\"); fi\ntmp=\"$(mktemp)\"\nstage=\"\"\ntrap 'rm -f \"$tmp\"; if [ -n \"$stage\" ]; then sudo rm -f \"$stage\" </dev/null 2>/dev/null || true; fi' EXIT\nprintf 'IDE_ACCOUNT_ID=%%s\\nCLAUDE_CONFIG_DIR=%%s\\nGIT_CONFIG_GLOBAL=%%s\\n' %s \"$dir\" \"$gitcfg\" > \"$tmp\"\nsudo install -d -m 755 /etc/workbench </dev/null\nstage=\"$(sudo mktemp /etc/workbench/.ide-account.env.XXXXXX </dev/null)\"\nsudo cp -- \"$tmp\" \"$stage\" </dev/null\nsudo chown \"root:$(id -g)\" \"$stage\" </dev/null\nsudo chmod 0640 \"$stage\" </dev/null\nsudo mv -f -- \"$stage\" /etc/workbench/ide-account.env </dev/null\nstage=\"\"\n%s\n",
		configSubdir,
		gitConfigSub,
		shellescape.Quote(accountID),
		postInstallCmd,
	)
}

const guestSyncThemePython = `import json, os, re, sys, tempfile
from pathlib import Path

payload = json.loads(sys.stdin.read())
variant = "light" if payload.get("variant") == "light" else "dark"
color_theme = str(payload.get("color_theme") or ("Default Light Modern" if variant == "light" else "Default Dark Modern")).strip()
raw_colors = payload.get("colors") or {}
raw_typo = payload.get("typography") or {}
hex_re = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")

def clean_hex(val):
    if not isinstance(val, str):
        return ""
    s = val.strip()
    return s if hex_re.match(s) else ""

def clean_font_size(val, lo, hi):
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    n = int(round(val))
    return n if lo <= n <= hi else None

def clean_font_family(val):
    if not isinstance(val, str):
        return None
    s = val.strip()
    if len(s) > 200 or any(ch in s for ch in ";{}<>\\()\r\n"):
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f or (0x80 <= ord(ch) <= 0x9f) for ch in s):
        return None
    if s.count('"') % 2 != 0 or s.count("'") % 2 != 0:
        return None
    return s

surface = clean_hex(raw_colors.get("surface") or raw_colors.get("paper"))
chrome = clean_hex(raw_colors.get("chrome") or raw_colors.get("sidebar"))
border = clean_hex(raw_colors.get("border") or raw_colors.get("line"))
accent = clean_hex(raw_colors.get("accent"))

surface_keys = (
    "editor.background",
    "editorPane.background",
    "tab.activeBackground",
    "panel.background",
    "terminal.background",
    "breadcrumb.background",
)
header_keys = (
    "editorGroupHeader.tabsBackground",
    "editorGroupHeader.noTabsBackground",
)
chrome_keys = (
    "sideBar.background",
    "sideBarSectionHeader.background",
    "activityBar.background",
    "statusBar.background",
    "titleBar.activeBackground",
    "titleBar.inactiveBackground",
    "tab.inactiveBackground",
)
border_keys = (
    "editorGroup.border",
    "sideBar.border",
    "activityBar.border",
    "panel.border",
    "statusBar.border",
    "titleBar.border",
    "tab.border",
    "editorGroupHeader.tabsBorder",
)
accent_keys = (
    "focusBorder",
    "button.background",
    "tab.activeBorderTop",
    "activityBarBadge.background",
    "progressBar.background",
    "textLink.foreground",
    "textLink.activeForeground",
)
managed_keys = surface_keys + header_keys + chrome_keys + border_keys + accent_keys

custom = {}
if surface:
    for k in surface_keys:
        custom[k] = surface
    for k in header_keys:
        custom[k] = chrome or surface
if chrome:
    for k in chrome_keys + header_keys:
        custom[k] = chrome
if border:
    for k in border_keys:
        custom[k] = border
if accent:
    for k in accent_keys:
        custom[k] = accent

def load_json(path):
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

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

home = Path.home()
settings_path = home / ".local/share/code-server/User/settings.json"
cfg = load_json(settings_path)
changed = False
if cfg.get("window.autoDetectColorScheme") is not False:
    cfg["window.autoDetectColorScheme"] = False
    changed = True
if cfg.get("workbench.colorTheme") != color_theme:
    cfg["workbench.colorTheme"] = color_theme
    changed = True
existing = cfg.get("workbench.colorCustomizations")
has_existing_dict = isinstance(existing, dict)
merged = dict(existing) if has_existing_dict else {}
for k in managed_keys:
    if k in custom:
        if merged.get(k) != custom[k]:
            merged[k] = custom[k]
            changed = True
    elif k in merged:
        merged.pop(k, None)
        changed = True
if merged:
    if not has_existing_dict or cfg.get("workbench.colorCustomizations") != merged:
        cfg["workbench.colorCustomizations"] = merged
        changed = True
elif "workbench.colorCustomizations" in cfg:
    cfg.pop("workbench.colorCustomizations", None)
    changed = True

if isinstance(raw_typo, dict):
    code_size = clean_font_size(raw_typo.get("codeFontSize"), 10, 24)
    if code_size is not None:
        for k in ("editor.fontSize", "terminal.integrated.fontSize"):
            if cfg.get(k) != code_size:
                cfg[k] = code_size
                changed = True
    claude_size = clean_font_size(raw_typo.get("claudeFontSize"), 12, 22)
    if claude_size is not None:
        for k in ("chat.editor.fontSize", "markdown.preview.fontSize"):
            if cfg.get(k) != claude_size:
                cfg[k] = claude_size
                changed = True
    if "codeFontFamily" in raw_typo:
        code_font = clean_font_family(raw_typo.get("codeFontFamily"))
        if code_font is not None:
            for k in ("editor.fontFamily", "terminal.integrated.fontFamily"):
                if code_font:
                    if cfg.get(k) != code_font:
                        cfg[k] = code_font
                        changed = True
                elif k in cfg:
                    cfg.pop(k, None)
                    changed = True
    if "claudeFontFamily" in raw_typo:
        claude_font = clean_font_family(raw_typo.get("claudeFontFamily"))
        if claude_font is not None:
            if claude_font:
                if cfg.get("markdown.preview.fontFamily") != claude_font:
                    cfg["markdown.preview.fontFamily"] = claude_font
                    changed = True
            elif "markdown.preview.fontFamily" in cfg:
                cfg.pop("markdown.preview.fontFamily", None)
                changed = True

if changed or not settings_path.is_file():
    write_atomic(settings_path, cfg)
`

type persistedAppearanceTheme struct {
	Preset  string            `json:"preset"`
	Accent  string            `json:"accent"`
	Surface string            `json:"surface"`
	Colors  map[string]string `json:"colors"`
	Fonts   struct {
		UI     string `json:"ui"`
		Code   string `json:"code"`
		Claude string `json:"claude"`
	} `json:"fonts"`
}

type persistedAppearanceFile struct {
	Mode           string                   `json:"mode"`
	DhAccent       string                   `json:"dhAccent"`
	UIFontSize     int                      `json:"uiFontSize"`
	CodeFontSize   int                      `json:"codeFontSize"`
	ClaudeFontSize int                      `json:"claudeFontSize"`
	Light          persistedAppearanceTheme `json:"lightTheme"`
	Dark           persistedAppearanceTheme `json:"darkTheme"`
}

type ideTypography struct {
	CodeFontSize     int    `json:"codeFontSize,omitempty"`
	CodeFontFamily   string `json:"codeFontFamily"`
	ClaudeFontSize   int    `json:"claudeFontSize,omitempty"`
	ClaudeFontFamily string `json:"claudeFontFamily"`
}

func sanitizeIDEFontFamily(raw string) string {
	font := strings.TrimSpace(raw)
	if font == "" || utf8.RuneCountInString(font) > 200 {
		return ""
	}
	if strings.ContainsAny(font, ";{}<>\\()\r\n") {
		return ""
	}
	doubleQuotes, singleQuotes := 0, 0
	for _, r := range font {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return ""
		}
		if r == '"' {
			doubleQuotes++
		} else if r == '\'' {
			singleQuotes++
		}
	}
	if doubleQuotes%2 != 0 || singleQuotes%2 != 0 {
		return ""
	}
	return font
}

type savedIDEAccentPair struct {
	light string
	dark  string
}

var savedIDEAccentPalettes = map[string]savedIDEAccentPair{
	// Tone UI v1.2.1 accents (Claude Orange default; keep in sync with ui/src/appearance-state.ts TONE_ACCENT_PALETTES).
	"terracotta": {light: "#ba5b3c", dark: "#d27f65"},
	"cobalt":     {light: "#006fca", dark: "#0068c0"},
	"forest":     {light: "#1a7e64", dark: "#17785e"},
	"indigo":     {light: "#5b5bd6", dark: "#5858d2"},
	"crimson":    {light: "#ce2d32", dark: "#c6292e"},
	"obsidian":   {light: "#171615", dark: "#f5f4f2"},
	// Legacy persisted dhAccent compatibility.
	"blue":    {light: "#0b7fff", dark: "#4099ff"},
	"emerald": {light: "#10b981", dark: "#34d399"},
	"violet":  {light: "#7c3aed", dark: "#a78bfa"},
	"amber":   {light: "#d97706", dark: "#fbbf24"},
	"rose":    {light: "#e11d48", dark: "#fb7185"},
	"mono":    {light: "#09090b", dark: "#fafafa"},
}

func isDefaultCodexSavedAccent(variant, accent string) bool {
	if accent == "" {
		return true
	}
	if variant == "light" {
		return strings.EqualFold(accent, "#ba5b3c") || strings.EqualFold(accent, "#1a1a17") || strings.EqualFold(accent, "#cc3a1d") || strings.EqualFold(accent, "#0b7fff")
	}
	return strings.EqualFold(accent, "#d27f65") || strings.EqualFold(accent, "#eeeeec") || strings.EqualFold(accent, "#f0f0ec") || strings.EqualFold(accent, "#c43519") || strings.EqualFold(accent, "#4099ff")
}

func resolveSavedIDEAccent(preset, dhAccent, variant, fallback string) string {
	if preset == "codex" && dhAccent != "" && isDefaultCodexSavedAccent(variant, fallback) {
		if pair, ok := savedIDEAccentPalettes[dhAccent]; ok {
			if variant == "light" {
				return pair.light
			}
			return pair.dark
		}
	}
	return fallback
}

func (s *Service) readPersistedAppearance() (persistedAppearanceFile, bool) {
	prof := s.profile()
	var saved persistedAppearanceFile
	if prof == "" {
		return saved, false
	}
	raw, err := os.ReadFile(filepath.Join(prof, "appearance.json"))
	if err != nil {
		return saved, false
	}
	if json.Unmarshal(raw, &saved) != nil {
		return saved, false
	}
	return saved, true
}

func (s *Service) resolveSavedAppearanceTypography(variantOverride string) ideTypography {
	typo := ideTypography{
		CodeFontSize:   12,
		ClaudeFontSize: 14,
	}
	saved, ok := s.readPersistedAppearance()
	if !ok {
		return typo
	}
	if saved.CodeFontSize >= 10 && saved.CodeFontSize <= 24 {
		typo.CodeFontSize = saved.CodeFontSize
	}
	if saved.ClaudeFontSize >= 12 && saved.ClaudeFontSize <= 22 {
		typo.ClaudeFontSize = saved.ClaudeFontSize
	}
	variant := strings.TrimSpace(variantOverride)
	if variant != "light" && variant != "dark" {
		if saved.Mode == "light" || saved.Mode == "dark" {
			variant = saved.Mode
		} else {
			variant = "dark"
		}
	}
	selected := saved.Dark
	if variant == "light" {
		selected = saved.Light
	}
	typo.CodeFontFamily = sanitizeIDEFontFamily(selected.Fonts.Code)
	claudeFont := sanitizeIDEFontFamily(selected.Fonts.Claude)
	if claudeFont == "" {
		claudeFont = sanitizeIDEFontFamily(selected.Fonts.UI)
	}
	typo.ClaudeFontFamily = claudeFont
	return typo
}

func (s *Service) resolveSavedAppearanceTheme(variantOverride string) (variant, colorTheme string, colors map[string]string, ok bool) {
	saved, hasFile := s.readPersistedAppearance()
	variant = strings.TrimSpace(variantOverride)
	if variant != "light" && variant != "dark" {
		if saved.Mode == "light" || saved.Mode == "dark" {
			variant = saved.Mode
		} else {
			return "", "", nil, false
		}
	}
	colors = map[string]string{}
	selected := saved.Dark
	colorTheme = "Default Dark Modern"
	if variant == "light" {
		selected = saved.Light
		colorTheme = "Default Light Modern"
	}
	if hasFile {
		if selected.Surface != "" {
			colors["surface"] = selected.Surface
		}
		if c := selected.Colors["chrome"]; c != "" {
			colors["chrome"] = c
		} else if c := selected.Colors["sidebar"]; c != "" {
			colors["chrome"] = c
		}
		if b := selected.Colors["line"]; b != "" {
			colors["border"] = b
		}
		if accent := resolveSavedIDEAccent(selected.Preset, saved.DhAccent, variant, selected.Accent); accent != "" {
			colors["accent"] = accent
		}
	}
	return variant, colorTheme, colors, true
}

// SyncAppearanceTheme persists the resolved host theme and typography into guest VS Code
// User/settings.json and immediately sends a best-effort syncTheme RPC to the active companion
// extension so open Claude workspaces switch theme and fonts without reloading.
func (s *Service) SyncAppearanceTheme(ctx context.Context, variant, colorTheme string, colors map[string]string) {
	s.syncGuestTheme(ctx, variant, colorTheme, colors, true)
}

func (s *Service) syncGuestThemeFromAppearance(ctx context.Context, variantOverride string) {
	variant, colorTheme, colors, ok := s.resolveSavedAppearanceTheme(variantOverride)
	if !ok {
		return
	}
	s.syncGuestTheme(ctx, variant, colorTheme, colors, false)
}

func (s *Service) syncGuestTheme(ctx context.Context, variant, colorTheme string, colors map[string]string, pushLiveRPC bool) {
	if s == nil || s.deps.Guest == nil {
		return
	}
	if s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning() {
		return
	}
	if variant != "light" && variant != "dark" {
		return
	}
	if strings.TrimSpace(colorTheme) == "" {
		if variant == "light" {
			colorTheme = "Default Light Modern"
		} else {
			colorTheme = "Default Dark Modern"
		}
	}
	typo := s.resolveSavedAppearanceTypography(variant)
	themeKey := fmt.Sprintf("%s|%s|%s|%s|%s|%s|%d|%s|%d|%s",
		variant,
		colorTheme,
		colors["surface"],
		colors["chrome"],
		colors["border"],
		colors["accent"],
		typo.CodeFontSize,
		typo.CodeFontFamily,
		typo.ClaudeFontSize,
		typo.ClaudeFontFamily,
	)
	s.mu.Lock()
	alreadySynced := s.lastSyncedThemeKey == themeKey
	activeProj := s.state.ActiveProject
	s.mu.Unlock()

	if !alreadySynced {
		payload := map[string]any{
			"variant":     variant,
			"color_theme": colorTheme,
			"colors":      colors,
			"typography":  typo,
		}
		if raw, err := json.Marshal(payload); err == nil {
			b64 := base64.StdEncoding.EncodeToString(raw)
			script := fmt.Sprintf(
				"printf '%%s' %s | base64 -d | /usr/bin/python3 -I -c %s",
				shellescape.Quote(b64),
				shellescape.Quote(guestSyncThemePython),
			)
			syncCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			_, guestErr := s.deps.Guest.GuestQuick(syncCtx, script)
			cancel()
			if guestErr == nil {
				s.mu.Lock()
				s.lastSyncedThemeKey = themeKey
				s.mu.Unlock()
			}
		}
	}

	if pushLiveRPC && (s.deps.Runtime == nil || s.deps.Runtime.IsReady()) {
		rpcCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		_, _ = s.sendCompanionRPC(rpcCtx, activeProj, "syncTheme", map[string]any{
			"variant":    variant,
			"colorTheme": colorTheme,
			"colors":     colors,
			"typography": typo,
		})
		cancel()
	}
}
