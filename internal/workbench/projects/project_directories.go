package projects

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ProjectDirectoriesQuery binds query parameters for GET /api/projects/directories.
type ProjectDirectoriesQuery struct {
	Path string `form:"path" json:"path,omitempty"`
}

// ProjectDirectoryChild describes a single selectable subdirectory entry.
type ProjectDirectoryChild struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// ProjectDirectoriesResponse describes a host directory listing for the project picker UI.
type ProjectDirectoriesResponse struct {
	Path        string                  `json:"path"`
	Parent      string                  `json:"parent"`
	Directories []ProjectDirectoryChild `json:"directories"`
	Selectable  bool                    `json:"selectable"`
}

// Directory browsing lists names without granting a share. The existing
// projects/open operation remains the only authority to add a project.
func (s *Service) projectDirectories(c *gin.Context) {
	path := c.Query("path")
	if path == "" {
		path, _ = os.UserHomeDir()
	}
	if !filepath.IsAbs(path) {
		core.AbortError(c, http.StatusBadRequest, "请选择服务器上的绝对路径")
		return
	}
	real, err := paths.Resolve(path)
	if err != nil {
		core.AbortError(c, http.StatusBadRequest, "服务器目录不存在或无法访问")
		return
	}
	reserved, err := core.PrivateProjectDirectories(s.profile())
	if err == nil {
		var home string
		home, err = os.UserHomeDir()
		if err == nil {
			var other []string
			other, err = core.PrivateProjectDirectories(filepath.Join(home, ".ladybox"))
			reserved = append(reserved, other...)
		}
	}
	if err != nil {
		core.AbortError(c, http.StatusInternalServerError, "无法验证环境存储目录")
		return
	}
	private := func(p string) bool {
		for _, dir := range reserved {
			if cage.StorageContains(dir, p) {
				return true
			}
		}
		return false
	}
	if private(real) {
		core.AbortError(c, http.StatusForbidden, "LadyBox 配置目录不能作为项目浏览")
		return
	}
	directory, err := os.Open(real)
	if err != nil {
		core.AbortError(c, http.StatusForbidden, "无法读取服务器目录")
		return
	}
	defer directory.Close()
	entries, err := directory.ReadDir(2001)
	if err != nil && err != io.EOF {
		core.AbortError(c, http.StatusForbidden, "无法读取服务器目录")
		return
	}
	if len(entries) > 2000 {
		core.AbortError(c, http.StatusRequestEntityTooLarge, "此目录项目过多，请直接输入更具体的路径")
		return
	}
	children := []ProjectDirectoryChild{}
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		childPath := filepath.Join(real, entry.Name())
		if physical, err := paths.Resolve(childPath); err == nil && !private(physical) {
			children = append(children, ProjectDirectoryChild{Name: entry.Name(), Path: physical})
		}
	}
	sort.Slice(children, func(i, j int) bool { return children[i].Name < children[j].Name })
	_, selectableError := core.ValidateWorkspace(real, s.profile())
	c.JSON(http.StatusOK, ProjectDirectoriesResponse{
		Path:        real,
		Parent:      filepath.Dir(real),
		Directories: children,
		Selectable:  selectableError == nil,
	})
}
