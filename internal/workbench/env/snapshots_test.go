package env

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func TestEnvironmentSnapshotsCreateListDelete(t *testing.T) {
	gin.SetMode(gin.TestMode)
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

	r := gin.New()
	reg := openapi.NewRegistry("LadyBox Test", "0.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(r)

	// 1. Create snapshot
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/environment/snapshots", bytes.NewBufferString(`{"label":"升级前备份"}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("create snapshot status=%d body=%s", w.Code, w.Body.String())
	}
	var created SnapshotItem
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.Label != "升级前备份" || created.DiskName != diskName || created.SizeBytes != int64(len(payload)) {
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
