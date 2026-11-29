package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

var _ core.ProjectResolver = (*Service)(nil)

// ErrJobsClosed matches workbench shutdown error when shares are modified during teardown.
var ErrJobsClosed = errors.New("后台正在更新，请重新打开 Cage。")

// sshfsMetadataCacheSeconds gives confined SFTP fallback shares short metadata caching
// when a hot-added directory or Windows/non-virtiofsd host cannot use virtiofs yet.
const sshfsMetadataCacheSeconds = 2

// OpenProjectRequest binds POST /api/projects/open request bodies.
type OpenProjectRequest struct {
	Workspace string `json:"workspace"`
	Add       bool   `json:"add"`
	Activate  bool   `json:"activate"`
}

// OpenProjectResponse returns the opened project workspace.
type OpenProjectResponse struct {
	Workspace string `json:"workspace"`
}

// Deps supplies external dependencies required by the projects domain service.
type Deps struct {
	Runtime  core.RuntimeContext
	Prefs    core.PreferencesProvider
	Auth     core.AuthProvider
	Jobs     core.JobLauncher
	Guest    core.GuestExecutor
	Proxy    core.ProxyGateController
	Browser  core.BrowserController
	Terminal core.TerminalInspector
	Mobile   core.MobileCoordinator
	Assets   core.EmbeddedAssets
	Profile  string
	Logger   *slog.Logger
}

// Service owns project authorizations, groups, and host-to-guest SFTP transports.
type Service struct {
	deps          Deps
	logger        *slog.Logger
	mu            sync.Mutex
	projectShares map[string]*projectShare
	projectErrors []core.ProjectShareError
}

// New constructs a projects domain Service with the given dependencies.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "projects")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// Close terminates all active SFTP project shares.
func (s *Service) Close() error {
	s.CloseProjectShares()
	return nil
}

// RegisterRoutes mounts all project discovery, open/save/remove, and refresh endpoints.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	projectsGroup := r.Group("/api/projects")
	projectsGroup.GET("/directories", openapi.Operation{
		OperationID: "listProjectDirectories",
		Summary:     "Browse non-sensitive host directories under an allowed path without granting access",
		Tags:        []string{"projects"},
		Query:       ProjectDirectoriesQuery{},
		Response:    ProjectDirectoriesResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusRequestEntityTooLarge, http.StatusInternalServerError},
	}, s.projectDirectories)
	projectsGroup.POST("/open", openapi.Operation{
		OperationID: "openProject",
		Summary:     "Authorize/connect a workspace or grouped project and optionally activate it",
		Tags:        []string{"projects"},
		Request:     OpenProjectRequest{},
		Response:    OpenProjectResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.openProject)
	projectsGroup.POST("/save", openapi.Operation{
		OperationID: "saveProjectGroup",
		Summary:     "Create or update a named multi-folder project group",
		Tags:        []string{"projects"},
		Request:     core.ProjectGroup{},
		Response:    core.ProjectGroup{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.saveProject)
	projectsGroup.POST("/remove", openapi.Operation{
		OperationID: "removeProject",
		Summary:     "Revoke host authorization for a project or group after verifying all sessions are idle",
		Tags:        []string{"projects"},
		Request:     RemoveProjectRequest{},
		Response:    RemoveProjectResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.removeProject)
	projectsGroup.POST("/git-scan", openapi.Operation{
		OperationID: "scanProjectGitGuard",
		Summary:     "Scan a candidate host project directory for Git identity and .env secret leaks before authorizing",
		Tags:        []string{"projects"},
		Request:     GitScanRequest{},
		Response:    GitScanResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.handleGitScan)
	projectsGroup.POST("/git-override", openapi.Operation{
		OperationID: "overrideGuestGitIdentity",
		Summary:     "Configure a guest-only virtual Git author name/email without modifying host repository files",
		Tags:        []string{"projects"},
		Request:     GitOverrideRequest{},
		Response:    GitOverrideResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusServiceUnavailable, http.StatusBadGateway},
	}, s.handleGitOverride)
}

func (s *Service) profile() string {
	if s.deps.Profile != "" {
		return s.deps.Profile
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) workspace() string {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.Workspace()
	}
	return ""
}

func (s *Service) preferences() core.Preferences {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.GetPreferences()
	}
	return core.Preferences{}
}

func (s *Service) environmentDir() string {
	if s.deps.Guest != nil {
		return s.deps.Guest.EnvironmentDir()
	}
	return core.EnvironmentWorkspace(s.profile())
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext() != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return context.Background()
}

func (s *Service) operationContext() context.Context {
	if s.deps.Jobs != nil && s.deps.Jobs.OperationContext() != nil {
		return s.deps.Jobs.OperationContext()
	}
	return s.lifetimeContext()
}

func (s *Service) ready() bool {
	return s.deps.Runtime == nil || s.deps.Runtime.IsReady()
}

func (s *Service) closing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) busy() bool {
	return s.deps.Jobs != nil && s.deps.Jobs.Busy()
}

func (s *Service) launcherToken() string {
	if s.deps.Auth != nil {
		return s.deps.Auth.LauncherToken()
	}
	return ""
}

func (s *Service) linuxWorkHome() string {
	if p := s.profile(); p != "" {
		if loaded, err := guestprofile.Load(p); err == nil && loaded != nil {
			return loaded.WorkHomePath()
		}
	}
	return "/home/devuser"
}

// LinuxProjectPath maps a host project directory to its redacted guest mount path.
func LinuxProjectPath(workHome, hostDirectory string) string {
	return guestprofile.LinuxProjectPath(workHome, hostDirectory)
}

func linuxProjectPath(workHome, hostDirectory string) string {
	return guestprofile.LinuxProjectPath(workHome, hostDirectory)
}

// CLIWorkspace resolves host path raw into the effective guest working directory path.
func (s *Service) CLIWorkspace(raw string) string {
	if raw == "" {
		return core.GuestPath(raw)
	}
	if raw == s.environmentDir() {
		return path.Join(s.linuxWorkHome(), "Workspace")
	}
	return linuxProjectPath(s.linuxWorkHome(), raw)
}

// ConnectProject resolves, authorizes (when add=true), and mounts/connects path inside the guest.
// Callers hold the lifecycle operation lock.
func (s *Service) ConnectProject(path string, add bool) (string, error) {
	if path == "" {
		path = s.workspace()
	}
	path, err := core.ValidateWorkspace(path, s.profile())
	if err != nil {
		return "", err
	}
	if !add {
		if path, err = s.ProjectWorkspace(path); err != nil {
			return "", err
		}
	}
	if err = s.EnsureProjectShare(path); err != nil {
		return "", err
	}
	if !add {
		folders, err := s.ProjectFolders(path)
		if err != nil {
			return "", err
		}
		for _, folder := range folders {
			if folder != path {
				if err := s.EnsureProjectShare(folder); err != nil {
					return "", err
				}
			}
		}
	}
	if add {
		if err = s.rememberSharedProject(path); err != nil {
			return "", err
		}
	}
	return path, nil
}

func (s *Service) openProject(c *gin.Context) {
	var input OpenProjectRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if input.Workspace == "" {
		core.AbortError(c, http.StatusBadRequest, "请选择项目文件夹")
		return
	}
	if !s.LockProjectOperation(c.Request.Context()) {
		c.Header("X-Cage-Recovery", "project-operation-busy")
		core.AbortErrorWithRecovery(c, http.StatusConflict, "project_operation_busy", "另一个操作仍在进行，请稍候", "project-operation-busy")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if s.closing() || !s.ready() || s.busy() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪或正在处理其他操作，请稍后重试")
		return
	}
	workspace, err := s.ConnectProject(input.Workspace, input.Add)
	if err != nil {
		s.projectConnectionError(c, err)
		return
	}
	if input.Activate {
		if s.deps.Prefs != nil {
			if err = s.deps.Prefs.SaveWorkspace(workspace); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
		}
	}
	c.JSON(http.StatusOK, OpenProjectResponse{Workspace: workspace})
}

type projectTransport struct {
	io.ReadCloser
	io.WriteCloser
}

func (p projectTransport) Close() error { _ = p.ReadCloser.Close(); return p.WriteCloser.Close() }

type projectShare struct {
	cmd       *exec.Cmd
	transport projectTransport
	done      chan struct{}
	eg        errgroup.Group
	once      sync.Once
	detach    func()
	virtiofs  bool
	guestDir  string
}

func (p *projectShare) stop() {
	p.once.Do(func() {
		if p.cmd != nil && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		if p.transport.ReadCloser != nil {
			_ = p.transport.Close()
		}
		if p.cmd == nil && p.transport.ReadCloser == nil && p.done != nil {
			select {
			case <-p.done:
			default:
				close(p.done)
			}
		}
	})
}

func (p *projectShare) close() {
	p.stop()
	if p.done != nil {
		<-p.done
	}
	_ = p.eg.Wait()
	if p.detach != nil {
		p.detach()
	}
}

// The local SFTP server owns the host authorization boundary for Linux mounts.
// The remote shell receives only that directory's byte stream.
func startProjectTransport(cmd *exec.Cmd, path string) (*projectShare, error) {
	output, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	input, err := cmd.StdinPipe()
	if err != nil {
		_ = output.Close()
		return nil, err
	}
	share := &projectShare{cmd: cmd, transport: projectTransport{output, input}, done: make(chan struct{})}
	if err = cmd.Start(); err != nil {
		_ = share.transport.Close()
		return nil, err
	}
	share.eg.Go(func() error {
		defer close(share.done)
		_ = reversesshfs.ServeConfinedVirtual(share.transport, path, false, nil)
		share.stop()
		_ = cmd.Wait()
		return nil
	})
	return share, nil
}

// EnsureProjectShare mounts or validates a project share inside the running guest.
// Callers hold the lifecycle operation lock; switching projects keeps existing mounts alive.
func (s *Service) EnsureProjectShare(path string) (returned error) {
	if s.closing() {
		return ErrJobsClosed
	}
	path, err := core.ValidateWorkspace(path, s.profile())
	if err != nil {
		return err
	}
	defer func() {
		if returned != nil {
			if _, err := s.ProjectWorkspace(path); err != nil {
				return
			}
		}
		s.setProjectError(path, returned)
	}()
	if path == s.environmentDir() {
		return nil
	}

	s.mu.Lock()
	current := s.projectShares[path]
	s.mu.Unlock()
	if current != nil {
		select {
		case <-current.done:
			current.close()
		default:
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(s.operationContext(), 15*time.Second)
	defer cancel()
	guestDir := s.CLIWorkspace(path)
	quoted := shellescape.Quote(guestDir)
	probe, err := os.CreateTemp(path, ".ws-mount-probe-*")
	if err != nil {
		return fmt.Errorf("无法验证项目目录的读写权限：%w", err)
	}
	defer os.Remove(probe.Name())
	challenge := core.RandomToken()
	if _, err = probe.WriteString(challenge); err != nil {
		_ = probe.Close()
		return err
	}
	if err = probe.Close(); err != nil {
		return err
	}
	probeGuest := strings.TrimRight(guestDir, "/") + "/" + filepath.Base(probe.Name())
	if virtiofsReady, err := s.verifyVirtioFSProjectMount(ctx, quoted, probeGuest, challenge); err != nil {
		return err
	} else if virtiofsReady {
		s.protectGuestGitPaths(ctx, path, guestDir)
		s.mu.Lock()
		if s.projectShares == nil {
			s.projectShares = map[string]*projectShare{}
		}
		s.projectShares[path] = &projectShare{virtiofs: true, guestDir: guestDir, done: make(chan struct{})}
		s.mu.Unlock()
		return nil
	}
	// Stale FUSE mounts can remain after a control-service restart. Only reconnect
	// this explicitly authorized path, without changing other projects' mounts.
	if _, err = s.deps.Guest.Guest(ctx, "if mountpoint -q "+quoted+"; then fusermount3 -uz "+quoted+"; fi; sudo mkdir -p "+quoted+" && sudo chown \"$(id -u):$(id -g)\" "+quoted); err != nil {
		return errors.New("无法在 Cage 中准备项目目录")
	}
	// Present shared files as owned by the guest user. Host UID/GID values differ
	// across platforms and otherwise make Git reject an explicitly shared repo.
	script := "exec sshfs :/ " + quoted + " -o " + projectShareOptions()
	cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-T", s.deps.Guest.SSHTarget(), "--", script)
	share, err := startProjectTransport(cmd, path)
	if err != nil {
		return err
	}
	for {
		if _, err = s.deps.Guest.Guest(ctx, "mountpoint -q "+quoted+" && test \"$(cat "+shellescape.Quote(probeGuest)+")\" = "+shellescape.Quote(challenge)); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			share.close()
			return errors.New("项目文件夹连接超时，原有环境与会话保持运行")
		case <-share.done:
			share.close()
			return errors.New("项目文件夹未能连接，原有环境与会话保持运行")
		case <-time.After(100 * time.Millisecond):
		}
	}
	s.protectGuestGitPaths(ctx, path, guestDir)
	s.mu.Lock()
	if s.projectShares == nil {
		s.projectShares = map[string]*projectShare{}
	}
	s.projectShares[path] = share
	s.mu.Unlock()
	return nil
}

// protectGuestGitPaths applies read-only bind masks over .git/hooks and .git/config
// inside a shared project directory to block guest-to-host hook/config RCE under virtiofs.
func (s *Service) protectGuestGitPaths(ctx context.Context, hostPath, guestDir string) {
	if s.deps.Guest == nil || strings.TrimSpace(guestDir) == "" {
		return
	}
	if _, err := os.Stat(filepath.Join(hostPath, ".git")); err != nil {
		return
	}
	hooks := shellescape.Quote(strings.TrimRight(guestDir, "/") + "/.git/hooks")
	cfg := shellescape.Quote(strings.TrimRight(guestDir, "/") + "/.git/config")
	cmd := "for p in " + hooks + " " + cfg + `; do if [ -e "$p" ] && [ ! -L "$p" ] && ! findmnt -n -o OPTIONS --target "$p" 2>/dev/null | tr ',' '\n' | grep -qx ro; then sudo -n mount --bind "$p" "$p" 2>/dev/null && sudo -n mount -o remount,ro,bind "$p" 2>/dev/null || true; fi; done`
	_, _ = s.deps.Guest.Guest(ctx, cmd)
}

func (s *Service) verifyVirtioFSProjectMount(ctx context.Context, quotedGuestDir, probeGuest, challenge string) (bool, error) {
	if s.deps.Guest == nil {
		return false, nil
	}
	checkCmd := "if [ \"$(findmnt -n -o FSTYPE --mountpoint " + quotedGuestDir + " 2>/dev/null | tail -n 1)\" = virtiofs ] && [ \"$(cat -- " + shellescape.Quote(probeGuest) + " 2>/dev/null)\" = " + shellescape.Quote(challenge) + " ]; then echo virtiofs; fi"
	out, err := s.deps.Guest.Guest(ctx, checkCmd)
	if err != nil {
		return false, nil
	}
	return strings.TrimSpace(string(out)) == "virtiofs", nil
}

func projectShareOptions() string {
	return fmt.Sprintf(`slave,allow_other,cache=no,nodev,nosuid,uid="$(id -u)",gid="$(id -g)",entry_timeout=%d,attr_timeout=%d`, sshfsMetadataCacheSeconds, sshfsMetadataCacheSeconds)
}

type sharedProjects struct {
	Paths         []string            `json:"paths"`
	Groups        []core.ProjectGroup `json:"groups,omitempty"`
	PendingRevoke []string            `json:"pending_revoke,omitempty"`
}

// ProjectErrors returns a snapshot of recorded per-project mount failures.
func (s *Service) ProjectErrors() []core.ProjectShareError {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]core.ProjectShareError, len(s.projectErrors))
	copy(out, s.projectErrors)
	return out
}

// ProjectShareCount returns the number of active mounted project shares.
func (s *Service) ProjectShareCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.projectShares)
}

func (s *Service) setProjectError(path string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, failure := range s.projectErrors {
		if failure.Path == path {
			if err == nil {
				s.projectErrors = append(s.projectErrors[:i], s.projectErrors[i+1:]...)
			} else {
				s.projectErrors[i] = core.ProjectShareFailure(path, err)
			}
			return
		}
	}
	if err != nil {
		s.projectErrors = append(s.projectErrors, core.ProjectShareFailure(path, err))
	}
}

// ProjectPaths returns all persisted authorized host directory paths plus active ephemeral client mounts.
func (s *Service) ProjectPaths() ([]string, error) {
	var saved sharedProjects
	if b, err := os.ReadFile(filepath.Join(s.profile(), "projects.json")); err == nil {
		if err = json.Unmarshal(b, &saved); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	paths := []string{}
	current := s.preferences().Workspace
	for _, p := range append(saved.Paths, current) {
		found := p == ""
		for _, existing := range paths {
			found = found || p == existing
		}
		if !found {
			paths = append(paths, p)
		}
	}
	return paths, nil
}

// ProjectWorkspace resolves path to an already-authorized host directory.
func (s *Service) ProjectWorkspace(path string) (string, error) {
	if path == "" {
		path = s.workspace()
	}
	paths, err := s.ProjectPaths()
	if err != nil {
		return "", errors.New("无法读取项目列表，请检查项目配置")
	}
	for _, authorized := range paths {
		if path == authorized {
			return core.ValidateWorkspace(path, s.profile())
		}
	}
	return "", errors.New("请先通过打开项目添加该文件夹")
}

func (s *Service) rememberSharedProject(path string) error {
	var saved sharedProjects
	if b, err := os.ReadFile(filepath.Join(s.profile(), "projects.json")); err == nil {
		if err = json.Unmarshal(b, &saved); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	changed := false
	if filtered := removeString(saved.PendingRevoke, path); len(filtered) != len(saved.PendingRevoke) {
		saved.PendingRevoke = filtered
		changed = true
	}
	for _, p := range saved.Paths {
		if p == path {
			if changed {
				return core.WritePrivate(filepath.Join(s.profile(), "projects.json"), saved)
			}
			return nil
		}
	}
	saved.Paths = append(saved.Paths, path)
	return core.WritePrivate(filepath.Join(s.profile(), "projects.json"), saved)
}

func removeString(list []string, target string) []string {
	out := make([]string, 0, len(list))
	for _, item := range list {
		if item != target {
			out = append(out, item)
		}
	}
	return out
}

// RestoreProjectShares re-establishes persisted project mounts and records any per-project failures.
func (s *Service) RestoreProjectShares() {
	var saved sharedProjects
	if b, err := os.ReadFile(filepath.Join(s.profile(), "projects.json")); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	current := s.preferences().Workspace
	if current != "" {
		found := false
		for _, p := range saved.Paths {
			found = found || p == current
		}
		if !found {
			saved.Paths = append(saved.Paths, current)
		}
	}
	var failures []core.ProjectShareError
	for _, p := range saved.Paths {
		if err := s.EnsureProjectShare(p); err != nil {
			failures = append(failures, core.ProjectShareFailure(p, err))
		} else if err := s.rememberSharedProject(p); err != nil {
			failures = append(failures, core.ProjectShareError{Path: p, Message: "项目已连接，但未能保存项目记录：" + err.Error()})
		}
	}
	s.mu.Lock()
	s.projectErrors = failures
	s.mu.Unlock()
}

// CloseProjectShares tears down all active host-to-guest project transports.
func (s *Service) CloseProjectShares() {
	s.mu.Lock()
	shares := s.projectShares
	s.projectShares = nil
	s.mu.Unlock()
	for _, share := range shares {
		share.stop()
	}
	for _, share := range shares {
		share.close()
	}
}
