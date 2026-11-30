package projects

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// RemoveProjectRequest binds POST /api/projects/remove request payloads.
type RemoveProjectRequest struct {
	Workspace string `json:"workspace"`
}

// RemoveProjectResponse returns the fallback active workspace after removing a project.
type RemoveProjectResponse struct {
	Workspace            string   `json:"workspace"`
	PendingRestartRevoke bool     `json:"pending_restart_revoke,omitempty"`
	PendingRevoke        []string `json:"pending_revoke,omitempty"`
}

func (s *Service) removeProject(c *gin.Context) {
	var input RemoveProjectRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		core.AbortError(c, http.StatusConflict, "另一个操作仍在进行，请稍候")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if s.closing() || s.busy() {
		core.AbortError(c, http.StatusConflict, "环境正在处理其他操作，请稍后重试")
		return
	}
	ready := s.ready()
	preferences := s.preferences()
	path := input.Workspace
	if path == "" {
		core.AbortError(c, http.StatusBadRequest, "请选择已添加的项目")
		return
	}
	projects, err := s.ProjectPaths()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	matched := ""
	for _, candidate := range projects {
		if equalProjectPath(candidate, path) {
			matched = candidate
			break
		}
	}
	if matched == "" {
		c.JSON(http.StatusOK, RemoveProjectResponse{Workspace: s.workspace()})
		return
	}
	path = matched
	if !ready {
		running, err := core.ControllerVMState(s.profile())
		if err != nil || running {
			core.AbortError(c, http.StatusConflict, "环境仍在运行或运行状态无法确认。请恢复连接，或保存工作并停止环境后再移除项目。")
			return
		}
	}
	folders, err := s.ProjectFolders(path)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	checkFolders := slices.Clone(folders)
	for _, dep := range s.collectDependentChildren(folders) {
		if !containsProjectPath(checkFolders, dep) {
			checkFolders = append(checkFolders, dep)
		}
	}
	if err := s.checkProjectFoldersIdle(c.Request.Context(), checkFolders, ready); err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	var saved sharedProjects
	filename := filepath.Join(s.profile(), "projects.json")
	data, err := os.ReadFile(filename)
	if err == nil {
		err = json.Unmarshal(data, &saved)
	}
	if err != nil && !os.IsNotExist(err) {
		core.RequestError(c, s.logger, err)
		return
	}
	if containsProjectPath(folders, preferences.Workspace) {
		// Preserve a legacy current grant before changing the selection. If a
		// later write fails, a retry can still find and remove this project.
		if !containsProjectPath(saved.Paths, preferences.Workspace) {
			saved.Paths = append(saved.Paths, preferences.Workspace)
			if err = core.WritePrivate(filename, saved); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
		}
		nextWorkspace := ""
		for _, project := range projects {
			if !containsProjectPath(folders, project) {
				nextWorkspace = project
				break
			}
		}
		if s.deps.Prefs != nil {
			if err = s.deps.Prefs.SaveWorkspace(nextWorkspace); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
		}
	}
	deleteProject := func(value string) bool { return containsProjectPath(folders, value) }
	saved.Paths = slices.DeleteFunc(saved.Paths, deleteProject)
	saved.Groups = slices.DeleteFunc(saved.Groups, func(g core.ProjectGroup) bool { return containsProjectPath(folders, g.Workspace) })
	virtioDetached := s.detachProjectFolders(folders)
	if len(virtioDetached) > 0 {
		for _, folder := range virtioDetached {
			if !containsProjectPath(saved.PendingRevoke, folder) {
				saved.PendingRevoke = append(saved.PendingRevoke, folder)
			}
		}
	}
	if err = core.WritePrivate(filename, saved); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if s.deps.OnProjectsChanged != nil {
		s.deps.OnProjectsChanged(slices.Clone(folders))
	}
	c.JSON(http.StatusOK, RemoveProjectResponse{
		Workspace:            s.workspace(),
		PendingRestartRevoke: len(saved.PendingRevoke) > 0,
		PendingRevoke:        saved.PendingRevoke,
	})
}

func (s *Service) checkProjectFoldersIdle(ctx context.Context, folders []string, ready bool) error {
	if len(folders) == 0 {
		return nil
	}
	projects, err := s.ProjectPaths()
	if err != nil {
		return err
	}
	if s.deps.Terminal != nil {
		for _, terminal := range s.deps.Terminal.TerminalSnapshots() {
			ws, _ := terminal["workspace"].(string)
			if containsProjectPath(folders, ws) && terminal["closed"] != true {
				return errors.New("请先关闭此项目的终端，再移除项目。会话历史会保留。")
			}
		}
	}
	if s.deps.Mobile != nil {
		if err := s.deps.Mobile.CheckFoldersIdle(ctx, projects, folders, ready); err != nil {
			return err
		}
	}
	if ready && s.deps.Browser != nil {
		body, err := s.deps.Browser.BrowserAction(ctx, "tabs", nil)
		var browser struct {
			Tabs []struct {
				Kind      string `json:"kind"`
				Workspace string `json:"workspace"`
			} `json:"tabs"`
		}
		if err != nil || json.Unmarshal(body, &browser) != nil || browser.Tabs == nil {
			return errors.New("暂时无法核对文件编辑器。请恢复浏览器连接，或保存工作并停止环境后再移除项目。")
		}
		for _, tab := range browser.Tabs {
			if tab.Kind == "editor" && containsProjectPath(folders, tab.Workspace) {
				return errors.New("请先保存文件并关闭此项目的编辑器，再移除项目。")
			}
		}
	}
	return nil
}

func comparePathDepth(a, b string) int {
	da := strings.Count(filepath.ToSlash(filepath.Clean(a)), "/")
	db := strings.Count(filepath.ToSlash(filepath.Clean(b)), "/")
	if c := cmp.Compare(da, db); c != 0 {
		return c
	}
	if c := cmp.Compare(len(a), len(b)); c != 0 {
		return c
	}
	return cmp.Compare(a, b)
}

// collectDependentChildrenLocked returns all live bind-mounted descendants whose
// parentBindFrom chain leads back to any folder in folders, excluding folders themselves.
// Results are ordered shallow-to-deep (parents before nested children).
// Callers must hold s.mu.
func (s *Service) collectDependentChildrenLocked(folders []string) []string {
	if len(folders) == 0 || len(s.projectShares) == 0 {
		return nil
	}
	removingSet := make(map[string]struct{}, len(folders))
	affectedParents := make(map[string]struct{}, len(folders))
	for _, folder := range folders {
		removingSet[folder] = struct{}{}
		affectedParents[folder] = struct{}{}
	}

	var result []string
	for {
		var layer []string
		for p, share := range s.projectShares {
			if share == nil || share.parentBindFrom == "" {
				continue
			}
			if _, inRemoving := removingSet[p]; inRemoving {
				continue
			}
			if _, alreadyAffected := affectedParents[p]; alreadyAffected {
				continue
			}
			if _, parentRemoved := affectedParents[share.parentBindFrom]; parentRemoved {
				layer = append(layer, p)
			}
		}
		if len(layer) == 0 {
			break
		}
		slices.SortFunc(layer, comparePathDepth)
		for _, p := range layer {
			affectedParents[p] = struct{}{}
			result = append(result, p)
		}
	}
	return result
}

func (s *Service) collectDependentChildren(folders []string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.collectDependentChildrenLocked(folders)
}

func (s *Service) detachProjectFolders(folders []string) []string {
	type detachedEntry struct {
		folder string
		share  *projectShare
	}

	var (
		dependentChildren []detachedEntry
		bindTargets       []detachedEntry
		otherTargets      []detachedEntry
	)

	s.mu.Lock()
	// Find any live child bind mounts whose ancestor is being detached, including
	// transitive descendants, ordered shallow-to-deep.
	depFolders := s.collectDependentChildrenLocked(folders)
	for _, p := range depFolders {
		share := s.projectShares[p]
		delete(s.projectShares, p)
		dependentChildren = append(dependentChildren, detachedEntry{folder: p, share: share})
	}

	for _, folder := range folders {
		share := s.projectShares[folder]
		delete(s.projectShares, folder)
		entry := detachedEntry{folder: folder, share: share}
		if share != nil && share.parentBindFrom != "" {
			bindTargets = append(bindTargets, entry)
		} else {
			otherTargets = append(otherTargets, entry)
		}
	}
	s.mu.Unlock()

	// Unmount deepest bind targets first before shallower ones.
	slices.SortFunc(bindTargets, func(a, b detachedEntry) int {
		return comparePathDepth(b.folder, a.folder)
	})

	unmountInGuest := func(guestDir string) {
		if guestDir == "" || !s.ready() || s.deps.Guest == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		s.unmountGuestProjectDir(ctx, guestDir)
	}

	// 1. Unmount surviving child bind mounts deepest-first before removing their parent mount.
	for i := len(dependentChildren) - 1; i >= 0; i-- {
		dep := dependentChildren[i]
		if dep.share != nil {
			dep.share.close()
			unmountInGuest(dep.share.guestDir)
		}
	}

	// 2. Detach removed folders (bind children first, then parent / standalone shares).
	var virtioDetached []string
	orderedTargets := append(bindTargets, otherTargets...)
	for _, entry := range orderedTargets {
		folder := entry.folder
		share := entry.share
		if share != nil {
			share.close()
			if share.virtiofs {
				unmountInGuest(share.guestDir)
				switch {
				case share.hotplugTag != "":
					if err := s.releaseHotplugSlot(share.hotplugTag, folder); err != nil && !errors.Is(err, errHotplugSlotNotFound) {
						s.logger.Warn("failed to release virtiofs hotplug slot; marking pending revoke",
							slog.String("path", folder),
							slog.String("tag", share.hotplugTag),
							slog.Any("error", err),
						)
						virtioDetached = append(virtioDetached, folder)
					}
				case share.parentBindFrom != "":
					// Child bind mounts are not static lima.yaml mounts and are already unmounted in guest.
				default:
					// Static boot-time virtiofs mount remains listed in lima.yaml until VM restart.
					virtioDetached = append(virtioDetached, folder)
				}
			}
		}
		s.setProjectError(folder, nil)
	}

	// 3. Re-mount surviving authorized child projects shallow-to-deep so intermediate
	// ancestors mount first and deeper grandchildren reuse them via Layer 1 bind.
	if s.ready() && !s.closing() && s.deps.Guest != nil {
		for _, dep := range dependentChildren {
			if err := s.EnsureProjectShare(dep.folder); err != nil {
				s.logger.Warn("failed to re-mount surviving child project after parent removal",
					slog.String("path", dep.folder),
					slog.Any("error", err),
				)
			}
		}
	}

	return virtioDetached
}

func (s *Service) replaceRemovedWorkspace(removed []string, replacement string) error {
	if !containsProjectPath(removed, s.preferences().Workspace) {
		return nil
	}
	if s.deps.Prefs != nil {
		return s.deps.Prefs.SaveWorkspace(replacement)
	}
	return nil
}
