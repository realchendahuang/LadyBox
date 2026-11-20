package env

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
)

func TestResourceAllocationSaveAndStartup(t *testing.T) {
	oldMem, oldCPU := host.MemGiB, host.CPUs
	t.Cleanup(func() { host.MemGiB, host.CPUs = oldMem, oldCPU })
	host.MemGiB = func() int { return 24 }
	host.CPUs = func() int { return 10 }
	t.Setenv("AGENT_VM_HOST_SHARE", "2")

	h := newTestHarness(t)
	check := func(memory, cpus int) {
		t.Helper()
		m, c, err := cage.ConfiguredResourceLimits(h.svc.configPath)
		if err != nil || m != memory || c != cpus {
			t.Fatalf("startup limits = %d/%d, %v", m, c, err)
		}
	}
	check(8, 5)
	for _, body := range []string{
		`{"allocation":{"automatic":false,"memory_gib":0,"cpus":2}}`,
		`{"allocation":{"automatic":false,"memory_gib":13,"cpus":2}}`,
		`{"allocation":{"automatic":false,"memory_gib":4,"cpus":6}}`,
		`{"allocation":{"automatic":false,"memory_gib":4.5,"cpus":2}}`,
	} {
		if w := h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, body, true, false); w.Code == http.StatusOK {
			t.Fatalf("accepted invalid allocation: %s", body)
		}
		check(8, 5)
	}

	before, _ := os.ReadFile(h.svc.configPath)
	if w := h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{"allocation":{"automatic":false,"memory_gib":4,"cpus":2}}`, true, false); w.Code != http.StatusOK {
		t.Fatalf("save failed: %d %s", w.Code, w.Body.String())
	}
	check(4, 2)
	after, _ := os.ReadFile(h.svc.configPath)
	if string(before) != string(after) {
		t.Fatal("resource save changed network configuration")
	}

	w := h.req(http.MethodGet, "/api/environment/resources", "", "", true, false)
	var status ResourceStatusResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &status) != nil || status.Automatic || status.MemoryGiB != 4 || status.CPUs != 2 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}

	h.svc.op.Lock()
	w = h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{"allocation":{"automatic":true}}`, true, false)
	h.svc.op.Unlock()
	if w.Code != http.StatusConflict {
		t.Fatalf("save must not race an environment operation: %d", w.Code)
	}
	check(4, 2)

	if w = h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{"allocation":{"automatic":true}}`, true, false); w.Code != http.StatusOK {
		t.Fatalf("automatic restore failed: %d %s", w.Code, w.Body.String())
	}
	check(8, 5)
}
