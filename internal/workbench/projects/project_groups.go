package projects

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) readSharedProjects() (sharedProjects, error) {
	var saved sharedProjects
	data, err := os.ReadFile(filepath.Join(s.profile(), "projects.json"))
	if os.IsNotExist(err) {
		return saved, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &saved)
	}
	return saved, err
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
	covered := map[string]bool{}
	for _, group := range saved.Groups {
		if !slices.Contains(paths, group.Workspace) {
			continue
		}
		folders := []string{group.Workspace}
		for _, folder := range group.Folders {
			if slices.Contains(paths, folder) && !slices.Contains(folders, folder) {
				folders = append(folders, folder)
			}
		}
		group.Folders = folders
		groups = append(groups, group)
		for _, folder := range folders {
			covered[folder] = true
		}
	}
	for _, p := range paths {
		if !covered[p] {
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
		if slices.Contains(group.Folders, workspace) {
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
		if folder == workspace {
			continue
		}
		if _, err := s.ProjectWorkspace(folder); err != nil {
			return nil, err
		}
		directory := s.CLIWorkspace(folder)
		if s.windowsProfile() != nil {
			binding, err := s.windowsProjectForHost(folder)
			if err != nil {
				return nil, err
			}
			directory = binding.Path
		}
		directories = append(directories, directory)
	}
	return directories, nil
}

// Saving and opening share the macOS approval flow. Approval never persists a
// partial group; the caller retries the complete request after GUI approval.
func (s *Service) projectConnectionError(c *gin.Context, err error, folder string) {
	if errors.Is(err, ErrMacOSProjectApproval) {
		if canonical, pathErr := core.ValidateWorkspace(folder, s.profile()); pathErr == nil {
			folder = canonical
		}
		folders, _ := s.ProjectFolders(folder)
		s.mu.Lock()
		for _, member := range folders {
			if share := s.projectShares[member]; share != nil && share.approval != "" {
				folder = member
				break
			}
		}
		share := s.projectShares[folder]
		grant := ""
		if share != nil {
			grant = share.approval
		}
		s.mu.Unlock()
		if grant != "" && s.deps.Guest != nil {
			ctx, cancel := context.WithTimeout(s.operationContext(), 5*time.Second)
			_, openErr := s.deps.Guest.GuestControl(ctx, "/usr/bin/open -a /Applications/WsProjectAccess.app", "macos-project-approval")
			cancel()
			if openErr == nil {
				c.JSON(http.StatusOK, OpenProjectResponse{Workspace: folder, Approval: grant})
				return
			}
			err = &core.ProjectShareError{Recovery: "project-approval", Message: "未能显示项目授权窗口，请重试"}
		}
	}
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
		if s.IsClientMountPath(folder) {
			core.AbortError(c, http.StatusBadRequest, "临时客户端共享请单独管理")
			return
		}
		path, err := core.ValidateWorkspace(folder, s.profile())
		if err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		if !slices.Contains(folders, path) {
			folders = append(folders, path)
		}
	}
	var previous *core.ProjectGroup
	if input.Workspace != "" {
		for _, group := range groups {
			if group.Workspace == input.Workspace {
				value := group
				previous = &value
				break
			}
		}
		if previous == nil || !slices.Contains(folders, input.Workspace) {
			core.AbortError(c, http.StatusBadRequest, "请保留项目的默认文件夹，以继续使用已有会话历史")
			return
		}
	} else {
		input.Workspace = folders[0]
		if slices.ContainsFunc(saved.Groups, func(g core.ProjectGroup) bool { return g.Workspace == input.Workspace }) {
			core.AbortError(c, http.StatusBadRequest, "默认文件夹已属于现有项目，请选择编辑该项目")
			return
		}
	}
	for _, group := range groups {
		if group.Workspace == input.Workspace {
			continue
		}
		for _, folder := range folders {
			// An existing single-folder project can join this group. Named or
			// multi-folder groups must be edited explicitly to avoid stealing them.
			if slices.Contains(group.Folders, folder) && slices.ContainsFunc(saved.Groups, func(g core.ProjectGroup) bool { return g.Workspace == group.Workspace }) {
				core.AbortError(c, http.StatusBadRequest, "文件夹已绑定到项目“"+group.Name+"”，请先从该项目解绑")
				return
			}
		}
	}
	removed := []string{}
	if previous != nil {
		for _, folder := range previous.Folders {
			if !slices.Contains(folders, folder) {
				removed = append(removed, folder)
			}
		}
	}
	var affected []string
	if len(removed) > 0 {
		affected = previous.Folders
	}
	if err := s.checkProjectFoldersIdle(c.Request.Context(), affected, true); err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	// Failed creation must not leave new, invisible directory transports alive.
	// Keep a pending macOS approval until the same save request is retried.
	s.mu.Lock()
	initialShares := make(map[string]*projectShare, len(folders))
	for _, folder := range folders {
		initialShares[folder] = s.projectShares[folder]
	}
	s.mu.Unlock()
	committed, approving := false, false
	defer func() {
		if committed || approving {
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
			approving = errors.Is(err, ErrMacOSProjectApproval)
			s.projectConnectionError(c, err, folder)
			return
		}
	}
	input.Folders = append([]string{input.Workspace}, slices.DeleteFunc(slices.Clone(folders), func(p string) bool { return p == input.Workspace })...)
	// Preserve the legacy current grant even when it was never in paths.
	paths, err := s.ProjectPaths()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	saved.Paths = slices.DeleteFunc(paths, func(p string) bool { return s.IsClientMountPath(p) || slices.Contains(removed, p) })
	for _, folder := range folders {
		if !slices.Contains(saved.Paths, folder) {
			saved.Paths = append(saved.Paths, folder)
		}
	}
	index := slices.IndexFunc(saved.Groups, func(g core.ProjectGroup) bool { return g.Workspace == input.Workspace })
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
	if err := core.WritePrivate(filepath.Join(s.profile(), "projects.json"), saved); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	committed = true
	s.detachProjectFolders(removed)
	c.JSON(http.StatusOK, input)
}
