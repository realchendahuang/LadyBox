package env

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var snapshotIDPattern = regexp.MustCompile(`^[0-9a-zA-Z_-]{8,48}$`)

// SnapshotItem describes one persisted CoW userdata disk snapshot ("时光机快照").
type SnapshotItem struct {
	ID        string    `json:"id"`
	Label     string    `json:"label"`
	DiskName  string    `json:"disk_name"`
	Method    string    `json:"method"`
	SizeBytes int64     `json:"size_bytes"`
	CreatedAt time.Time `json:"created_at"`
}

// SnapshotListResponse is returned by GET /api/environment/snapshots.
type SnapshotListResponse struct {
	Supported bool           `json:"supported"`
	DiskName  string         `json:"disk_name,omitempty"`
	Snapshots []SnapshotItem `json:"snapshots"`
}

// SnapshotCreateRequest creates a labeled CoW snapshot of the instance's userdata disk.
type SnapshotCreateRequest struct {
	Label string `json:"label,omitempty"`
}

// SnapshotDeleteResponse confirms snapshot removal.
type SnapshotDeleteResponse struct {
	Deleted bool   `json:"deleted"`
	ID      string `json:"id"`
}

// SnapshotPathParam captures the :id URL parameter for snapshot restore/delete endpoints.
type SnapshotPathParam struct {
	ID string `uri:"id"`
}

func (s *Service) registerSnapshotRoutes(api *openapi.Group) {
	api.GET("/environment/snapshots", openapi.Operation{
		OperationID: "listEnvironmentSnapshots",
		Summary:     "List Time Machine CoW snapshots of the persistent guest userdata disk",
		Tags:        []string{"storage"},
		Response:    SnapshotListResponse{},
	}, s.handleListSnapshots)

	api.POST("/environment/snapshots", openapi.Operation{
		OperationID: "createEnvironmentSnapshot",
		Summary:     "Create a CoW snapshot of the persistent guest userdata disk",
		Tags:        []string{"storage"},
		Request:     SnapshotCreateRequest{},
		Response:    SnapshotItem{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound},
	}, s.handleCreateSnapshot)

	api.POST("/environment/snapshots/:id/restore", openapi.Operation{
		OperationID: "restoreEnvironmentSnapshot",
		Summary:     "Restore a Time Machine CoW snapshot onto the persistent guest userdata disk",
		Tags:        []string{"storage"},
		Response:    core.Job{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound},
	}, s.handleRestoreSnapshot)

	api.DELETE("/environment/snapshots/:id", openapi.Operation{
		OperationID: "deleteEnvironmentSnapshot",
		Summary:     "Delete a Time Machine CoW snapshot",
		Tags:        []string{"storage"},
		Response:    SnapshotDeleteResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound},
	}, s.handleDeleteSnapshot)
}

func (s *Service) snapshotsRootDir() string {
	return filepath.Join(s.profile, "snapshots")
}

// resolveUserDataDisk locates the active instance's persistent userdata datadisk file.
func (s *Service) resolveUserDataDisk() (diskName, diskPath string) {
	disksDir := filepath.Join(s.profile, "state", "lima", "_disks")
	instName := filepath.Base(s.InstanceDir())
	candidates := []string{}
	if instName != "" && instName != "." {
		candidates = append(candidates, vm.UserDataDiskNameFor(instName))
	}
	candidates = append(candidates, vm.UserDataDiskName)
	for _, name := range candidates {
		p := filepath.Join(disksDir, name, "datadisk")
		if info, err := os.Lstat(p); err == nil && info.Mode().IsRegular() {
			return name, p
		}
	}
	return "", ""
}

func (s *Service) listSnapshots() ([]SnapshotItem, error) {
	root := s.snapshotsRootDir()
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return []SnapshotItem{}, nil
	}
	if err != nil {
		return nil, err
	}
	items := make([]SnapshotItem, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || !snapshotIDPattern.MatchString(entry.Name()) {
			continue
		}
		metaPath := filepath.Join(root, entry.Name(), "meta.json")
		raw, err := os.ReadFile(metaPath)
		if err != nil {
			continue
		}
		var item SnapshotItem
		if json.Unmarshal(raw, &item) != nil || item.ID == "" {
			continue
		}
		if _, err := os.Lstat(filepath.Join(root, entry.Name(), "datadisk")); err != nil {
			continue
		}
		items = append(items, item)
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].CreatedAt.After(items[j].CreatedAt)
	})
	return items, nil
}

func (s *Service) handleListSnapshots(c *gin.Context) {
	diskName, diskPath := s.resolveUserDataDisk()
	items, err := s.listSnapshots()
	if err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, SnapshotListResponse{
		Supported: diskPath != "",
		DiskName:  diskName,
		Snapshots: items,
	})
}

func (s *Service) handleCreateSnapshot(c *gin.Context) {
	var in SnapshotCreateRequest
	if c.Request.ContentLength > 0 {
		if !core.ReadJSON(c, &in) {
			return
		}
	}
	label := strings.TrimSpace(in.Label)
	if len(label) > 64 || strings.IndexFunc(label, unicode.IsControl) >= 0 {
		core.AbortError(c, http.StatusBadRequest, "快照名称最多 64 个字符，不能包含控制字符")
		return
	}
	if label == "" {
		label = "快照 " + time.Now().Format("01-02 15:04")
	}
	if !s.op.TryLock() {
		core.AbortError(c, http.StatusConflict, "环境正在执行其他操作，请稍后再创建快照")
		return
	}
	defer s.op.Unlock()

	diskName, diskPath := s.resolveUserDataDisk()
	if diskPath == "" {
		core.AbortError(c, http.StatusNotFound, "尚未找到独立的 userdata 持久化磁盘，请先启动一次环境")
		return
	}
	// Flush guest ext4 buffers before CoW cloning when VM is running so the snapshot is crash-consistent.
	if s.IsVMRunning() {
		syncCtx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		_, _ = s.GuestQuick(syncCtx, "sync")
		cancel()
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	id := fmt.Sprintf("snap-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
	snapDir := filepath.Join(s.snapshotsRootDir(), id)
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	snapDisk := filepath.Join(snapDir, "datadisk")
	res, err := cowdisk.CloneDiskCoW(diskPath, snapDisk)
	if err != nil {
		_ = os.RemoveAll(snapDir)
		core.AbortError(c, http.StatusConflict, "创建 CoW 快照失败："+err.Error())
		return
	}
	item := SnapshotItem{
		ID:        id,
		Label:     label,
		DiskName:  diskName,
		Method:    res.Method,
		SizeBytes: res.Bytes,
		CreatedAt: time.Now(),
	}
	if err := core.WritePrivate(filepath.Join(snapDir, "meta.json"), item); err != nil {
		_ = os.RemoveAll(snapDir)
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, item)
}

func (s *Service) handleRestoreSnapshot(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	if !snapshotIDPattern.MatchString(id) {
		core.AbortError(c, http.StatusBadRequest, "无效的快照 ID")
		return
	}
	snapDir := filepath.Join(s.snapshotsRootDir(), id)
	snapDisk := filepath.Join(snapDir, "datadisk")
	if info, err := os.Lstat(snapDisk); err != nil || !info.Mode().IsRegular() {
		core.AbortError(c, http.StatusNotFound, "未找到指定的时光机快照")
		return
	}
	s.Launch(c, "snapshot-restore", func() error {
		wasRunning := s.IsVMRunning()
		if wasRunning {
			s.SetMessage("正在安全停止环境以准备回滚快照…")
			if err := s.StopEnvironment(); err != nil {
				return fmt.Errorf("停止环境失败，未修改现有磁盘：%w", err)
			}
		}
		_, diskPath := s.resolveUserDataDisk()
		if diskPath == "" {
			return errors.New("未找到当前环境的 userdata 磁盘文件")
		}
		s.SetMessage("正在通过写时复制（CoW）回滚 userdata 磁盘…")
		staging := diskPath + ".restore-tmp"
		backup := diskPath + ".restore-bak"
		_ = os.Remove(staging)
		_ = os.Remove(backup)
		if _, err := cowdisk.CloneDiskCoW(snapDisk, staging); err != nil {
			return fmt.Errorf("克隆快照镜像失败：%w", err)
		}
		if err := os.Rename(diskPath, backup); err != nil {
			_ = os.Remove(staging)
			return fmt.Errorf("备份当前磁盘失败：%w", err)
		}
		if err := os.Rename(staging, diskPath); err != nil {
			_ = os.Rename(backup, diskPath)
			_ = os.Remove(staging)
			return fmt.Errorf("替换磁盘失败，已自动回退：%w", err)
		}
		_ = os.Remove(backup)
		if wasRunning {
			s.SetMessage("快照已恢复，正在重新启动环境…")
			return s.StartEnvironment(false)
		}
		return nil
	})
}

func (s *Service) handleDeleteSnapshot(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	if !snapshotIDPattern.MatchString(id) {
		core.AbortError(c, http.StatusBadRequest, "无效的快照 ID")
		return
	}
	if !s.op.TryLock() {
		core.AbortError(c, http.StatusConflict, "当前有环境操作正在执行，请稍后再删除快照")
		return
	}
	defer s.op.Unlock()
	snapDir := filepath.Join(s.snapshotsRootDir(), id)
	if _, err := os.Stat(snapDir); os.IsNotExist(err) {
		core.AbortError(c, http.StatusNotFound, "快照不存在")
		return
	}
	if err := os.RemoveAll(snapDir); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	c.JSON(http.StatusOK, SnapshotDeleteResponse{Deleted: true, ID: id})
}
