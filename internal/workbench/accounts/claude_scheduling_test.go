package accounts

import (
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestClaudeSchedulingModesAndPersistence(t *testing.T) {
	h := newTestHarness(t)
	a, b := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: a, Label: "A", Enabled: true, Status: "ready", Email: "a@example.test"},
		{ID: b, Label: "B", Enabled: true, Status: "ready", Email: "b@example.test"},
	}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	loaded, err := h.svc.loadClaudeAccounts()
	if err != nil || loaded.Scheduling.Mode != "balanced" {
		t.Fatal("legacy defaults", loaded, err)
	}
	if id := pickClaudeAccount(loaded, map[string]int{a: 2}, nil, "", "", time.Now()); id != b {
		t.Fatal("balance ignored occupancy", id)
	}
	response := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"scheduling","scheduling":{"mode":"sequential"},"order":["`+b+`","`+a+`"]}`, true)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	loaded, err = h.svc.loadClaudeAccounts()
	if err != nil || loaded.Scheduling.Mode != "sequential" || loaded.Accounts[0].ID != b {
		t.Fatal(loaded, err)
	}
	if id := pickClaudeAccount(loaded, map[string]int{b: 3}, nil, "", "", time.Now()); id != b {
		t.Fatal("sequential did not keep priority", id)
	}
	loaded.Accounts[0].Quota = &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: time.Now().Add(time.Hour).Unix(), ObservedAt: time.Now().Unix()}}
	if id := pickClaudeAccount(loaded, nil, nil, "", "", time.Now()); id != a {
		t.Fatal("exhausted account selected", id)
	}
	response = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"scheduling","scheduling":{"mode":"sequential"},"order":["`+b+`","`+b+`"]}`, true)
	if response.Code == 200 {
		t.Fatal("duplicate order accepted")
	}
}
