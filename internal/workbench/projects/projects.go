package projects

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var _ core.ProjectResolver = (*Service)(nil)

// ErrJobsClosed matches workbench shutdown error when shares are modified during teardown.
var ErrJobsClosed = errors.New("后台正在更新，请重新打开 LadyBox。")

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
	Runtime           core.RuntimeContext
	Prefs             core.PreferencesProvider
	Auth              core.AuthProvider
	Jobs              core.JobLauncher
	Guest             core.GuestExecutor
	Proxy             core.ProxyGateController
	Browser           core.BrowserController
	Terminal          core.TerminalInspector
	Mobile            core.MobileCoordinator
	Assets            core.EmbeddedAssets
	Profile           string
	Logger            *slog.Logger
	OnProjectsChanged func(removed []string)
}

// Service owns project authorizations, groups, and host-to-guest VirtioFS project mounts.
type Service struct {
	deps                  Deps
	logger                *slog.Logger
	mu                    sync.Mutex
	projectShares         map[string]*projectShare
	projectErrors         []core.ProjectShareError
	hotplugClientOverride virtioFSHotplugClient
	cleanupWG             sync.WaitGroup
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

// Close terminates all active project shares.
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
	projectsGroup.GET("/git-override", openapi.Operation{
		OperationID: "getGuestGitIdentity",
		Summary:     "Read the persisted guest-only virtual Git author identity override, if configured",
		Tags:        []string{"projects"},
		Response:    GitOverrideStatusResponse{},
	}, s.handleGetGitOverride)
	projectsGroup.POST("/git-override", openapi.Operation{
		OperationID: "overrideGuestGitIdentity",
		Summary:     "Configure a guest-only virtual Git author name/email without modifying host repository files",
		Tags:        []string{"projects"},
		Request:     GitOverrideRequest{},
		Response:    GitOverrideResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusServiceUnavailable, http.StatusBadGateway},
	}, s.handleGitOverride)
	projectsGroup.DELETE("/git-override", openapi.Operation{
		OperationID: "clearGuestGitIdentity",
		Summary:     "Clear the guest-only virtual Git author identity override without modifying host repository files",
		Tags:        []string{"projects"},
		Response:    GitOverrideClearResponse{},
		Errors:      []int{http.StatusServiceUnavailable, http.StatusBadGateway},
	}, s.handleClearGitOverride)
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
	if equalProjectPath(raw, s.environmentDir()) {
		return path.Join(s.linuxWorkHome(), "Workspace")
	}
	return linuxProjectPath(s.linuxWorkHome(), raw)
}

func equalProjectPath(a, b string) bool {
	if a == "" || b == "" {
		return a == b
	}
	return paths.Equal(paths.Host(filepath.Clean(a)), paths.Host(filepath.Clean(b)))
}

func containsProjectPath(list []string, target string) bool {
	for _, item := range list {
		if equalProjectPath(item, target) {
			return true
		}
	}
	return false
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
			if !equalProjectPath(folder, path) {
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
	if input.Add && s.deps.OnProjectsChanged != nil {
		s.deps.OnProjectsChanged(nil)
	}
	c.JSON(http.StatusOK, OpenProjectResponse{Workspace: workspace})
}

type projectShare struct {
	done           chan struct{}
	once           sync.Once
	virtiofs       bool
	guestDir       string
	hotplugTag     string
	parentBindFrom string
}

func (p *projectShare) stop() {
	p.once.Do(func() {
		if p.done != nil {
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
	if equalProjectPath(path, s.environmentDir()) {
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
	probeName := filepath.Base(probe.Name())
	probeGuest := strings.TrimRight(guestDir, "/") + "/" + probeName
	// 1. Reuse an already-mounted direct or bind virtiofs share (e.g. static vz.json or prior session after cage serve restart).
	if virtiofsReady, mountSource, err := s.verifyVirtioFSProjectMount(ctx, quoted, probeGuest, challenge); err != nil {
		return err
	} else if virtiofsReady {
		if err := s.protectGuestGitPaths(ctx, path, guestDir); err != nil {
			return err
		}
		baseTag, bindRel, isBind := parseVirtioFSBindSource(mountSource)
		var hotplugTag, parentBindFrom string
		if isBind {
			var parentGuestDir, relSubpath string
			parentBindFrom, parentGuestDir, relSubpath = s.recoverParentBindFrom(ctx, path, baseTag, bindRel)
			if parentGuestDir != "" && relSubpath != "" {
				parentSubGuest := strings.TrimRight(parentGuestDir, "/") + "/" + relSubpath
				if parentSubGuest != guestDir {
					if err := s.protectGuestGitPaths(ctx, path, parentSubGuest); err != nil {
						return err
					}
				}
			}
		} else {
			hotplugTag = s.lookupHotplugTagForPath(ctx, path)
		}
		s.mu.Lock()
		if s.projectShares == nil {
			s.projectShares = map[string]*projectShare{}
		}
		s.projectShares[path] = &projectShare{
			virtiofs:       true,
			guestDir:       guestDir,
			hotplugTag:     hotplugTag,
			parentBindFrom: parentBindFrom,
			done:           make(chan struct{}),
		}
		s.mu.Unlock()
		return nil
	}
	// 2. Layer 1: reuse an already-mounted ancestor virtiofs share via atomic guest bind mount (0 slots, instant).
	if share, err := s.tryMountParentVirtioFSBind(ctx, path, guestDir, probeName, challenge); err != nil {
		return err
	} else if share != nil {
		s.mu.Lock()
		if s.projectShares == nil {
			s.projectShares = map[string]*projectShare{}
		}
		s.projectShares[path] = share
		s.mu.Unlock()
		return nil
	}
	// 3. Layer 2: allocate a macOS native VirtioFS hotplug slot via hostagent (0 restart for arbitrary paths).
	if share, err := s.tryMountHotplugVirtioFS(ctx, path, guestDir, probeName, challenge); err != nil {
		return err
	} else if share != nil {
		s.mu.Lock()
		if s.projectShares == nil {
			s.projectShares = map[string]*projectShare{}
		}
		s.projectShares[path] = share
		s.mu.Unlock()
		return nil
	}
	// Unmount any stale residual virtiofs/bind mount before returning the VirtioFS-only error.
	s.unmountGuestProjectDir(ctx, guestDir)
	return errors.New("当前 macOS 原生模式仅支持 VirtioFS 挂载，请重启环境或释放闲置项目槽位后重试")
}

var gitScanSkipDirs = map[string]struct{}{
	"node_modules": {},
	".venv":        {},
	"__pycache__":  {},
	"target":       {},
	"dist":         {},
	"build":        {},
	".cache":       {},
}

// hasAnyGitEntry reports whether hostPath or any subdirectory up to maxDepth
// contains a .git directory or symlink.
func hasAnyGitEntry(hostPath string, maxDepth int) bool {
	if _, err := os.Lstat(filepath.Join(hostPath, ".git")); err == nil {
		return true
	}
	if maxDepth <= 0 {
		return false
	}
	entries, err := os.ReadDir(hostPath)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == ".git" {
			return true
		}
		if _, skip := gitScanSkipDirs[name]; skip {
			continue
		}
		// Never traverse symlinks.
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		if hasAnyGitEntry(filepath.Join(hostPath, name), maxDepth-1) {
			return true
		}
	}
	return false
}

// protectGuestGitPaths applies and verifies read-only bind masks over .git/hooks
// and .git/config (including direct child repos up to depth 2) to block guest-to-host RCE.
func (s *Service) protectGuestGitPaths(ctx context.Context, hostPath, guestDir string) error {
	if s.deps.Guest == nil || strings.TrimSpace(guestDir) == "" {
		return nil
	}
	if !hasAnyGitEntry(hostPath, 2) {
		return nil
	}
	out, err := s.deps.Guest.Guest(ctx, buildProtectGitTreeCommand(guestDir))
	if err != nil {
		s.logger.Error("protect guest .git paths failed",
			slog.String("path", hostPath),
			slog.String("guest_dir", guestDir),
			slog.String("output", strings.TrimSpace(string(out))),
			slog.Any("error", err),
		)
		return errGitProtectFailed
	}
	return nil
}

func (s *Service) verifyVirtioFSProjectMount(ctx context.Context, quotedGuestDir, probeGuest, challenge string) (bool, string, error) {
	if s.deps.Guest == nil {
		return false, "", nil
	}
	checkCmd := `line="$(findmnt -n -o FSTYPE,SOURCE --mountpoint ` + quotedGuestDir + ` 2>/dev/null | tail -n 1)"; ` +
		`fstype="${line%% *}"; ` +
		`if [ "$fstype" = virtiofs ] && [ "$(cat -- ` + shellescape.Quote(probeGuest) + ` 2>/dev/null)" = ` + shellescape.Quote(challenge) + ` ]; then printf '%s\n' "$line"; fi`
	out, err := s.deps.Guest.Guest(ctx, checkCmd)
	if err != nil {
		return false, "", nil
	}
	trimmed := strings.TrimSpace(string(out))
	if trimmed == "virtiofs" {
		return true, "", nil
	}
	if strings.HasPrefix(trimmed, "virtiofs ") {
		return true, strings.TrimSpace(strings.TrimPrefix(trimmed, "virtiofs ")), nil
	}
	return false, "", nil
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

// ProjectMountModes returns the active mount transport ("virtiofs")
// for each live shared project path.
func (s *Service) ProjectMountModes() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.projectShares) == 0 {
		return nil
	}
	modes := make(map[string]string, len(s.projectShares))
	for p, share := range s.projectShares {
		if share == nil {
			continue
		}
		select {
		case <-share.done:
			continue
		default:
		}
		modes[p] = "virtiofs"
	}
	if len(modes) == 0 {
		return nil
	}
	return modes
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
	projectList := []string{}
	current := s.preferences().Workspace
	for _, p := range append(saved.Paths, current) {
		found := p == ""
		for _, existing := range projectList {
			found = found || equalProjectPath(p, existing)
		}
		if !found {
			projectList = append(projectList, p)
		}
	}
	return projectList, nil
}

// ProjectWorkspace resolves path to an already-authorized host directory.
func (s *Service) ProjectWorkspace(path string) (string, error) {
	if path == "" {
		path = s.workspace()
	}
	projectList, err := s.ProjectPaths()
	if err != nil {
		return "", errors.New("无法读取项目列表，请检查项目配置")
	}
	for _, authorized := range projectList {
		if equalProjectPath(path, authorized) {
			return core.ValidateWorkspace(authorized, s.profile())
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
		if equalProjectPath(p, path) {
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
		if !equalProjectPath(item, target) {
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
			found = found || equalProjectPath(p, current)
		}
		if !found {
			saved.Paths = append(saved.Paths, current)
		}
	}
	// Restore ancestor paths before nested descendants so child projects can
	// reuse a parent virtiofs mount via Layer 1 bind without consuming extra slots.
	restoreOrder := slices.Clone(saved.Paths)
	slices.SortStableFunc(restoreOrder, func(a, b string) int {
		da := strings.Count(filepath.ToSlash(filepath.Clean(a)), "/")
		db := strings.Count(filepath.ToSlash(filepath.Clean(b)), "/")
		if c := cmp.Compare(da, db); c != 0 {
			return c
		}
		return cmp.Compare(len(a), len(b))
	})
	var failures []core.ProjectShareError
	for _, p := range restoreOrder {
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
	s.cleanupWG.Wait()
}
