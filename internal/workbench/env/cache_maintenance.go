package env

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// CacheItem describes one discoverable or cleanable guest cache entry.
type CacheItem struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Location    string `json:"location"`
	Bytes       int64  `json:"bytes"`
	Files       int    `json:"files"`
	State       string `json:"state"`
	Reason      string `json:"reason"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// CacheBatch summarizes an archived rollback batch created by cache cleanup.
type CacheBatch struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"created_at"`
	Count     int    `json:"count"`
}

// CacheInventory represents the preview returned by POST /api/environment/cache/inventory.
type CacheInventory struct {
	Version   int             `json:"version"`
	Scope     string          `json:"scope"`
	Platform  string          `json:"platform"`
	Items     []CacheItem     `json:"items"`
	Protected json.RawMessage `json:"protected"`
	Batches   []CacheBatch    `json:"batches"`
	Notice    string          `json:"notice"`
	PlanID    string          `json:"plan_id"`
}

// CacheMaintenanceRequest represents clean/restore inputs for cache maintenance.
type CacheMaintenanceRequest struct {
	PlanID string   `json:"plan_id,omitempty"`
	Items  []string `json:"items,omitempty"`
	Batch  string   `json:"batch,omitempty"`
}

// A preview is a short-lived, one-use capability owned by this controller.
// Clients can select IDs from it, but cannot supply paths or file fingerprints.
type cacheMaintenance struct {
	mu      sync.Mutex
	plan    CacheInventory
	created time.Time
	run     string
	execute func(context.Context, map[string]any) ([]byte, error)
}

func (s *Service) registerCacheMaintenanceRoutes(api *openapi.Group) {
	if s.cache == nil {
		s.cache = &cacheMaintenance{execute: s.runCacheMaintenance}
	}
	care := s.cache
	api.POST("/environment/cache/inventory", openapi.Operation{
		OperationID: "inventoryEnvironmentCache",
		Summary:     "Scan cleanable guest caches and create a short-lived cleanup plan",
		Tags:        []string{"cache"},
		Request:     CacheMaintenanceRequest{},
		Response:    CacheInventory{},
	}, func(c *gin.Context) { s.cacheMaintenanceAction(care, "inspect", c) })
	api.POST("/environment/cache/clean", openapi.Operation{
		OperationID: "cleanEnvironmentCache",
		Summary:     "Archive or clean selected cache items from a preview plan",
		Tags:        []string{"cache"},
		Request:     CacheMaintenanceRequest{},
		Response:    json.RawMessage{},
	}, func(c *gin.Context) { s.cacheMaintenanceAction(care, "clean", c) })
	api.POST("/environment/cache/restore", openapi.Operation{
		OperationID: "restoreEnvironmentCache",
		Summary:     "Restore a previously cleaned cache batch",
		Tags:        []string{"cache"},
		Request:     CacheMaintenanceRequest{},
		Response:    json.RawMessage{},
	}, func(c *gin.Context) { s.cacheMaintenanceAction(care, "restore", c) })
}

func (s *Service) cacheMaintenanceRun() (string, bool) {
	gate := s.safetySnapshot().Gate
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.instanceID
	if gate != nil {
		run += ":" + gate.RunID
	}
	return run, s.ready && !s.closing
}

func (care *cacheMaintenance) selection(id string, ids []string, run string, now time.Time) (map[string]any, error) {
	if id == "" || id != care.plan.PlanID || run != care.run || now.Sub(care.created) > 10*time.Minute || len(ids) == 0 || len(ids) > len(care.plan.Items) {
		return nil, errors.New("清理预览已失效，请重新盘点并选择缓存")
	}
	items := make([]map[string]string, 0, len(ids))
	seen := make(map[string]bool)
	for _, id := range ids {
		var selected *CacheItem
		for i := range care.plan.Items {
			if care.plan.Items[i].ID == id {
				selected = &care.plan.Items[i]
				break
			}
		}
		if selected == nil || selected.State != "ready" || selected.Fingerprint == "" || seen[id] {
			return nil, errors.New("缓存选择不属于当前可清理清单，请重新盘点")
		}
		seen[id] = true
		items = append(items, map[string]string{"id": id, "fingerprint": selected.Fingerprint})
	}
	return map[string]any{"action": "clean", "scope": care.plan.Scope, "items": items}, nil
}

func (s *Service) cacheMaintenanceAction(care *cacheMaintenance, action string, c *gin.Context) {
	var input CacheMaintenanceRequest
	decoder := json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_cache_request", "缓存操作请求无效")
		return
	}
	if !s.op.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "operation_busy", "环境正在执行其他操作，请稍后重试")
		return
	}
	defer s.op.Unlock()
	if !care.mu.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "cache_busy", "缓存维护正在进行，请稍后重试")
		return
	}
	defer care.mu.Unlock()
	run, ready := s.cacheMaintenanceRun()
	if !ready {
		core.AbortErrorCode(c, http.StatusConflict, "environment_not_ready", "请先启动当前环境；缓存维护只处理该环境内的数据")
		return
	}
	request := map[string]any{"action": action}
	switch action {
	case "inspect":
		care.plan.PlanID = ""
	case "clean":
		var err error
		request, err = care.selection(input.PlanID, input.Items, run, time.Now())
		if err != nil {
			core.AbortErrorCode(c, http.StatusConflict, "cache_plan_invalid", err.Error())
			return
		}
		// A cancelled or uncertain mutation must never be replayed from this plan.
		care.plan.PlanID = ""
	case "restore":
		if len(input.Batch) != 32 || strings.Trim(input.Batch, "0123456789abcdef") != "" {
			core.AbortErrorCode(c, http.StatusBadRequest, "invalid_cache_batch", "恢复批次无效")
			return
		}
		request["batch"] = input.Batch
		care.plan.PlanID = ""
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Minute)
	defer cancel()
	data, err := care.execute(ctx, request)
	if err != nil {
		core.RequestError(c, s.log, errors.New("缓存操作未返回完整结果，请重新盘点；原数据与恢复副本均保留"))
		return
	}
	var status struct {
		Version int    `json:"version"`
		Error   string `json:"error"`
	}
	if json.Unmarshal(data, &status) != nil || status.Version != 1 || status.Error != "" {
		core.AbortErrorCode(c, http.StatusConflict, "cache_state_changed", "缓存状态已变化或无法完整核对，请重新盘点；已有数据与恢复副本均保留")
		return
	}
	if action == "inspect" {
		var inventory CacheInventory
		if json.Unmarshal(data, &inventory) != nil || inventory.Scope == "" || len(inventory.Items) > 110 {
			core.RequestError(c, s.log, errors.New("缓存盘点返回无效结果"))
			return
		}
		inventory.PlanID = core.RandomToken()
		care.plan, care.run, care.created = inventory, run, time.Now()
		c.JSON(http.StatusOK, inventory)
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", data)
}

func windowsCLIProfileID(profile string) string {
	sum := sha256.Sum256([]byte(profile))
	return hex.EncodeToString(sum[:8])
}

func (s *Service) runCacheMaintenance(ctx context.Context, request map[string]any) ([]byte, error) {
	if s.windowsGuest == nil {
		rawScript := s.deps.Assets.CacheMaintenancePy
		if rawScript == "" {
			return nil, errors.New("cache maintenance script missing")
		}
		input, err := json.Marshal(request)
		if err != nil {
			return nil, err
		}
		script, err := s.LinuxTemplate(rawScript)
		if err != nil {
			return nil, err
		}
		python := []string{"sudo", "-n", "/usr/bin/python3", "-I", "-c", script}
		if s.macosGuest != nil {
			python = []string{macCLIInstall + "/bin/python3", "-I", "-c", rawScript}
		}
		return s.Guest(ctx, "exec "+shellescape.QuoteCommand(python)+" <<'MAINTENANCE_INPUT'\n"+string(input)+"\nMAINTENANCE_INPUT\n")
	}
	request["profile"] = windowsCLIProfileID(s.profile)
	data, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, s.profile, "cache-maintenance")
	if err != nil {
		return nil, err
	}
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	cmd.Stderr = io.Discard
	cmd.WaitDelay = 2 * time.Second
	var output bytes.Buffer
	cmd.Stdout = &core.BoundedWindowsStatusWriter{Buffer: &output, Remaining: 64 << 10}
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}
