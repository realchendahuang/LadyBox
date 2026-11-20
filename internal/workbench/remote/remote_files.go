package remote

import (
	"net/http"
	"os"
	"path/filepath"
	"sort"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// serveSavedDownloads serves per-instance host-saved browser download records while proxying a remote session.
func serveSavedDownloads(c *gin.Context, profile string) {
	entries, err := os.ReadDir(filepath.Join(profile, "browser-downloads"))
	if err != nil && !os.IsNotExist(err) {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已保存的位置")
		return
	}
	records := []core.SavedDownload{}
	for _, entry := range entries {
		name := entry.Name()
		if len(name) != 41 {
			continue
		}
		if saved, err := core.ReadSavedDownload(profile, name[:36]); err == nil {
			records = append(records, saved)
		}
	}
	sort.Slice(records, func(i, j int) bool { return records[i].SavedAt.After(records[j].SavedAt) })
	if len(records) > 100 {
		records = records[:100]
	}
	c.JSON(http.StatusOK, records)
}
