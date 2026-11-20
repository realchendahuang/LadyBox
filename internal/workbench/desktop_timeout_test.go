package workbench

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Status and handoff requests use extended budgets so slower probe or release
// steps outlast the ordinary launcher timeout.
func TestControllerVMRequestsOutlastDefaultTimeout(t *testing.T) {
	statusBudget := core.ControllerRequestBudget("/api/desktop-local/status")
	releaseBudget := core.ControllerRequestBudget("/api/desktop-local/release")
	if statusBudget <= 0 || releaseBudget <= statusBudget || core.LocalBootstrapTimeout <= statusBudget {
		t.Fatalf("unexpected controller budgets: status=%s release=%s bootstrap=%s", statusBudget, releaseBudget, core.LocalBootstrapTimeout)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	c := &core.ControllerClient{Origin: server.URL, Client: &http.Client{Timeout: 50 * time.Millisecond}}
	for _, path := range []string{"/api/desktop-local/status", "/api/desktop-local/release", "/api/handoff"} {
		if status, err := c.Call(http.MethodPost, path, nil, nil); err != nil || status != http.StatusOK {
			t.Fatalf("%s: status %d, %v", path, status, err)
		}
	}
	if _, err := c.Call(http.MethodPost, "/api/session", nil, nil); err == nil {
		t.Fatal("ordinary request ignored the short client timeout")
	}
	if c.Client.Timeout != 50*time.Millisecond {
		t.Fatal("extended budget changed the shared client")
	}
}
