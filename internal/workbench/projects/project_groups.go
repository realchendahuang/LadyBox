package projects

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) readSharedProjects() (sharedProjects, error) {
	var saved sharedProjects
	path := filepath.Join(s.profile(), "projects.json")
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return saved, nil
	}
	if err != nil {
		return saved, err
	}
	if cage.IsEmptyJSON(data) {
		if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
			return saved, qErr
		}
		return sharedProjects{}, nil
	}
	if err = json.Unmarshal(data, &saved); err != nil {
		if cage.IsCorruptJSON(err) {
			if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
				return saved, qErr
			}
			return sharedProjects{}, nil
		}
		return sharedProjects{}, err
	}
	return saved, nil
}

func findMatchingProjectPath(list []string, target string) (string, bool) {
	for _, item := range list {
		if equalProjectPath(item, target) {
			return item, true
		}
	}
	return "", false
}

// ProjectGroups returns all configured multi-folder groups alongside ungrouped standalone grants.
func (s *Service) ProjectGroups() ([]core.ProjectGroup, error) {
	saved, err := s.readSharedProjects()
	if err != nil {
		return nil, err
	}
	paths, err := s.ProjectPaths()
	if err != nil {
		return nil, err
	}
	groups := []core.ProjectGroup{}
	covered := []string{}
	for _, group := range saved.Groups {
		canonicalWorkspace, ok := findMatchingProjectPath(paths, group.Workspace)
		if !ok {
			continue
		}
		group.Workspace = canonicalWorkspace
		folders := []string{canonicalWorkspace}
		for _, folder := range group.Folders {
			canonicalFolder, ok := findMatchingProjectPath(paths, folder)
			if ok && !containsProjectPath(folders, canonicalFolder) {
				folders = append(folders, canonicalFolder)
			}
		}
		group.Folders = folders
		groups = append(groups, group)
		for _, folder := range folders {
			if !containsProjectPath(covered, folder) {
				covered = append(covered, folder)
			}
		}
	}
	for _, p := range paths {
		if !containsProjectPath(covered, p) {
			groups = append(groups, core.ProjectGroup{Workspace: p, Name: filepath.Base(p), Folders: []string{p}})
		}
	}
	return groups, nil
}

// ProjectFolders returns the full folder slice of the project group containing workspace.
func (s *Service) ProjectFolders(workspace string) ([]string, error) {
	groups, err := s.ProjectGroups()
	if err != nil {
		return nil, err
	}
	for _, group := range groups {
		if containsProjectPath(group.Folders, workspace) {
			return group.Folders, nil
		}
	}
	return []string{workspace}, nil
}

// ProjectAdditionalDirectories resolves guest paths for sibling folders in workspace's project group.
func (s *Service) ProjectAdditionalDirectories(workspace string) ([]string, error) {
	folders, err := s.ProjectFolders(workspace)
	if err != nil {
		return nil, err
	}
	var directories []string
	for _, folder := range folders {
		if equalProjectPath(folder, workspace) {
			continue
		}
		if _, err := s.ProjectWorkspace(folder); err != nil {
			return nil, err
		}
		directory := s.CLIWorkspace(folder)
		directories = append(directories, directory)
	}
	return directories, nil
}

func (s *Service) projectConnectionError(c *gin.Context, err error) {
	var failure *core.ProjectShareError
	if errors.As(err, &failure) && failure.Recovery != "" {
		core.AbortErrorWithRecovery(c, http.StatusBadRequest, "project_share_failed", failure.Message, failure.Recovery)
		return
	}
	core.RequestError(c, s.logger, err)
}

func (s *Service) saveProject(c *gin.Context) {
	var input core.ProjectGroup
	if !core.ReadJSON(c, &input) {
		return
	}
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 100 || strings.ContainsAny(input.Name, "\x00\r\n") || len(input.Folders) == 0 || len(input.Folders) > 32 {
		core.AbortError(c, http.StatusBadRequest, "请填写项目名称，并添加 1–32 个文件夹")
		return
	}
	if !s.LockProjectOperation(c.Request.Context()) {
		core.AbortError(c, http.StatusConflict, "另一个操作仍在进行，请稍候")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if s.closing() || !s.ready() || s.busy() {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪或正在处理其他操作，请稍后重试")
		return
	}
	saved, err := s.readSharedProjects()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	groups, err := s.ProjectGroups()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	// Validate every directory before opening any transport, including aliases.
	folders := []string{}
	for _, folder := range input.Folders {
		path, err := core.ValidateWorkspace(folder, s.profile())
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		if !containsProjectPath(folders, path) {
			folders = append(folders, path)
		}
	}
	var previous *core.ProjectGroup
	if input.Workspace != "" {
		for _, group := range groups {
			if equalProjectPath(group.Workspace, input.Workspace) {
				value := group
				previous = &value
				input.Workspace = group.Workspace
				break
			}
		}
		if previous == nil || !containsProjectPath(folders, input.Workspace) {
			core.AbortError(c, http.StatusBadRequest, "请保留项目的默认文件夹，以继续使用已有会话历史")
			return
		}
	} else {
		input.Workspace = folders[0]
		if slices.ContainsFunc(saved.Groups, func(g core.ProjectGroup) bool { return equalProjectPath(g.Workspace, input.Workspace) }) {
			core.AbortError(c, http.StatusBadRequest, "默认文件夹已属于现有项目，请选择编辑该项目")
			return
		}
	}
	for _, group := range groups {
		if equalProjectPath(group.Workspace, input.Workspace) {
			continue
		}
		for _, folder := range folders {
			// An existing single-folder project can join this group. Named or
			// multi-folder groups must be edited explicitly to avoid stealing them.
			if containsProjectPath(group.Folders, folder) && slices.ContainsFunc(saved.Groups, func(g core.ProjectGroup) bool { return equalProjectPath(g.Workspace, group.Workspace) }) {
				core.AbortError(c, http.StatusBadRequest, "文件夹已绑定到项目“"+group.Name+"”，请先从该项目解绑")
				return
			}
		}
	}
	removed := []string{}
	if previous != nil {
		for _, folder := range previous.Folders {
			if !containsProjectPath(folders, folder) {
				removed = append(removed, folder)
			}
		}
	}
	var affected []string
	if len(removed) > 0 {
		affected = slices.Clone(previous.Folders)
		for _, dep := range s.collectDependentChildren(removed) {
			if !containsProjectPath(affected, dep) {
				affected = append(affected, dep)
			}
		}
	}
	if err := s.checkProjectFoldersIdle(c.Request.Context(), affected, true); err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	// Failed creation must not leave new, invisible directory transports alive.
	s.mu.Lock()
	initialShares := make(map[string]*projectShare, len(folders))
	for _, folder := range folders {
		initialShares[folder] = s.projectShares[folder]
	}
	s.mu.Unlock()
	committed := false
	defer func() {
		if committed {
			return
		}
		var created []string
		s.mu.Lock()
		for _, folder := range folders {
			if initialShares[folder] == nil && s.projectShares[folder] != nil {
				created = append(created, folder)
			}
		}
		s.mu.Unlock()
		s.detachProjectFolders(created)
	}()
	for _, folder := range folders {
		if err := s.EnsureProjectShare(folder); err != nil {
			s.projectConnectionError(c, err)
			return
		}
	}
	input.Folders = append([]string{input.Workspace}, slices.DeleteFunc(slices.Clone(folders), func(p string) bool { return equalProjectPath(p, input.Workspace) })...)
	// Preserve the legacy current grant even when it was never in paths.
	paths, err := s.ProjectPaths()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	saved.Paths = slices.DeleteFunc(paths, func(p string) bool { return containsProjectPath(removed, p) })
	saved.PendingRevoke = slices.DeleteFunc(saved.PendingRevoke, func(p string) bool { return containsProjectPath(folders, p) })
	for _, folder := range folders {
		if !containsProjectPath(saved.Paths, folder) {
			saved.Paths = append(saved.Paths, folder)
		}
	}
	index := slices.IndexFunc(saved.Groups, func(g core.ProjectGroup) bool { return equalProjectPath(g.Workspace, input.Workspace) })
	if index >= 0 {
		saved.Groups[index] = input
	} else {
		saved.Groups = append(saved.Groups, input)
	}
	// A removed member may be the legacy current selection. Change it before
	// dropping its grant so ProjectPaths cannot resurrect it.
	if err := s.replaceRemovedWorkspace(removed, input.Workspace); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	virtioDetached := s.detachProjectFolders(removed)
	for _, folder := range virtioDetached {
		if !containsProjectPath(saved.PendingRevoke, folder) {
			saved.PendingRevoke = append(saved.PendingRevoke, folder)
		}
	}
	if err := core.WritePrivate(filepath.Join(s.profile(), "projects.json"), saved); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	committed = true
	if s.deps.OnProjectsChanged != nil {
		s.deps.OnProjectsChanged(slices.Clone(removed))
	}
	c.JSON(http.StatusOK, input)
}
