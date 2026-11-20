package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
	"golang.org/x/sync/errgroup"
)

// ClientProjectShare is a desktop-local grant. Only ID crosses the tunnel.
type ClientProjectShare struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	GuestPath string `json:"guest_path"`
	Readonly  bool   `json:"readonly"`
}

// ClientProjectSharesResponse wraps active client project shares returned by GET /api/client/project-shares.
type ClientProjectSharesResponse struct {
	Shares []ClientProjectShare `json:"shares"`
}

// ClientShareRequest binds POST /api/client/project-shares payloads from the native picker helper.
type ClientShareRequest struct {
	Token    string `json:"token"`
	Path     string `json:"path"`
	Readonly *bool  `json:"readonly"`
}

// ClientShareOKResponse acknowledges client share revocation.
type ClientShareOKResponse struct {
	OK bool `json:"ok"`
}

type clientProjectGrant struct {
	ClientProjectShare
	session *remotehost.Session
	cancel  context.CancelFunc
	done    chan struct{}
	eg      errgroup.Group
	ready   bool // protected by Service.mu
}

// ShareNativeCloudProject creates a temporary workstation project share for an active remote Cage session.
// Only a native picker helper holding the private controller credential may create a grant.
func ShareNativeCloudProject(configPath, connection, path string, readonly bool) (ClientProjectShare, error) {
	var result ClientProjectShare
	client, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return result, err
	}
	defer client.Close()
	entry, _ := url.Parse(client.Launch.URL)
	code, err := client.Call(http.MethodPost, "/api/session", map[string]string{"token": entry.Fragment}, nil)
	if err != nil || code != http.StatusOK {
		return result, errors.New("无法连接本机 Cage")
	}
	current, err := client.BindConnection(connection)
	if err != nil {
		return result, err
	}
	if current.Mode != "remote" {
		return result, errors.New("请先选择远程 Cage")
	}
	client.Client.Timeout = 35 * time.Second
	body, err := json.Marshal(ClientShareRequest{Token: client.Record.Token, Path: path, Readonly: &readonly})
	if err != nil {
		return result, err
	}
	req, err := http.NewRequest(http.MethodPost, client.Origin+"/api/client/project-shares", bytes.NewReader(body))
	if err != nil {
		return result, err
	}
	req.Header.Set("Origin", client.Origin)
	req.Header.Set("Content-Type", "application/json")
	response, err := client.Client.Do(req)
	if err != nil {
		return result, errors.New("共享本机项目失败，请核对连接")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		return result, errors.New("无法共享本机项目：" + strings.TrimSpace(string(data)))
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 32<<10)).Decode(&result); err != nil {
		return result, errors.New("本机 Cage 返回了无效的共享结果，请重新查看共享列表")
	}
	return result, nil
}

// DrainClientShares cancels and waits for any workstation shares bound to closed remote sessions.
// A completed disconnect or view switch must not leave SFTP requests from the old view running.
func (s *Service) DrainClientShares() {
	var draining []*clientProjectGrant
	s.mu.Lock()
	for _, grant := range s.clientShares {
		if grant.session.Context.Err() != nil {
			draining = append(draining, grant)
		}
	}
	s.mu.Unlock()
	for _, grant := range draining {
		grant.cancel()
		<-grant.done
		_ = grant.eg.Wait()
	}
}

func (s *Service) requireClientShareSession(c *gin.Context) (*remotehost.Session, bool) {
	if s.deps.Remote == nil {
		core.AbortError(c, http.StatusConflict, "工作环境已切换，请重新选择项目")
		return nil, false
	}
	session, err := s.deps.Remote.ClientShareSession(core.RequestConnection(c.Request))
	if err != nil {
		core.AbortError(c, http.StatusConflict, "工作环境已切换，请重新选择项目")
		return nil, false
	}
	if !session.Manifest.Capabilities["client_project_share"] {
		core.AbortError(c, http.StatusConflict, "此云端 Cage 尚不支持共享本机项目")
		return nil, false
	}
	return session, true
}

// ClientProjectSharesHandler dispatches /api/client/project-shares requests when delegated directly via remote.Deps.
func (s *Service) ClientProjectSharesHandler(c *gin.Context) {
	sub := strings.TrimPrefix(c.Request.URL.Path, "/api/client/")
	switch {
	case sub == "project-shares" && c.Request.Method == http.MethodGet:
		s.listClientProjectShares(c)
	case sub == "project-shares" && c.Request.Method == http.MethodPost:
		s.createClientProjectShareHandler(c)
	case strings.HasPrefix(sub, "project-shares/") && c.Request.Method == http.MethodDelete:
		id := strings.TrimPrefix(sub, "project-shares/")
		s.deleteClientProjectShareByID(c, id)
	default:
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
	}
}

func (s *Service) listClientProjectShares(c *gin.Context) {
	session, ok := s.requireClientShareSession(c)
	if !ok {
		return
	}
	shares := []ClientProjectShare{}
	s.mu.Lock()
	for _, entry := range s.clientShares {
		if entry.session == session && entry.ready {
			shares = append(shares, entry.ClientProjectShare)
		}
	}
	s.mu.Unlock()
	sort.Slice(shares, func(i, j int) bool { return shares[i].Path < shares[j].Path })
	c.JSON(http.StatusOK, ClientProjectSharesResponse{Shares: shares})
}

func (s *Service) createClientProjectShareHandler(c *gin.Context) {
	session, ok := s.requireClientShareSession(c)
	if !ok {
		return
	}
	var in ClientShareRequest
	if !core.ReadJSON(c, &in, 16<<10) {
		return
	}
	if !core.EqualSecret(in.Token, s.launcherToken()) {
		core.AbortError(c, http.StatusForbidden, "请使用本机 Cage 的文件夹选择器授权")
		return
	}
	if in.Readonly == nil {
		core.AbortError(c, http.StatusBadRequest, "请选择共享权限")
		return
	}
	item, err := s.createClientProjectShare(c.Request.Context(), session, in.Path, *in.Readonly)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, item)
}

func (s *Service) deleteClientProjectShare(c *gin.Context) {
	s.deleteClientProjectShareByID(c, c.Param("id"))
}

func (s *Service) deleteClientProjectShareByID(c *gin.Context, id string) {
	session, ok := s.requireClientShareSession(c)
	if !ok {
		return
	}
	s.mu.Lock()
	grant := s.clientShares[id]
	s.mu.Unlock()
	if grant == nil || grant.session != session {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	grant.cancel()
	<-grant.done
	_ = grant.eg.Wait()
	c.JSON(http.StatusOK, ClientShareOKResponse{OK: true})
}

func (s *Service) clientProjectRoot(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", errors.New("请选择本机项目的绝对路径")
	}
	profile := s.profile()
	if s.deps.Runtime != nil && s.deps.Runtime.IsDesktopEntry() {
		profile = filepath.Dir(profile)
	}
	root, err := core.ValidateWorkspace(path, profile)
	if err != nil {
		return "", err
	}
	if err := core.ValidateHostProjectData(root, profile); err != nil {
		return "", err
	}
	var private []string
	if runtime.GOOS == "windows" {
		if strings.HasPrefix(root, `\\`) {
			return "", errors.New("请选择本机磁盘上的项目目录")
		}
		for _, key := range []string{"SystemRoot", "ProgramData", "ProgramFiles", "ProgramFiles(x86)"} {
			if p := os.Getenv(key); p != "" {
				private = append(private, p)
			}
		}
	} else {
		private = []string{"/proc", "/sys", "/dev", "/etc", "/boot", "/run", "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/System", "/Library", "/Applications"}
	}
	if s.deps.Remote == nil || s.deps.Remote.Store() == nil {
		return "", errors.New("无法核对本机 SSH 凭据位置")
	}
	hosts, err := s.deps.Remote.Store().List()
	if err != nil {
		return "", errors.New("无法核对本机 SSH 凭据位置")
	}
	for _, host := range hosts {
		if host.Auth.IdentityFile != "" {
			private = append(private, host.Auth.IdentityFile)
		}
	}
	for _, p := range private {
		if cage.StoragePathsOverlap(root, p) {
			return "", errors.New("系统目录和包含 SSH 密钥的目录不能共享")
		}
		real, err := paths.Resolve(p)
		if err == nil && cage.StoragePathsOverlap(root, real) {
			return "", errors.New("系统目录和包含 SSH 密钥的目录不能共享")
		}
	}
	return root, nil
}

func (s *Service) createClientProjectShare(request context.Context, session *remotehost.Session, path string, readonly bool) (ClientProjectShare, error) {
	var empty ClientProjectShare
	// On Windows SameFile may lazily resolve an identity returned by os.Stat.
	// Keep a directory handle until the restricted service has pinned it too.
	picked, err := os.OpenRoot(path)
	if err != nil {
		return empty, errors.New("本机项目目录无法访问")
	}
	defer picked.Close()
	dir, err := picked.Open(".")
	if err != nil {
		return empty, errors.New("无法核对本机目录身份")
	}
	defer dir.Close()
	identity, err := dir.Stat()
	if err != nil || !identity.IsDir() {
		return empty, errors.New("本机项目目录无法访问")
	}
	root, err := s.clientProjectRoot(path)
	if err != nil {
		return empty, err
	}
	files, err := reversesshfs.OpenCloudShare(root, readonly)
	if err != nil {
		return empty, err
	}
	if !files.MatchesRoot(identity) {
		files.Close()
		return empty, errors.New("所选目录已变化，请重新选择")
	}
	ctx, cancel := context.WithCancel(session.Context)
	id := core.RandomToken()[:32]
	view := ClientProjectShare{ID: id, Path: root, GuestPath: clientMountRoot + "/" + id, Readonly: readonly}
	entry := &clientProjectGrant{ClientProjectShare: view, session: session, cancel: cancel, done: make(chan struct{})}
	s.mu.Lock()
	if ctx.Err() != nil || request.Err() != nil {
		s.mu.Unlock()
		cancel()
		files.Close()
		return empty, remote.ErrViewChanged
	}
	for _, active := range s.clientShares {
		if (!readonly || !active.Readonly) && cage.StoragePathsOverlap(active.Path, root) {
			s.mu.Unlock()
			cancel()
			files.Close()
			return empty, errors.New("此目录与已有共享重叠，请先停止原共享再授予读写权限")
		}
		if active.session == session && paths.Equal(active.Path, root) {
			s.mu.Unlock()
			cancel()
			files.Close()
			return empty, errors.New("此目录正在共享，请先停止原共享再调整权限")
		}
	}
	if len(s.clientShares) >= 16 {
		s.mu.Unlock()
		cancel()
		files.Close()
		return empty, errors.New("同时共享的项目已达上限")
	}
	if s.clientShares == nil {
		s.clientShares = make(map[string]*clientProjectGrant)
	}
	s.clientShares[id] = entry
	s.mu.Unlock()

	endpoint := session.Origin + "/api/projects/client-share?id=" + id
	upgraded := make(chan struct{})
	entry.eg.Go(func() error {
		defer func() {
			cancel()
			files.Close()
			s.mu.Lock()
			delete(s.clientShares, id)
			close(entry.done)
			s.mu.Unlock()
		}()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
		if err != nil {
			return nil
		}
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "cage-sftp-v1")
		res, err := session.Transport.RoundTrip(req)
		if err != nil {
			return nil
		}
		defer res.Body.Close()
		stream, ok := res.Body.(io.ReadWriteCloser)
		if res.StatusCode != http.StatusSwitchingProtocols || !ok || !strings.EqualFold(res.Header.Get("Upgrade"), "cage-sftp-v1") {
			return nil
		}
		stop := context.AfterFunc(ctx, func() { _ = stream.Close() })
		defer stop()
		close(upgraded)
		_ = files.Serve(stream)
		return nil
	})
	// The grant follows the session once creation is acknowledged. Until
	// then the picker closing, disconnect or deadline rolls it back.
	startup, finish := context.WithTimeout(request, 25*time.Second)
	defer finish()
	stop := context.AfterFunc(startup, cancel)
	defer stop()
	failed := func() (ClientProjectShare, error) {
		cancel()
		<-entry.done
		_ = entry.eg.Wait()
		return empty, errors.New("云端未确认项目挂载，请检查 Cage 是否已解锁、环境是否已启动")
	}
	select {
	case <-upgraded:
	case <-ctx.Done():
		return failed()
	case <-startup.Done():
		return failed()
	}
	for {
		if ctx.Err() != nil {
			return failed()
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		res, err := session.Transport.RoundTrip(req)
		if err != nil {
			return failed()
		}
		ready := false
		if res.StatusCode == http.StatusOK {
			var state struct {
				Workspace string `json:"workspace"`
			}
			ready = json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&state) == nil && state.Workspace == view.GuestPath
		}
		res.Body.Close()
		if ready {
			if !stop() || startup.Err() != nil {
				return failed()
			}
			s.mu.Lock()
			if s.clientShares[id] != entry || ctx.Err() != nil {
				s.mu.Unlock()
				return failed()
			}
			entry.ready = true
			s.mu.Unlock()
			return view, nil
		}
		if res.StatusCode != http.StatusConflict {
			return failed()
		}
		select {
		case <-ctx.Done():
			return failed()
		case <-time.After(180 * time.Millisecond):
		}
	}
}
