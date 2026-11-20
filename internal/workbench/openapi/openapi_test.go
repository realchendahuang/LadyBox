package openapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type sampleSettings struct {
	core.Preferences
	DNSURL   string  `json:"dns_url"`
	Optional *string `json:"optional,omitempty"`
}

type sampleProxyActionReq struct {
	NodeID string `json:"node_id" binding:"required"`
	Port   int    `json:"port,omitempty"`
}

type sampleQuery struct {
	Since uint64 `query:"since" description:"Sequence cursor"`
	Panel string `form:"panel"`
}

func TestRegistryConflictResolutionAndRouting(t *testing.T) {
	reg := NewRegistry("LadyBox Test API", "1.0.0")
	reg.RegisterBuiltinEndpoints()

	// Exact LadyBox conflict patterns:
	// 1) /api/proxy + /api/proxy/delay + /api/proxy/connections + /api/proxy/:action
	proxyGroup := reg.Group("/api/proxy")
	proxyGroup.GET("", Operation{OperationID: "proxyStatus", Response: map[string]any{}}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "status"})
	})
	proxyGroup.POST("/delay", Operation{OperationID: "proxyDelay"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "delay"})
	})
	proxyGroup.GET("/connections", Operation{OperationID: "proxyConnections"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "connections"})
	})
	proxyGroup.POST("/:action", Operation{
		OperationID: "proxyAction",
		Request:     sampleProxyActionReq{},
		Response:    core.Job{},
		StatusCode:  http.StatusOK,
	}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"action": c.Param("action"), "pattern": core.RoutePattern(c)})
	})

	// 2) /api/agent/native + /api/agent/native/window + /api/agent/native/:id + /api/agent/native/:id/complete
	nativeGroup := reg.Group("/api/agent/native")
	nativeGroup.GET("", Operation{OperationID: "listNative"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "claim"})
	})
	nativeGroup.POST("/window", Operation{OperationID: "nativeWindow"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "window"})
	})
	nativeGroup.GET("/:id", Operation{OperationID: "getNative"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"id": c.Param("id")})
	})
	nativeGroup.POST("/:id/complete", Operation{OperationID: "completeNative"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"completed": c.Param("id")})
	})

	// 2b) /api/input/files/desktop/requests + /api/input/files/desktop/open + /api/input/files/:action + /api/input/files/:target/:id
	filesGroup := reg.Group("/api/input/files")
	filesGroup.GET("/desktop/requests", Operation{OperationID: "desktopFileRequests"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "desktop-requests"})
	})
	filesGroup.POST("/desktop/open", Operation{OperationID: "desktopFileOpen"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"route": "desktop-open"})
	})
	filesGroup.POST("/:action", Operation{OperationID: "fileAction"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"action": c.Param("action")})
	})
	filesGroup.POST("/:target/:id", Operation{OperationID: "uploadInputFile"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"target": c.Param("target"), "id": c.Param("id")})
	})

	// 2c) Sibling distinct param names without static siblings (/api/multi/:a vs /api/multi/:b/items)
	multiGroup := reg.Group("/api/multi")
	multiGroup.GET("/:a", Operation{OperationID: "multiSingle"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"a": c.Param("a")})
	})
	multiGroup.GET("/:b/items", Operation{OperationID: "multiItems"}, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"b": c.Param("b")})
	})

	// 3) /api/settings + /api/control/ws
	reg.GET("/api/settings", Operation{
		OperationID: "getSettings",
		Query:       sampleQuery{},
		Response:    sampleSettings{},
		Errors:      []int{http.StatusBadRequest, http.StatusUnauthorized},
	}, func(c *gin.Context) {
		c.JSON(http.StatusOK, sampleSettings{DNSURL: "https://1.1.1.1/dns-query"})
	})

	engine := gin.New()
	reg.Mount(engine)

	tests := []struct {
		method   string
		path     string
		wantCode int
		wantSub  string
	}{
		{http.MethodGet, "/api/proxy", http.StatusOK, `"route":"status"`},
		{http.MethodPost, "/api/proxy/delay", http.StatusOK, `"route":"delay"`},
		{http.MethodGet, "/api/proxy/connections", http.StatusOK, `"route":"connections"`},
		{http.MethodPost, "/api/proxy/select", http.StatusOK, `"action":"select"`},
		{http.MethodPost, "/api/proxy/select", http.StatusOK, `"/api/proxy/{action}"`},
		{http.MethodGet, "/api/agent/native", http.StatusOK, `"route":"claim"`},
		{http.MethodPost, "/api/agent/native/window", http.StatusOK, `"route":"window"`},
		{http.MethodGet, "/api/agent/native/abc123", http.StatusOK, `"id":"abc123"`},
		{http.MethodPost, "/api/agent/native/abc123/complete", http.StatusOK, `"completed":"abc123"`},
		{http.MethodGet, "/api/agent/native/abc123/complete", http.StatusMethodNotAllowed, `method_not_allowed`},
		{http.MethodGet, "/api/input/files/desktop/requests", http.StatusOK, `"route":"desktop-requests"`},
		{http.MethodPost, "/api/input/files/desktop/open", http.StatusOK, `"route":"desktop-open"`},
		{http.MethodPost, "/api/input/files/upload", http.StatusOK, `"action":"upload"`},
		{http.MethodPost, "/api/input/files/desktop/file-uuid-123", http.StatusOK, `"target":"desktop"`},
		{http.MethodPost, "/api/input/files/desktop/file-uuid-123", http.StatusOK, `"id":"file-uuid-123"`},
		{http.MethodGet, "/api/multi/alpha", http.StatusOK, `"a":"alpha"`},
		{http.MethodGet, "/api/multi/beta/items", http.StatusOK, `"b":"beta"`},
		{http.MethodGet, "/api/agent/routes", http.StatusOK, `POST /api/proxy/{action}`},
		{http.MethodGet, "/api/openapi.json", http.StatusOK, `"openapi":"3.1.0"`},
	}

	for _, tc := range tests {
		t.Run(tc.method+"_"+tc.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			engine.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
			if w.Code != tc.wantCode {
				t.Fatalf("status=%d, want=%d, body=%s", w.Code, tc.wantCode, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.wantSub) {
				t.Fatalf("body=%s missing %q", w.Body.String(), tc.wantSub)
			}
		})
	}
}

func TestOpenAPISpecGenerationAndWrite(t *testing.T) {
	reg := NewRegistry("LadyBox Workbench API", "2.0.0")
	type envelope struct {
		Seq       uint64    `json:"seq"`
		Type      string    `json:"type" enum:"status,safety"`
		Timestamp time.Time `json:"timestamp"`
		Note      *string   `json:"note,omitempty"`
	}
	reg.RegisterSchema("ControlWsEnvelope", envelope{})
	reg.POST("/api/items/:id", Operation{
		OperationID: "updateItem",
		Summary:     "Update item",
		Tags:        []string{"items"},
		Query:       sampleQuery{},
		Request:     sampleProxyActionReq{},
		Response:    sampleSettings{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict},
	}, func(c *gin.Context) { c.Status(http.StatusOK) })

	spec := reg.Spec()
	if spec.OpenAPI != "3.1.0" {
		t.Fatalf("expected OpenAPI 3.1.0, got %s", spec.OpenAPI)
	}
	if _, ok := spec.Components.Schemas["APIError"]; !ok {
		t.Fatal("missing APIError schema")
	}
	if _, ok := spec.Components.Schemas["ControlWsEnvelope"]; !ok {
		t.Fatal("missing ControlWsEnvelope extra schema")
	}
	itemPath, ok := spec.Paths["/api/items/{id}"]
	if !ok || itemPath.Post == nil {
		t.Fatalf("missing /api/items/{id} POST spec: %+v", spec.Paths)
	}
	if len(itemPath.Post.Parameters) != 3 {
		t.Fatalf("expected 1 path + 2 query parameters, got %+v", itemPath.Post.Parameters)
	}
	// Verify embedded struct fields flattened into sampleSettings schema.
	settingsSchema := spec.Components.Schemas["sampleSettings"]
	if settingsSchema == nil || settingsSchema.Properties["dns_url"] == nil || settingsSchema.Properties["keyboard"] == nil {
		t.Fatalf("embedded Preferences fields missing from sampleSettings: %+v", settingsSchema)
	}
	// Verify nullable pointer in OpenAPI 3.1 uses ["string", "null"].
	optProp := settingsSchema.Properties["optional"]
	if optProp == nil {
		t.Fatal("missing optional nullable property")
	}
	b, _ := json.Marshal(optProp.Type)
	if string(b) != `["string","null"]` {
		t.Fatalf("expected OpenAPI 3.1 nullable type array, got %s", string(b))
	}

	// Verify WriteSpec writes deterministic valid JSON.
	outPath := filepath.Join(t.TempDir(), "nested", "openapi.json")
	if err := reg.WriteSpec(outPath); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed["openapi"] != "3.1.0" {
		t.Fatalf("invalid written openapi.json: %v", err)
	}
}
