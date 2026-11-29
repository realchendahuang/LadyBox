package ide

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type httpError struct {
	status  int
	message string
}

func (e httpError) Error() string   { return e.message }
func (e httpError) HTTPStatus() int { return e.status }

type guestSSHConn struct {
	net.Conn
	cancel context.CancelFunc
	once   sync.Once
}

func (c *guestSSHConn) Close() error {
	c.once.Do(c.cancel)
	return c.Conn.Close()
}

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
	if dialer, ok := s.deps.Guest.(core.GuestTCPDialer); ok {
		if conn, err := dialer.DialGuestTCP(ctx, "127.0.0.1:18443"); err == nil {
			return conn, nil
		}
	}
	processCtx, cancel := context.WithCancel(s.ctx)
	cmd := s.deps.Guest.SSHCommand(processCtx, "-T", "-W", "127.0.0.1:18443", s.deps.Guest.SSHTarget())
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		cancel()
		return nil, err
	}
	local, remote := net.Pipe()
	conn := &guestSSHConn{Conn: local, cancel: cancel}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := cmd.Start(); err != nil {
		_ = conn.Close()
		_ = remote.Close()
		_ = input.Close()
		_ = output.Close()
		return nil, err
	}
	written := make(chan struct{})
	go func() {
		defer close(written)
		_, _ = io.Copy(input, remote)
		_ = input.Close()
	}()
	go func() {
		_, _ = io.Copy(remote, output)
		_ = remote.Close()
		cancel()
		<-written
		_ = cmd.Wait()
	}()
	if err := ctx.Err(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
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
	// Always verify the active IDE account's explicit exit-node binding before
	// allowing ws-ide to serve or lazily restart on a potentially mismatched exit IP.
	if s.deps.Accounts != nil {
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
		startCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, _ = s.deps.Guest.GuestQuick(startCtx, "sudo systemctl start ws-ide >/dev/null 2>&1 || true")
		cancel()
	}
	deadline := time.Now().Add(6 * time.Second)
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
		return "", "", httpError{status: http.StatusBadRequest, message: "无法解析项目在客机内的挂载路径"}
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
	ID            string  `json:"id"`
	Title         string  `json:"title"`
	Workspace     string  `json:"workspace"`
	GuestFolder   string  `json:"guest_workspace"`
	UpdatedAt     float64 `json:"updated_at"`
	SizeBytes     int64   `json:"size_bytes"`
	Running       bool    `json:"running"`
	Active        bool    `json:"active"`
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

	result := IDEProjectsSessionsResponse{
		Projects:      make([]IDEProjectSessions, 0, len(entries)),
		ActiveProject: activeProject,
		UpdatedAt:     s.now().UTC().Format(time.RFC3339),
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
						scanned = parsed.Sessions
					} else {
						result.Error = "客机对话索引返回格式无效"
					}
				}
			}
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
				ps.Sessions = append(ps.Sessions, IDESessionSummary{
					ID:        sess.ID,
					Title:     sess.Title,
					UpdatedAt: int64(sess.UpdatedAt),
					Running:   sess.Running,
					Active:    sess.Active,
					SizeBytes: sess.SizeBytes,
				})
			}
		}
		sort.SliceStable(ps.Sessions, func(i, j int) bool {
			return ps.Sessions[i].UpdatedAt > ps.Sessions[j].UpdatedAt
		})
		result.Projects = append(result.Projects, ps)
	}
	return result, nil
}

func isAllowedRPCMethod(method string) bool {
	switch method {
	case "ping", "openSession", "newSession", "setLayoutMode", "syncTheme", "getActiveContext":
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
			return nil, httpError{status: http.StatusBadGateway, message: "无法连接到客机 Claude 面板扩展：" + err.Error()}
		}
	}
	var reply struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result,omitempty"`
		Error  string          `json:"error,omitempty"`
	}
	if json.Unmarshal(bytes.TrimSpace(out), &reply) != nil {
		return nil, httpError{status: http.StatusBadGateway, message: "客机扩展返回格式无效"}
	}
	if !reply.OK {
		msg := reply.Error
		if msg == "" {
			msg = "客机扩展命令执行失败"
		}
		return nil, httpError{status: http.StatusBadGateway, message: msg}
	}
	return reply.Result, nil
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

	var script string
	if accountID == "default" {
		script = "sudo rm -f /etc/workbench/ide-account.env && if sudo systemctl is-active --quiet ws-ide; then sudo systemctl restart ws-ide; fi"
	} else {
		accountBase := filepath.ToSlash(filepath.Join(".local/share/workbench/claude-accounts", accountID))
		configSubdir := filepath.ToSlash(filepath.Join(accountBase, "config"))
		gitConfigSub := filepath.ToSlash(filepath.Join(accountBase, "gitconfig"))
		script = fmt.Sprintf(
			"set -euo pipefail\ndir=\"$HOME/%s\"\ngitcfg=\"$HOME/%s\"\ninstall -d -m 700 \"$dir\"\nif [ ! -f \"$gitcfg\" ]; then (umask 077; : > \"$gitcfg\"); fi\ntmp=\"$(mktemp)\"\ntrap 'rm -f \"$tmp\"' EXIT\nprintf 'IDE_ACCOUNT_ID=%%s\\nCLAUDE_CONFIG_DIR=%%s\\nGIT_CONFIG_GLOBAL=%%s\\n' %s \"$dir\" \"$gitcfg\" > \"$tmp\"\nsudo install -d -m 755 /etc/workbench\nsudo install -m 644 \"$tmp\" /etc/workbench/ide-account.env\nsudo systemctl restart ws-ide\n",
			configSubdir,
			gitConfigSub,
			shellescape.Quote(accountID),
		)
	}

	switchCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	if _, err := s.deps.Guest.GuestControl(switchCtx, script, "ide"); err != nil {
		return httpError{status: http.StatusBadGateway, message: "切换 IDE Claude 账号失败：" + err.Error()}
	}

	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		if s.probeHealthz(ctx) {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}

	s.mu.Lock()
	s.state.ActiveAccountID = accountID
	s.lastSessionsHash = ""
	s.probeCache = probeCacheEntry{}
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
	s.mu.Lock()
	activeAccount := s.state.ActiveAccountID
	s.mu.Unlock()
	if activeAccount == "" {
		activeAccount = "default"
	}
	if _, bindErr := s.deps.Accounts.ResolveActiveGuestAccount(activeAccount); bindErr == nil {
		return false
	}
	stopCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _ = s.deps.Guest.GuestControl(stopCtx, "sudo systemctl stop ws-ide >/dev/null 2>&1 || true", "ide")
	s.mu.Lock()
	s.probeCache = probeCacheEntry{}
	s.mu.Unlock()
	s.publishStatus(ctx)
	return true
}
