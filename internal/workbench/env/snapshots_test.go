package env

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func setupSnapshotTestServer(t *testing.T, svc *Service) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	r := gin.New()
	reg := openapi.NewRegistry("LadyBox Test", "0.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(r)
	return r
}

func TestEnvironmentSnapshotsCreateListDelete(t *testing.T) {
	profile := t.TempDir()
	svc := New(Deps{Profile: profile, ConfigPath: filepath.Join(profile, "config.json")})
	defer svc.Close()

	instName := filepath.Base(svc.InstanceDir())
	diskName := vm.UserDataDiskNameFor(instName)
	diskPath := filepath.Join(profile, "state", "lima", "_disks", diskName, "datadisk")
	if err := os.MkdirAll(filepath.Dir(diskPath), 0o700); err != nil {
		t.Fatal(err)
	}
	payload := []byte("simulated-ext4-userdata-image-payload")
	if err := os.WriteFile(diskPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	r := setupSnapshotTestServer(t, svc)

	// 1. Create snapshot with >22 Chinese characters (over 64 UTF-8 bytes, under 64 runes) and chunked ContentLength=-1
	chineseLabel := "这是升级系统依赖之前保留的完整工作环境数据磁盘安全备份测试名称"
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/environment/snapshots", bytes.NewBufferString(`{"label":"`+chineseLabel+`"}`))
	req.ContentLength = -1
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("create snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	var created SnapshotItem
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.Label != chineseLabel || created.DiskName != diskName || created.SizeBytes != int64(len(payload)) {
		t.Fatalf("unexpected snapshot item: %+v", created)
	}

	// 2. List snapshots
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/environment/snapshots", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("list snapshots status=%d body=%s", w.Code, w.Body.String())
	}
	var listed SnapshotListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if !listed.Supported || len(listed.Snapshots) != 1 || listed.Snapshots[0].ID != created.ID {
		t.Fatalf("unexpected listed snapshots: %+v", listed)
	}

	// 3. Delete snapshot
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/api/environment/snapshots/"+created.ID, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("delete snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/environment/snapshots", nil))
	listed = SnapshotListResponse{}
	_ = json.Unmarshal(w.Body.Bytes(), &listed)
	if len(listed.Snapshots) != 0 {
		t.Fatalf("expected 0 snapshots after delete, got %+v", listed.Snapshots)
	}
}

func TestEnvironmentSnapshotsFollowMigratedStateAndReadLegacy(t *testing.T) {
	profile := t.TempDir()
	migrated := t.TempDir()
	realState := filepath.Join(migrated, "state")
	if err := os.MkdirAll(realState, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realState, filepath.Join(profile, "state")); err != nil {
		t.Fatal(err)
	}

	svc := New(Deps{Profile: profile, ConfigPath: filepath.Join(profile, "config.json")})
	defer svc.Close()

	instName := filepath.Base(svc.InstanceDir())
	diskName := vm.UserDataDiskNameFor(instName)
	diskPath := filepath.Join(realState, "lima", "_disks", diskName, "datadisk")
	if err := os.MkdirAll(filepath.Dir(diskPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(diskPath, []byte("migrated-disk-v2"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Seed a legacy snapshot under profile/snapshots.
	legacyID := "snap-20250101-010203-deadbeef"
	legacyDir := filepath.Join(profile, "snapshots", legacyID)
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "datadisk"), []byte("legacy-disk-v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyMeta := SnapshotItem{
		ID:        legacyID,
		Label:     "历史快照",
		DiskName:  diskName,
		Method:    "copy",
		SizeBytes: int64(len("legacy-disk-v1")),
		CreatedAt: time.Now().Add(-time.Hour),
	}
	if err := core.WritePrivate(filepath.Join(legacyDir, "meta.json"), legacyMeta); err != nil {
		t.Fatal(err)
	}

	r := setupSnapshotTestServer(t, svc)

	// New snapshot must land in migrated volume (<migrated>/snapshots), not profile/snapshots.
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/environment/snapshots", bytes.NewBufferString(`{"label":"迁移后快照"}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("create snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	var created SnapshotItem
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(migrated, "snapshots", created.ID, "datadisk")); err != nil {
		t.Fatalf("expected new snapshot in migrated volume, stat err=%v", err)
	}

	// Listing must include both new migrated snapshot and legacy snapshot.
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/environment/snapshots", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("list snapshots status=%d body=%s", w.Code, w.Body.String())
	}
	var listed SnapshotListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Snapshots) != 2 {
		t.Fatalf("expected 2 snapshots (new + legacy), got %+v", listed.Snapshots)
	}

	// Restoring legacy snapshot must atomically replace datadisk without touching any pre-existing .restore-bak.
	existingBak := diskPath + ".restore-bak"
	if err := os.WriteFile(existingBak, []byte("precious-manual-backup"), 0o600); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/environment/snapshots/"+legacyID+"/restore", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("restore snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		snap := svc.jobs.snapshot()
		if !snap.Running {
			if snap.Error != "" {
				t.Fatalf("restore job failed: %s", snap.Error)
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	gotDisk, err := os.ReadFile(diskPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotDisk) != "legacy-disk-v1" {
		t.Fatalf("restored disk content = %q, want legacy-disk-v1", string(gotDisk))
	}
	gotBak, err := os.ReadFile(existingBak)
	if err != nil || string(gotBak) != "precious-manual-backup" {
		t.Fatalf("existing .restore-bak was unexpectedly modified or removed: content=%q err=%v", string(gotBak), err)
	}
}

func TestEnvironmentSnapshotsGuardsLocalStorageSpaceLockAndRunningQCOW2(t *testing.T) {
	// 1. DesktopEntry (remote/non-local storage) must report unsupported and reject mutations.
	remoteProfile := t.TempDir()
	remoteSvc := New(Deps{Profile: remoteProfile, ConfigPath: filepath.Join(remoteProfile, "config.json"), DesktopEntry: true})
	defer remoteSvc.Close()
	rRemote := setupSnapshotTestServer(t, remoteSvc)

	w := httptest.NewRecorder()
	rRemote.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/environment/snapshots", nil))
	var listed SnapshotListResponse
	_ = json.Unmarshal(w.Body.Bytes(), &listed)
	if listed.Supported {
		t.Fatal("expected Supported=false when DesktopEntry=true")
	}
	postJSON := func(r *gin.Engine, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/environment/snapshots", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		r.ServeHTTP(w, req)
		return w
	}

	w = postJSON(rRemote, `{}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("remote create snapshot status = %d, want 409", w.Code)
	}

	// 2. Low free space preflight must reject snapshot creation.
	profile := t.TempDir()
	svc := New(Deps{Profile: profile, ConfigPath: filepath.Join(profile, "config.json")})
	defer svc.Close()
	instName := filepath.Base(svc.InstanceDir())
	diskName := vm.UserDataDiskNameFor(instName)
	diskPath := filepath.Join(profile, "state", "lima", "_disks", diskName, "datadisk")
	if err := os.MkdirAll(filepath.Dir(diskPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(diskPath, []byte("raw-disk"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := setupSnapshotTestServer(t, svc)

	origFree := snapshotFreeGiB
	snapshotFreeGiB = func(string) (int, bool) { return 0, true }
	t.Cleanup(func() { snapshotFreeGiB = origFree })
	w = postJSON(r, `{"label":"low-space"}`)
	if w.Code != http.StatusInsufficientStorage {
		t.Fatalf("low-space create status = %d, want 507 (body=%s)", w.Code, w.Body.String())
	}
	snapshotFreeGiB = origFree

	// 3. Exclusive storage lock held externally must reject cold snapshot creation.
	exLock, err := acquireExclusiveStorageLock(profile)
	if err != nil {
		t.Fatal(err)
	}
	w = postJSON(r, `{"label":"locked"}`)
	_ = exLock.Close()
	if w.Code != http.StatusConflict {
		t.Fatalf("locked create status = %d, want 409 (body=%s)", w.Code, w.Body.String())
	}

	// 4. Running QCOW2 disk must be refused (force cold stop).
	if err := os.WriteFile(diskPath, append([]byte{'Q', 'F', 'I', 0xfb}, make([]byte, 32)...), 0o600); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	svc.ready = true
	svc.mu.Unlock()
	if svc.IsVMRunning() {
		w = postJSON(r, `{"label":"hot-qcow2"}`)
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "qcow2") {
			t.Fatalf("running qcow2 create status = %d body = %s, want 409 mentioning qcow2", w.Code, w.Body.String())
		}
	}
}

func TestEnvironmentSnapshotsRejectSymlinkOnDeleteAndReportSparsePhysicalSize(t *testing.T) {
	profile := t.TempDir()
	svc := New(Deps{Profile: profile, ConfigPath: filepath.Join(profile, "config.json")})
	defer svc.Close()

	instName := filepath.Base(svc.InstanceDir())
	diskName := vm.UserDataDiskNameFor(instName)
	diskPath := filepath.Join(profile, "state", "lima", "_disks", diskName, "datadisk")
	if err := os.MkdirAll(filepath.Dir(diskPath), 0o700); err != nil {
		t.Fatal(err)
	}

	// Create a 128 MiB sparse file with only 8 KiB of real data.
	f, err := os.OpenFile(diskPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(bytes.Repeat([]byte("A"), 8192)); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	const sparseLogical = int64(128 << 20)
	if err := f.Truncate(sparseLogical); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	r := setupSnapshotTestServer(t, svc)

	// 1. Create & list snapshot: on filesystems with sparse block accounting,
	// SizeBytes reflects real physical usage (< 128 MiB logical size).
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/environment/snapshots", bytes.NewBufferString(`{"label":"sparse-check"}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("create sparse snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	var created SnapshotItem
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.SizeBytes <= 0 {
		t.Fatalf("expected positive SizeBytes, got %d", created.SizeBytes)
	}
	if created.SizeBytes >= sparseLogical {
		t.Logf("filesystem did not report sparse allocation < logical (%d >= %d)", created.SizeBytes, sparseLogical)
	}

	// 2. Partial snapshot symlink must be refused by DELETE without removing its target.
	outside := t.TempDir()
	sentinel := filepath.Join(outside, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}
	snapRoot := svc.snapshotsRootDir()
	if err := os.MkdirAll(snapRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	symID := "snap-20260101-010203-deadbeef"
	symPath := filepath.Join(snapRoot, symID)
	if err := os.Symlink(outside, symPath); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}
	wDel := httptest.NewRecorder()
	r.ServeHTTP(wDel, httptest.NewRequest(http.MethodDelete, "/api/environment/snapshots/"+symID, nil))
	if wDel.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 rejecting symlink snapshot delete, got %d body=%s", wDel.Code, wDel.Body.String())
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "precious" {
		t.Fatalf("symlink target was modified or removed: data=%q err=%v", string(data), err)
	}
}
