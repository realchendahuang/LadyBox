package projects

import (
	"context"
	"crypto/sha256"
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
	"regexp"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
	"golang.org/x/sync/errgroup"
)

var _ core.ProjectResolver = (*Service)(nil)

// ErrJobsClosed matches workbench shutdown error when shares are modified during teardown.
var ErrJobsClosed = errors.New("后台正在更新，请重新打开 Cage。")

// projectFileCacheSeconds is how long the guest kernel may cache names and
// attributes of shared Linux project files before checking the host again.
const projectFileCacheSeconds = 20

var hostUserHomePathRe = regexp.MustCompile(`^/(?:Users|home|[a-z]/Users)/([^/]+)(/.*)?$`)

// OpenProjectRequest binds POST /api/projects/open request bodies.
type OpenProjectRequest struct {
	Workspace string `json:"workspace"`
	Add       bool   `json:"add"`
	Activate  bool   `json:"activate"`
}

// OpenProjectResponse returns the opened project workspace and optional macOS GUI approval grant.
type OpenProjectResponse struct {
	Workspace string `json:"workspace"`
	Approval  string `json:"approval,omitempty"`
}

// RefreshProjectFilesResponse reports successful Linux guest dentry/inode cache invalidation.
type RefreshProjectFilesResponse struct {
	Refreshed bool `json:"refreshed"`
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
	Desktop  core.DesktopController
	Terminal core.TerminalInspector
	Mobile   core.MobileCoordinator
	Remote   *remote.Service
	Assets   core.EmbeddedAssets
	Profile  string
	Logger   *slog.Logger
}

// Service owns project authorizations, groups, host-to-guest SFTP transports, and client shares.
type Service struct {
	deps                  Deps
	logger                *slog.Logger
	mu                    sync.Mutex
	projectShares         map[string]*projectShare
	projectErrors         []core.ProjectShareError
	clientMounts          map[string]*guestClientMount
	clientWorkspace       string
	windowsProjectHistory map[string]string
	macProjectsRetryAt    time.Time
	clientShares          map[string]*clientProjectGrant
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

// Close terminates all active SFTP project shares, guest client mounts, and remote client grants.
func (s *Service) Close() error {
	s.CloseProjectShares()
	s.DrainClientShares()
	return nil
}

// RegisterRoutes mounts all project discovery, open/save/remove, macOS approval, and client share endpoints.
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
	projectsGroup.POST("/refresh", openapi.Operation{
		OperationID: "refreshProjectFiles",
		Summary:     "Drop cached Linux guest filesystem metadata for shared project folders",
		Tags:        []string{"projects"},
		Response:    RefreshProjectFilesResponse{},
		Errors:      []int{http.StatusConflict, http.StatusBadGateway},
	}, s.refreshProjectFiles)
	projectsGroup.GET("/client-share", openapi.Operation{
		OperationID: "getGuestClientShareStatus",
		Summary:     "Check whether a temporary remote client project SFTP mount is ready inside the Linux guest",
		Tags:        []string{"projects"},
		Query:       GuestClientShareQuery{},
		Response:    GuestClientShareResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound},
	}, s.guestClientShare)
	projectsGroup.POST("/client-share", openapi.Operation{
		OperationID: "upgradeGuestClientShare",
		Summary:     "Upgrade an internal SSH-forwarded connection into a reverse SFTP mount stream",
		Tags:        []string{"projects"},
		Query:       GuestClientShareQuery{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound, http.StatusServiceUnavailable},
	}, s.guestClientShare)

	r.POST("/api/macos/project-approval", openapi.Operation{
		OperationID: "macosProjectApproval",
		Summary:     "Relay frame/click/cancel events to an active macOS guest project approval prompt",
		Tags:        []string{"projects"},
		Request:     MacOSProjectApprovalRequest{},
		Response:    MacOSProjectApprovalResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, s.macOSProjectApproval)

	clientShares := r.Group("/api/client/project-shares")
	clientShares.GET("", openapi.Operation{
		OperationID: "listClientProjectShares",
		Summary:     "List temporary workstation directories currently shared with the connected remote Cage",
		Tags:        []string{"projects"},
		Response:    ClientProjectSharesResponse{},
		Errors:      []int{http.StatusConflict},
	}, s.listClientProjectShares)
	clientShares.POST("", openapi.Operation{
		OperationID: "createClientProjectShare",
		Summary:     "Authorize and stream a workstation directory to a connected Linux container Cage",
		Tags:        []string{"projects"},
		Request:     ClientShareRequest{},
		Response:    ClientProjectShare{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict},
	}, s.createClientProjectShareHandler)
	clientShares.DELETE("/:id", openapi.Operation{
		OperationID: "deleteClientProjectShare",
		Summary:     "Revoke and tear down an active temporary workstation share",
		Tags:        []string{"projects"},
		Response:    ClientShareOKResponse{},
		Errors:      []int{http.StatusNotFound, http.StatusConflict},
	}, s.deleteClientProjectShare)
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

func (s *Service) windowsProfile() *guestos.WindowsProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.WindowsProfile()
	}
	return nil
}

func (s *Service) macosProfile() *guestos.MacOSProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.MacOSProfile()
	}
	return nil
}

func (s *Service) launcherToken() string {
	if s.deps.Auth != nil {
		return s.deps.Auth.LauncherToken()
	}
	return ""
}

// ClientWorkspace returns the active ephemeral client mount workspace if one is selected.
func (s *Service) ClientWorkspace() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.clientWorkspace
}

func (s *Service) linuxWorkHome() string {
	if p := s.profile(); p != "" {
		if loaded, err := guestprofile.Load(p); err == nil && loaded != nil {
			return loaded.WorkHomePath()
		}
	}
	return "/home/devuser"
}

func isHostTempPath(hostPath string) bool {
	tmp := os.TempDir()
	if tmp == "" {
		return false
	}
	for _, candidate := range []string{tmp, filepath.ToSlash(tmp)} {
		if realTmp, err := filepath.EvalSymlinks(candidate); err == nil && realTmp != "" {
			if _, ok := paths.In(paths.Host(hostPath), paths.Host(realTmp)); ok {
				return true
			}
		}
		if _, ok := paths.In(paths.Host(hostPath), paths.Host(candidate)); ok {
			return true
		}
	}
	return false
}

// LinuxProjectPath maps a host project directory to its redacted guest mount path.
func LinuxProjectPath(workHome, hostDirectory string) string {
	return linuxProjectPath(workHome, hostDirectory)
}

func linuxProjectPath(workHome, hostDirectory string) string {
	raw := core.GuestPath(hostDirectory)
	if !hostUserHomePathRe.MatchString(raw) || isHostTempPath(hostDirectory) {
		return raw
	}
	base := path.Base(strings.TrimRight(raw, "/"))
	var slug strings.Builder
	for _, r := range base {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == '-' {
			slug.WriteRune(r)
		} else {
			slug.WriteByte('-')
		}
	}
	cleanSlug := strings.Trim(slug.String(), "-.")
	lowerSlug := strings.ToLower(cleanSlug)
	if cleanSlug == "" || strings.Contains(lowerSlug, "ladybox") || strings.Contains(lowerSlug, "cage") {
		cleanSlug = "project"
	}
	if len(cleanSlug) > 40 {
		cleanSlug = cleanSlug[:40]
	}
	digest := sha256.Sum256([]byte(raw))
	if workHome == "" {
		workHome = "/home/devuser"
	}
	return path.Join(workHome, "Projects", fmt.Sprintf("%s-%x", cleanSlug, digest[:6]))
}

// CLIWorkspace resolves host path raw into the effective guest working directory path.
func (s *Service) CLIWorkspace(raw string) string {
	if mg := s.macosProfile(); mg != nil {
		return s.MacOSProjectPath(mg.User, raw)
	}
	if raw == "" || s.IsClientMountPath(raw) || s.windowsProfile() != nil {
		return core.GuestPath(raw)
	}
	if raw == s.environmentDir() {
		guestRaw := core.GuestPath(raw)
		if hostUserHomePathRe.MatchString(guestRaw) && !isHostTempPath(raw) {
			return path.Join(s.linuxWorkHome(), "Workspace")
		}
		return guestRaw
	}
	return linuxProjectPath(s.linuxWorkHome(), raw)
}

// ConnectProject resolves, authorizes (when add=true), and mounts/connects path inside the guest.
// Callers hold the lifecycle operation lock.
func (s *Service) ConnectProject(path string, add bool) (string, error) {
	if path == "" {
		path = s.workspace()
	}
	if s.IsClientMountPath(path) {
		return s.clientMountWorkspace(path)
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
		s.projectConnectionError(c, err, input.Workspace)
		return
	}
	if input.Activate && s.IsClientMountPath(workspace) {
		s.mu.Lock()
		if m := s.clientMounts[workspace]; m == nil || !m.live() {
			s.mu.Unlock()
			core.RequestError(c, s.logger, errClientMountGone)
			return
		}
		s.clientWorkspace = workspace
		s.mu.Unlock()
		if s.deps.Prefs != nil {
			s.deps.Prefs.SetClientWorkspace(workspace)
		}
	} else if input.Activate {
		if s.deps.Prefs != nil {
			if err = s.deps.Prefs.SaveWorkspace(workspace); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
		}
		s.mu.Lock()
		s.clientWorkspace = ""
		s.mu.Unlock()
	}
	c.JSON(http.StatusOK, OpenProjectResponse{Workspace: workspace})
}

type projectTransport struct {
	io.ReadCloser
	io.WriteCloser
}

func (p projectTransport) Close() error { _ = p.ReadCloser.Close(); return p.WriteCloser.Close() }

type projectShare struct {
	cmd            *exec.Cmd
	transport      projectTransport
	done           chan struct{}
	eg             errgroup.Group
	once           sync.Once
	detach         func()
	approval       string
	approvalTimer  *time.Timer
	windowsProject *windowsProjectBinding
	stderr         *core.FileControlStderr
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
	if p.approvalTimer != nil {
		p.approvalTimer.Stop()
	}
	p.stop()
	if p.done != nil {
		<-p.done
	}
	_ = p.eg.Wait()
	if p.detach != nil {
		p.detach()
	}
}

// The local SFTP server owns the host authorization boundary for both macOS
// and Linux mounts. The remote shell receives only that directory's byte stream.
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
	if s.windowsProfile() != nil {
		return s.ensureWindowsProjectShare(path)
	}
	if s.macosProfile() != nil {
		return s.ensureMacOSProjectShare(path)
	}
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
	// Stale FUSE mounts can remain after a control-service restart. Only reconnect
	// this explicitly authorized path, without changing other projects' mounts.
	if _, err = s.deps.Guest.Guest(ctx, "if mountpoint -q "+quoted+"; then fusermount3 -uz "+quoted+"; fi; sudo mkdir -p "+quoted+" && sudo chown \"$(id -u):$(id -g)\" "+quoted); err != nil {
		return errors.New("无法在 Cage 中准备项目目录")
	}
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
	// Present shared files as owned by the guest user. Host UID/GID values differ
	// across platforms and otherwise make Git reject an explicitly shared repo.
	cache := s.preferences().ProjectFileCache
	script := "exec sshfs :/ " + quoted + " -o " + projectShareOptions(cache)
	cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-T", s.deps.Guest.SSHTarget(), "--", script)
	share, err := startProjectTransport(cmd, path)
	if err != nil {
		return err
	}
	probeGuest := strings.TrimRight(guestDir, "/") + "/" + filepath.Base(probe.Name())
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
	s.mu.Lock()
	if s.projectShares == nil {
		s.projectShares = map[string]*projectShare{}
	}
	s.projectShares[path] = share
	s.mu.Unlock()
	return nil
}

func projectShareOptions(cache bool) string {
	options := `slave,allow_other,cache=no,nodev,nosuid,uid="$(id -u)",gid="$(id -g)"`
	if cache {
		options += fmt.Sprintf(",entry_timeout=%d,attr_timeout=%d", projectFileCacheSeconds, projectFileCacheSeconds)
	}
	return options
}

func (s *Service) refreshProjectFiles(c *gin.Context) {
	if s.windowsProfile() != nil || s.macosProfile() != nil {
		core.AbortError(c, http.StatusConflict, "此环境的项目文件始终直接读取，无需刷新")
		return
	}
	if s.closing() || !s.ready() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪，请稍后重试")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	// Unused directory entries and inodes of every filesystem; nothing is lost.
	if _, err := s.deps.Guest.Guest(ctx, "echo 2 | sudo -n tee /proc/sys/vm/drop_caches >/dev/null"); err != nil {
		core.AbortError(c, http.StatusBadGateway, "项目文件未能刷新，请稍后重试")
		return
	}
	c.JSON(http.StatusOK, RefreshProjectFilesResponse{Refreshed: true})
}

type sharedProjects struct {
	Paths  []string            `json:"paths"`
	Groups []core.ProjectGroup `json:"groups,omitempty"`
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
	return s.appendClientMounts(paths), nil
}

// ProjectWorkspace resolves path to an already-authorized host directory or live client mount.
func (s *Service) ProjectWorkspace(path string) (string, error) {
	if path == "" {
		path = s.workspace()
	}
	if s.IsClientMountPath(path) {
		return s.clientMountWorkspace(path)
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
	for _, p := range saved.Paths {
		if p == path {
			return nil
		}
	}
	saved.Paths = append(saved.Paths, path)
	return core.WritePrivate(filepath.Join(s.profile(), "projects.json"), saved)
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

// CloseProjectShares tears down all active host-to-guest project transports and ephemeral client mounts.
func (s *Service) CloseProjectShares() {
	s.closeClientMounts()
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
