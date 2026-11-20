package env

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func cacheTestInventory() CacheInventory {
	return CacheInventory{Version: 1, Scope: "fixture-scope", Platform: "linux", Items: []CacheItem{
		{ID: "cli-default", Title: "CLI 缓存", State: "ready", Fingerprint: "fixture-metadata", Bytes: 10},
		{ID: "browser-0", Title: "浏览器缓存", State: "blocked"},
	}, Protected: json.RawMessage(`[]`)}
}

func TestCachePlanRejectsInvalidExpiredAndChangedRunSelections(t *testing.T) {
	plan := cacheTestInventory()
	plan.PlanID = "preview"
	now := time.Now()
	care := &cacheMaintenance{plan: plan, created: now, run: "running-instance"}
	for _, test := range []struct {
		name, id, run string
		ids           []string
		at            time.Time
	}{
		{"missing preview", "", "running-instance", []string{"cli-default"}, now},
		{"unknown item", "preview", "running-instance", []string{"../../account"}, now},
		{"blocked", "preview", "running-instance", []string{"browser-0"}, now},
		{"duplicate", "preview", "running-instance", []string{"cli-default", "cli-default"}, now},
		{"empty", "preview", "running-instance", nil, now},
		{"expired", "preview", "running-instance", []string{"cli-default"}, now.Add(11 * time.Minute)},
		{"restarted", "preview", "different-instance", []string{"cli-default"}, now},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := care.selection(test.id, test.ids, test.run, test.at); err == nil {
				t.Fatal("invalid preview authorized a mutation")
			}
		})
	}
	request, err := care.selection("preview", []string{"cli-default"}, "running-instance", now)
	if err != nil || request["scope"] != "fixture-scope" {
		t.Fatalf("valid selection: %v %v", request, err)
	}
	if request["items"].([]map[string]string)[0]["fingerprint"] != "fixture-metadata" {
		t.Fatal("selection did not use controller-owned metadata")
	}
}

func TestCacheHTTPManualPreviewAndOneUseMutation(t *testing.T) {
	h := newTestHarness(t)
	h.svc.ready = true
	h.svc.instanceID = "fixture-run"
	calls := []string{}
	h.svc.cache.execute = func(_ context.Context, request map[string]any) ([]byte, error) {
		calls = append(calls, request["action"].(string))
		if request["action"] == "inspect" {
			return json.Marshal(cacheTestInventory())
		}
		return []byte(`{"version":1,"status":"complete","outcomes":[]}`), nil
	}
	invoke := func(action, body string) int {
		path := map[string]string{"inspect": "/api/environment/cache/inventory", "clean": "/api/environment/cache/clean", "restore": "/api/environment/cache/restore"}[action]
		return h.req(http.MethodPost, path, h.svc.origin, body, true, false).Code
	}
	if len(calls) != 0 {
		t.Fatal("maintenance ran without user action")
	}
	for _, body := range []string{`{"path":"/home/user"}`, `{} {}`, `{"items":"all"}`} {
		if code := invoke("inspect", body); code != 400 {
			t.Fatalf("invalid input status %d", code)
		}
	}
	h.svc.ready = false
	if invoke("inspect", `{}`) != 409 || len(calls) != 0 {
		t.Fatal("offline inventory executed")
	}
	h.svc.ready = true
	res := h.req(http.MethodPost, "/api/environment/cache/inventory", h.svc.origin, `{}`, true, false)
	if res.Code != 200 || h.svc.cache.plan.PlanID == "" {
		t.Fatalf("preview failed: %d %s", res.Code, res.Body.String())
	}
	body, _ := json.Marshal(map[string]any{"plan_id": h.svc.cache.plan.PlanID, "items": []string{"cli-default"}})
	if invoke("clean", string(body)) != 200 {
		t.Fatal("valid clean failed")
	}
	if invoke("clean", string(body)) != 409 {
		t.Fatal("consumed preview was reused")
	}
	if invoke("restore", `{"batch":"../../project"}`) != 400 {
		t.Fatal("unsafe restore accepted")
	}
	if strings.Join(calls, ",") != "inspect,clean" {
		t.Fatalf("unexpected calls: %v", calls)
	}
}

func TestCacheHTTPConsumesPreviewOnUncertainResultAndSerializesEnvironment(t *testing.T) {
	h := newTestHarness(t)
	h.svc.ready = true
	h.svc.instanceID = "fixture-run"
	h.svc.cache.plan = cacheTestInventory()
	h.svc.cache.run = h.svc.instanceID
	h.svc.cache.created = time.Now()
	h.svc.cache.plan.PlanID = "preview"
	h.svc.cache.execute = func(context.Context, map[string]any) ([]byte, error) { return nil, context.DeadlineExceeded }

	h.svc.op.Lock()
	code := h.req(http.MethodPost, "/api/environment/cache/inventory", h.svc.origin, `{}`, true, false).Code
	h.svc.op.Unlock()
	if code != 409 {
		t.Fatal("inventory overlapped another environment operation")
	}
	code = h.req(http.MethodPost, "/api/environment/cache/clean", h.svc.origin, `{"plan_id":"preview","items":["cli-default"]}`, true, false).Code
	if code == 200 || h.svc.cache.plan.PlanID != "" {
		t.Fatal("uncertain mutation retained an executable preview")
	}
}
