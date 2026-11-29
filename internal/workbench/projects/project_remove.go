package projects

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"

	"al.essio.dev/pkg/shellescape"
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
	if !slices.Contains(projects, path) {
		c.JSON(http.StatusOK, RemoveProjectResponse{Workspace: s.workspace()})
		return
	}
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
	if err := s.checkProjectFoldersIdle(c.Request.Context(), folders, ready); err != nil {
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
	if slices.Contains(folders, preferences.Workspace) {
		// Preserve a legacy current grant before changing the selection. If a
		// later write fails, a retry can still find and remove this project.
		if !slices.Contains(saved.Paths, preferences.Workspace) {
			saved.Paths = append(saved.Paths, preferences.Workspace)
			if err = core.WritePrivate(filename, saved); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
		}
		nextWorkspace := ""
		for _, project := range projects {
			if !slices.Contains(folders, project) {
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
	deleteProject := func(value string) bool { return slices.Contains(folders, value) }
	saved.Paths = slices.DeleteFunc(saved.Paths, deleteProject)
	saved.Groups = slices.DeleteFunc(saved.Groups, func(g core.ProjectGroup) bool { return slices.Contains(folders, g.Workspace) })
	virtioDetached := s.detachProjectFolders(folders)
	if len(virtioDetached) > 0 {
		for _, folder := range virtioDetached {
			if !slices.Contains(saved.PendingRevoke, folder) {
				saved.PendingRevoke = append(saved.PendingRevoke, folder)
			}
		}
	}
	if err = core.WritePrivate(filename, saved); err != nil {
		core.RequestError(c, s.logger, err)
		return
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
			if slices.Contains(folders, ws) && terminal["closed"] != true {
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
			if tab.Kind == "editor" && slices.Contains(folders, tab.Workspace) {
				return errors.New("请先保存文件并关闭此项目的编辑器，再移除项目。")
			}
		}
	}
	return nil
}

func (s *Service) detachProjectFolders(folders []string) []string {
	var virtioDetached []string
	for _, folder := range folders {
		s.mu.Lock()
		share := s.projectShares[folder]
		delete(s.projectShares, folder)
		s.mu.Unlock()
		if share != nil {
			share.close()
			if share.virtiofs {
				virtioDetached = append(virtioDetached, folder)
				if share.guestDir != "" && s.ready() && s.deps.Guest != nil {
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					quoted := shellescape.Quote(share.guestDir)
					hooks := shellescape.Quote(share.guestDir + "/.git/hooks")
					cfg := shellescape.Quote(share.guestDir + "/.git/config")
					cmd := "for p in " + hooks + " " + cfg + `; do if findmnt -n --mountpoint "$p" >/dev/null 2>&1; then sudo -n umount -l "$p" 2>/dev/null || true; fi; done; ` +
						"if findmnt -n --mountpoint " + quoted + " >/dev/null 2>&1; then sudo -n umount -l " + quoted + " 2>/dev/null || true; fi"
					_, _ = s.deps.Guest.Guest(ctx, cmd)
					cancel()
				}
			}
		}
		s.setProjectError(folder, nil)
	}
	return virtioDetached
}

func (s *Service) replaceRemovedWorkspace(removed []string, replacement string) error {
	if !slices.Contains(removed, s.preferences().Workspace) {
		return nil
	}
	if s.deps.Prefs != nil {
		return s.deps.Prefs.SaveWorkspace(replacement)
	}
	return nil
}
