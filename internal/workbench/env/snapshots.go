package env

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

var (
	snapshotIDPattern = regexp.MustCompile(`^[0-9a-zA-Z_-]{8,48}$`)
	// Overridable in tests to simulate low-disk scenarios deterministically.
	snapshotFreeGiB = host.FreeGiB
)

// SnapshotItem describes one persisted CoW userdata disk snapshot.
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
		Summary:     "List CoW snapshots of the persistent guest userdata disk",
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
		Summary:     "Restore a CoW snapshot onto the persistent guest userdata disk",
		Tags:        []string{"storage"},
		Response:    core.Job{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound},
	}, s.handleRestoreSnapshot)

	api.DELETE("/environment/snapshots/:id", openapi.Operation{
		OperationID: "deleteEnvironmentSnapshot",
		Summary:     "Delete a CoW snapshot",
		Tags:        []string{"storage"},
		Response:    SnapshotDeleteResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound},
	}, s.handleDeleteSnapshot)
}

func (s *Service) legacySnapshotsRootDir() string {
	return filepath.Join(s.profile, "snapshots")
}

// snapshotsRootDir stores new snapshots on the same physical volume as state so
// APFS clonefile / Linux FICLONE work even after migrating VM storage to
// another drive. Existing snapshots under profile/snapshots remain readable.
func (s *Service) snapshotsRootDir() string {
	legacy := s.legacySnapshotsRootDir()
	stateAnchor := filepath.Join(s.profile, "state")
	realState, err := cage.StoragePhysicalPath(stateAnchor)
	if err != nil || realState == "" {
		return legacy
	}
	realProfile, _ := cage.StoragePhysicalPath(s.profile)
	defaultState := filepath.Join(s.profile, "state")
	if realProfile != "" {
		defaultState = filepath.Join(realProfile, "state")
	}
	if paths.Equal(paths.Host(realState), paths.Host(defaultState)) {
		return legacy
	}
	// Migrated storage layout is <target>/state; keep snapshots in <target>/snapshots
	// when <target> resides on the same volume as <target>/state.
	parent := filepath.Dir(realState)
	if filepath.Base(realState) == "state" && parent != realState {
		if same, err := cowdisk.SameVolume(realState, parent); err == nil && same {
			return filepath.Join(parent, "snapshots")
		}
	}
	return filepath.Join(realState, "snapshots")
}

func (s *Service) snapshotSearchRoots() []string {
	primary := s.snapshotsRootDir()
	legacy := s.legacySnapshotsRootDir()
	if paths.Equal(paths.Host(primary), paths.Host(legacy)) {
		return []string{primary}
	}
	return []string{primary, legacy}
}

func (s *Service) findSnapshot(id string) (snapDir, snapDisk string, ok bool) {
	if !snapshotIDPattern.MatchString(id) {
		return "", "", false
	}
	for _, root := range s.snapshotSearchRoots() {
		dir := filepath.Join(root, id)
		if dirInfo, err := os.Lstat(dir); err != nil || dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
			continue
		}
		disk := filepath.Join(dir, "datadisk")
		if info, err := os.Lstat(disk); err == nil && info.Mode().IsRegular() {
			return dir, disk, true
		}
	}
	return "", "", false
}

// snapshotEffectiveSizeBytes returns the real physical on-disk allocated size
// for sparse disks (e.g. 32 GiB APFS sparse raw disks with a few hundred MB written)
// without inflating tiny non-sparse files above their logical byte length.
func snapshotEffectiveSizeBytes(diskPath string, fallback int64) int64 {
	info, err := os.Lstat(diskPath)
	if err != nil || !info.Mode().IsRegular() {
		return fallback
	}
	logical := info.Size()
	if alloc, err := cowdisk.AllocatedBytes(diskPath); err == nil && alloc > 0 && alloc < logical {
		return alloc
	}
	return logical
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

// findUserDataRestoreBackup detects an orphaned .restore-bak left by an older
// interrupted restore so we never silently discard or overwrite original data.
func (s *Service) findUserDataRestoreBackup() string {
	disksDir := filepath.Join(s.profile, "state", "lima", "_disks")
	instName := filepath.Base(s.InstanceDir())
	candidates := []string{}
	if instName != "" && instName != "." {
		candidates = append(candidates, vm.UserDataDiskNameFor(instName))
	}
	candidates = append(candidates, vm.UserDataDiskName)
	for _, name := range candidates {
		p := filepath.Join(disksDir, name, "datadisk.restore-bak")
		if info, err := os.Lstat(p); err == nil && info.Mode().IsRegular() {
			return p
		}
	}
	return ""
}

func ensureNoExternalRunningVM(stateDir string) error {
	limaDir := filepath.Join(stateDir, "lima")
	instances, err := os.ReadDir(limaDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, inst := range instances {
		if !inst.IsDir() || strings.HasPrefix(inst.Name(), "_") {
			continue
		}
		dir := filepath.Join(limaDir, inst.Name())
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if !strings.HasSuffix(name, ".pid") && name != "cage-running.json" {
				continue
			}
			data, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				continue
			}
			var pid int
			var started string
			if name == "cage-running.json" {
				var record struct {
					PID     int    `json:"pid"`
					Started string `json:"started"`
				}
				if json.Unmarshal(data, &record) != nil {
					continue
				}
				pid, started = record.PID, record.Started
			} else {
				parsed, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))
				if parseErr != nil {
					continue
				}
				pid = parsed
			}
			if pid > 0 && snapshotProcessAlive(pid) && cage.ProcessStartMatches(pid, started) {
				return fmt.Errorf("检测到虚拟机 %s 仍在运行（PID %d），请先停止所有外部虚拟机进程后再操作快照", inst.Name(), pid)
			}
		}
	}
	return nil
}

func checkSnapshotFreeSpace(targetDir, srcPath string, instantCoW bool) error {
	freeGiB, ok := snapshotFreeGiB(targetDir)
	if !ok {
		return nil
	}
	requiredGiB := 1
	if !instantCoW {
		usedBytes, err := cowdisk.AllocatedBytes(srcPath)
		if err != nil || usedBytes <= 0 {
			if info, statErr := os.Stat(srcPath); statErr == nil {
				usedBytes = info.Size()
			}
		}
		needed := int((usedBytes + (1 << 30) - 1) >> 30)
		if needed+1 > requiredGiB {
			requiredGiB = needed + 1
		}
	}
	if freeGiB < requiredGiB {
		return fmt.Errorf("目标卷可用磁盘空间不足（当前可用约 %d GiB，至少需要 %d GiB），请释放空间后重试", freeGiB, requiredGiB)
	}
	return nil
}

func (s *Service) listSnapshots() ([]SnapshotItem, error) {
	seen := map[string]struct{}{}
	items := []SnapshotItem{}
	for _, root := range s.snapshotSearchRoots() {
		entries, err := os.ReadDir(root)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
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
			if _, dup := seen[item.ID]; dup {
				continue
			}
			diskPath := filepath.Join(root, entry.Name(), "datadisk")
			if info, err := os.Lstat(diskPath); err != nil || !info.Mode().IsRegular() {
				continue
			}
			item.SizeBytes = snapshotEffectiveSizeBytes(diskPath, item.SizeBytes)
			seen[item.ID] = struct{}{}
			items = append(items, item)
		}
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].CreatedAt.After(items[j].CreatedAt)
	})
	return items, nil
}

func (s *Service) handleListSnapshots(c *gin.Context) {
	if !s.LocalVMStorage() {
		c.JSON(http.StatusOK, SnapshotListResponse{
			Supported: false,
			Snapshots: []SnapshotItem{},
		})
		return
	}
	diskName, diskPath := s.resolveUserDataDisk()
	items, err := s.listSnapshots()
	if err != nil {
		if s.log != nil {
			s.log.Error("list environment snapshots failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法读取环境快照列表，请稍后重试")
		return
	}
	c.JSON(http.StatusOK, SnapshotListResponse{
		Supported: diskPath != "",
		DiskName:  diskName,
		Snapshots: items,
	})
}

func (s *Service) handleCreateSnapshot(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "local_vm_required", "仅本机虚拟机支持环境快照")
		return
	}
	if err := s.RequireStorageReady(); err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
		return
	}
	var in SnapshotCreateRequest
	if c.Request.ContentLength != 0 {
		if !core.ReadJSON(c, &in) {
			return
		}
	}
	label := strings.TrimSpace(in.Label)
	if utf8.RuneCountInString(label) > 64 || strings.IndexFunc(label, unicode.IsControl) >= 0 {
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

	isQCOW2, err := cowdisk.IsQCOW2(diskPath)
	if err != nil {
		if s.log != nil {
			s.log.Error("inspect userdata disk format failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法检测 userdata 磁盘格式，请重试")
		return
	}

	running := s.IsVMRunning()
	if running && isQCOW2 {
		core.AbortErrorCode(c, http.StatusConflict, "snapshot_requires_stop", "当前环境使用 qcow2 磁盘，不支持在运行中创建热快照，请先停止隔离环境后再创建快照")
		return
	}

	if running {
		lease, _, lockErr := cage.AcquireStorageUse(s.profile)
		if lockErr != nil {
			core.AbortError(c, http.StatusConflict, lockErr.Error())
			return
		}
		defer lease.Close()
		// Flush guest ext4 buffers before instant CoW cloning on raw disks.
		syncCtx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		_, _ = s.GuestQuick(syncCtx, "sync")
		cancel()
	} else {
		exLock, lockErr := acquireExclusiveStorageLock(s.profile)
		if lockErr != nil {
			core.AbortError(c, http.StatusConflict, lockErr.Error())
			return
		}
		defer exLock.Close()
		if err := ensureNoExternalRunningVM(filepath.Join(s.profile, "state")); err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
	}

	snapRoot := s.snapshotsRootDir()
	if err := checkSnapshotFreeSpace(snapRoot, diskPath, true); err != nil {
		core.AbortErrorCode(c, http.StatusInsufficientStorage, "insufficient_disk_space", err.Error())
		return
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	id := fmt.Sprintf("snap-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
	snapDir := filepath.Join(snapRoot, id)
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		if s.log != nil {
			s.log.Error("create snapshot directory failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法创建快照目录，请检查本机磁盘空间与目录权限")
		return
	}
	snapDisk := filepath.Join(snapDir, "datadisk")

	res, err := cowdisk.CloneDiskCoWOnly(diskPath, snapDisk)
	if errors.Is(err, cowdisk.ErrCoWUnsupported) {
		if running {
			_ = os.RemoveAll(snapDir)
			core.AbortErrorCode(c, http.StatusConflict, "snapshot_requires_stop", "当前文件系统不支持运行中瞬时写时复制快照，请先停止隔离环境后再创建快照")
			return
		}
		if spaceErr := checkSnapshotFreeSpace(snapRoot, diskPath, false); spaceErr != nil {
			_ = os.RemoveAll(snapDir)
			core.AbortErrorCode(c, http.StatusInsufficientStorage, "insufficient_disk_space", spaceErr.Error())
			return
		}
		res, err = cowdisk.CloneDiskSparseContext(c.Request.Context(), diskPath, snapDisk)
	}
	if err != nil {
		_ = os.RemoveAll(snapDir)
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			core.AbortError(c, http.StatusRequestTimeout, "创建快照已取消")
			return
		}
		if s.log != nil {
			s.log.Error("clone snapshot disk failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "创建写时复制快照失败，请确认磁盘空间充足且未发生读写冲突")
		return
	}

	item := SnapshotItem{
		ID:        id,
		Label:     label,
		DiskName:  diskName,
		Method:    res.Method,
		SizeBytes: snapshotEffectiveSizeBytes(snapDisk, res.Bytes),
		CreatedAt: time.Now(),
	}
	if err := core.WritePrivate(filepath.Join(snapDir, "meta.json"), item); err != nil {
		_ = os.RemoveAll(snapDir)
		if s.log != nil {
			s.log.Error("write snapshot metadata failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法保存快照元数据，请重试")
		return
	}
	_ = cowdisk.SyncDir(snapDir)
	c.JSON(http.StatusOK, item)
}

func (s *Service) handleRestoreSnapshot(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "local_vm_required", "仅本机虚拟机支持恢复环境快照")
		return
	}
	if err := s.RequireStorageReady(); err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
		return
	}
	id := strings.TrimSpace(c.Param("id"))
	if !snapshotIDPattern.MatchString(id) {
		core.AbortError(c, http.StatusBadRequest, "无效的快照 ID")
		return
	}
	if _, _, ok := s.findSnapshot(id); !ok {
		core.AbortError(c, http.StatusNotFound, "未找到指定的环境快照")
		return
	}
	s.Launch(c, "snapshot-restore", func() error {
		// Re-validate snapshot existence inside the serialized job before stopping the VM.
		_, snapDisk, ok := s.findSnapshot(id)
		if !ok {
			return errors.New("未找到指定的环境快照（可能已被删除），未停止当前环境")
		}
		wasRunning := s.IsVMRunning()
		if wasRunning {
			s.SetMessage("正在安全停止环境以准备回滚快照…")
			if err := s.StopEnvironmentCold(); err != nil {
				if s.log != nil {
					s.log.Error("stop environment before snapshot restore failed", slog.Any("err", err))
				}
				return errors.New("停止环境失败，未修改现有磁盘，请稍后重试")
			}
		} else if instDir := s.InstanceDir(); instDir != "" {
			// Discard any saved VZ suspend state so restoring userdata never resumes stale ext4 buffers.
			_ = os.Remove(filepath.Join(instDir, "vz-state.vzmstate"))
			_ = os.Remove(filepath.Join(instDir, "vz-state.json"))
		}

		exLock, err := acquireExclusiveStorageLock(s.profile)
		if err != nil {
			return err
		}
		unlock := func() {
			if exLock != nil {
				_ = exLock.Close()
				exLock = nil
			}
		}
		defer unlock()

		if err := ensureNoExternalRunningVM(filepath.Join(s.profile, "state")); err != nil {
			return err
		}
		// Re-verify snapshot under the exclusive storage lock.
		_, snapDisk, ok = s.findSnapshot(id)
		if !ok {
			return errors.New("未找到指定的环境快照，现有磁盘未受影响")
		}
		_, diskPath := s.resolveUserDataDisk()
		if diskPath == "" {
			if bak := s.findUserDataRestoreBackup(); bak != "" {
				return fmt.Errorf("检测到遗留的磁盘恢复备份 (%s) 且当前磁盘缺失，已中止自动覆盖以保护原数据；请手动核验后重试", bak)
			}
			return errors.New("未找到当前环境的 userdata 磁盘文件")
		}

		diskDir := filepath.Dir(diskPath)
		if err := checkSnapshotFreeSpace(diskDir, snapDisk, true); err != nil {
			return err
		}
		s.SetMessage("正在通过写时复制（CoW）回滚 userdata 磁盘…")
		staging := diskPath + ".restore-tmp"
		_ = os.Remove(staging)
		defer func() {
			_ = os.Remove(staging)
		}()

		_, err = cowdisk.CloneDiskCoWOnly(snapDisk, staging)
		if errors.Is(err, cowdisk.ErrCoWUnsupported) {
			if spaceErr := checkSnapshotFreeSpace(diskDir, snapDisk, false); spaceErr != nil {
				return spaceErr
			}
			_, err = cowdisk.CloneDiskSparseContext(s.OperationContext(), snapDisk, staging)
		}
		if err != nil {
			if s.log != nil {
				s.log.Error("clone snapshot for restore failed", slog.Any("err", err))
			}
			return errors.New("克隆快照镜像失败，现有磁盘未受影响，请检查磁盘空间后重试")
		}
		// Atomic same-directory replace + directory fsync: eliminates any window
		// where datadisk is absent between two renames and never discards a legacy .restore-bak.
		if err := cowdisk.AtomicReplace(staging, diskPath); err != nil {
			if s.log != nil {
				s.log.Error("replace userdata disk with snapshot failed", slog.Any("err", err))
			}
			return errors.New("替换磁盘失败，现有磁盘未受影响，请确认磁盘未被占用后重试")
		}
		// Release the exclusive storage lock before restarting the VM so Lima/cage
		// can acquire its shared storage lease cleanly.
		unlock()

		if wasRunning {
			s.SetMessage("快照已恢复，正在重新启动环境…")
			return s.StartEnvironment(false)
		}
		return nil
	})
}

func (s *Service) handleDeleteSnapshot(c *gin.Context) {
	if !s.LocalVMStorage() {
		core.AbortErrorCode(c, http.StatusConflict, "local_vm_required", "仅本机虚拟机支持删除环境快照")
		return
	}
	if err := s.RequireStorageReady(); err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "storage_recovery_required", err.Error())
		return
	}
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

	snapDir, _, ok := s.findSnapshot(id)
	if !ok {
		// Also clean up partial snapshot directory if present without a datadisk.
		for _, root := range s.snapshotSearchRoots() {
			candidate := filepath.Join(root, id)
			if info, err := os.Lstat(candidate); err == nil {
				if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
					core.AbortError(c, http.StatusBadRequest, "快照目录异常，已拒绝删除符号链接或非目录目标")
					return
				}
				snapDir = candidate
				ok = true
				break
			}
		}
	}
	if !ok {
		core.AbortError(c, http.StatusNotFound, "快照不存在")
		return
	}
	if err := os.RemoveAll(snapDir); err != nil {
		if s.log != nil {
			s.log.Error("delete snapshot failed", slog.String("id", id), slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "删除快照失败，请稍后重试")
		return
	}
	c.JSON(http.StatusOK, SnapshotDeleteResponse{Deleted: true, ID: id})
}
